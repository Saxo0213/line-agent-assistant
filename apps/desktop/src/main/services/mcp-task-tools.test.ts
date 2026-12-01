import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { AGENT_ROOM_KEY, AGENT_SCHEDULE_QUEUE_KEY, AGENT_TASK_ADMIN_TOOL_NAMES, AGENT_TASK_JOB_TOOL_NAMES, AGENT_TASK_QUEUE_KEY, AGENT_TASK_TOOL_NAMES } from '@line-agent/contracts';
import { AgentRepository, AgentTaskRepository, McpTokenRepository, agentTaskCallerOf, mayCallTaskTool, type MessageRepository } from '@line-agent/database';
import { createTestDatabase } from '../../../../../packages/database/src/test-database.js';
import { McpService } from './mcp-service.js';

type Rpc = (method: string, params?: unknown) => Promise<{ httpStatus: number; body: Record<string, unknown> | null }>;
const toolNames = async (rpc: Rpc) => ((await rpc('tools/list')).body as { result: { tools: Array<{ name: string }> } }).result.tools.map((tool) => tool.name);
const resultOf = (response: Awaited<ReturnType<Rpc>>) =>
  (response.body as { result: { isError: boolean; structuredContent?: Record<string, any>; content: Array<{ text: string }> } }).result;
const errorCode = (response: Awaited<ReturnType<Rpc>>): string | undefined => {
  const result = resultOf(response);
  return result.isError ? (JSON.parse(result.content[0]!.text) as { error: { code: string } }).error.code : undefined;
};

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

database('task tools: authorization and semantics (real database)', () => {
  let pool: Pool;
  let closeDatabase: () => Promise<void>;
  let agents: AgentRepository;
  let tasks: AgentTaskRepository;
  let service: McpService;
  const WORKSPACE = 'C:\\work';
  const admin = { kind: 'admin' as const };

  beforeAll(async () => {
    ({ pool, close: closeDatabase } = await createTestDatabase());
    agents = new AgentRepository(pool);
    tasks = new AgentTaskRepository(pool);
    service = new McpService({ pool, tokens: new McpTokenRepository(pool), messages: {} as MessageRepository, tasks, now: () => new Date(), maxInternalCapabilities: 200 });
  });
  afterAll(async () => { await service.shutdown(); await closeDatabase?.(); });
  beforeEach(async () => {
    await pool.query("UPDATE agent_jobs SET status = 'cancelled' WHERE status IN ('queued', 'running')");
    await pool.query('DELETE FROM agent_jobs');
    await pool.query('DELETE FROM agent_tasks');
  });

  const makeTask = (goal = 'goal') => tasks.createTask({ goal, provider: 'claude', actor: admin, now: new Date() });
  const open = (job: { jobId: string; generation: number; accountId: string | null }) => {
    const { token } = service.internalCapabilities.mint({ jobId: job.jobId, generation: job.generation, accountId: job.accountId, endpointInstance: 'instance' });
    const rpc: Rpc = (method, params) => service.handleInternalJsonRpc(token, 'instance', { jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) });
    return { rpc, call: (name: string, args: unknown = {}) => rpc('tools/call', { name, arguments: args }) };
  };
  const roomJob = async (provider: 'claude' | 'codex' = 'claude') => {
    const { jobId } = await agents.enqueueUiJob({ provider, requestId: randomUUID(), prompt: 'p', workspacePath: WORKSPACE });
    const claimed = await agents.claimNext(AGENT_ROOM_KEY);
    expect(claimed?.jobId).toBe(jobId);
    return claimed!;
  };
  const taskJob = async (taskId: string) => {
    await pool.query("UPDATE agent_jobs SET status = 'cancelled' WHERE source_type = 'task' AND status = 'running'");
    const { jobId } = await agents.enqueueTaskJob({ taskId, wakeId: randomUUID(), provider: 'claude', prompt: 'wake', workspacePath: WORKSPACE });
    const claimed = await agents.claimNext(AGENT_TASK_QUEUE_KEY);
    expect(claimed?.jobId).toBe(jobId);
    return claimed!;
  };
  const scheduleJob = async () => {
    const { jobId } = await agents.enqueueScheduleJob({ provider: 'claude', requestId: `schedule:${randomUUID()}:2026-10-01T00:00:00.000Z`, prompt: 'p', workspacePath: WORKSPACE });
    const claimed = await agents.claimNext(AGENT_SCHEDULE_QUEUE_KEY);
    expect(claimed?.jobId).toBe(jobId);
    return claimed!;
  };
  const rejected = async (principalPrefix: string) => Number((await pool.query(
    "SELECT count(*)::int AS n FROM mcp_agent_audit WHERE action = 'AUTH_REJECTED' AND principal_id LIKE $1", [`${principalPrefix}%`])).rows[0].n);

  it('classifies the principals: admin, task with its id, and nobody else', () => {
    expect(agentTaskCallerOf('internal:ui')).toEqual({ kind: 'admin' });
    expect(agentTaskCallerOf('internal:primary_admin:user-1')).toEqual({ kind: 'admin' });
    expect(agentTaskCallerOf('internal:task:abc')).toEqual({ kind: 'task', taskId: 'abc' });
    for (const other of ['internal:schedule', 'internal:chat_scoped:group:g1', 'internal:account_scoped:acc', 'internal:task:', 'local-client']) {
      expect(agentTaskCallerOf(other)).toBeNull();
      for (const name of AGENT_TASK_TOOL_NAMES) expect(mayCallTaskTool(agentTaskCallerOf(other), name)).toBe(false);
    }
    for (const name of AGENT_TASK_TOOL_NAMES) {
      expect(mayCallTaskTool({ kind: 'admin' }, name)).toBe(AGENT_TASK_ADMIN_TOOL_NAMES.includes(name));
      expect(mayCallTaskTool({ kind: 'task', taskId: 't' }, name)).toBe(AGENT_TASK_JOB_TOOL_NAMES.includes(name));
    }
  });

  it('offers and allows the admin tools to the room, the job tools to the own task job, and nothing to a schedule run', async () => {
    const task = await makeTask();
    const other = await makeTask('other');
    const room = open(await roomJob());
    expect((await toolNames(room.rpc)).filter((name) => (AGENT_TASK_TOOL_NAMES as readonly string[]).includes(name)).sort()).toEqual([...AGENT_TASK_ADMIN_TOOL_NAMES].sort());
    expect(errorCode(await room.call('task_stage', { stageNote: 'x' }))).toBe('task_not_permitted');
    expect(errorCode(await room.call('task_get', { taskNumber: task.number }))).toBeUndefined();

    const own = open(await taskJob(task.taskId));
    expect((await toolNames(own.rpc)).filter((name) => (AGENT_TASK_TOOL_NAMES as readonly string[]).includes(name)).sort()).toEqual([...AGENT_TASK_JOB_TOOL_NAMES].sort());
    expect(resultOf(await own.call('task_get')).structuredContent).toMatchObject({ task: { taskId: task.taskId, number: task.number } });
    // Another task, by id or by number, looks like a task that does not exist.
    expect(errorCode(await own.call('task_get', { taskId: other.taskId }))).toBe('not_found');
    expect(errorCode(await own.call('task_get', { taskNumber: other.number }))).toBe('not_found');
    expect(errorCode(await own.call('task_events', { taskId: other.taskId }))).toBe('not_found');
    expect(errorCode(await own.call('task_get', { taskId: randomUUID() }))).toBe('not_found');
    for (const name of ['task_create', 'task_list', 'task_cancel', 'task_answer']) expect(errorCode(await own.call(name, {}))).toBe('task_not_permitted');
    expect(await rejected(`internal:task:${task.taskId}`)).toBe(4);

    const scheduled = open(await scheduleJob());
    expect((await toolNames(scheduled.rpc)).some((name) => (AGENT_TASK_TOOL_NAMES as readonly string[]).includes(name))).toBe(false);
    expect(errorCode(await scheduled.call('task_get', { taskNumber: task.number }))).toBe('task_not_permitted');
    expect(await rejected('internal:schedule')).toBe(1);
  });

  it('creates a task with the provider of the calling job and the job id as the creator', async () => {
    for (const provider of ['claude', 'codex'] as const) {
      await pool.query("UPDATE agent_jobs SET status = 'cancelled' WHERE status IN ('queued', 'running')");
      const job = await roomJob(provider);
      const created = resultOf(await open(job).call('task_create', { goal: `Goal ${provider}`, doneMeans: 'Done', limits: 'Limit' })).structuredContent as { task: { number: number; taskId: string; status: string } };
      expect(created.task).toMatchObject({ status: 'planned', number: expect.any(Number) });
      const row = (await pool.query('SELECT provider, created_by_job, done_means, limits FROM agent_tasks WHERE task_id = $1', [created.task.taskId])).rows[0];
      expect(row).toEqual({ provider, created_by_job: job.jobId, done_means: 'Done', limits: 'Limit' });
    }
    await pool.query("UPDATE agent_jobs SET status = 'cancelled' WHERE status IN ('queued', 'running')");
    const refused = open(await roomJob());
    expect(errorCode(await refused.call('task_create', { goal: '' }))).toBe('invalid_argument');
    expect(errorCode(await refused.call('task_create', { goal: 'x'.repeat(201) }))).toBe('invalid_argument');
  });

  it('limits the status of task_stage to planned, working and waiting', async () => {
    const task = await makeTask();
    const call = open(await taskJob(task.taskId)).call;
    for (const status of ['needs_you', 'done', 'canceled', 'bogus']) expect(errorCode(await call('task_stage', { stageNote: 'n', status }))).toBe('invalid_argument');
    expect(errorCode(await call('task_stage', { stageNote: 'x'.repeat(2001) }))).toBe('invalid_argument');
    const staged = resultOf(await call('task_stage', { stageNote: 'Asked Wu', statusLine: 'waiting for Wu', status: 'waiting' })).structuredContent;
    expect(staged).toMatchObject({ task: { status: 'waiting', statusLine: 'waiting for Wu' } });
    expect((await tasks.getTask(task.taskId))?.stageNote).toBe('Asked Wu');
    expect((await tasks.listEvents(task.taskId)).some((event) => event.kind === 'status' && event.actor.kind === 'agent')).toBe(true);
  });

  it('closes a task as done, refused or blocked from the task job, and as canceled from the admin', async () => {
    const outcomes: Array<[string, string]> = [['done', 'done'], ['refused', 'canceled'], ['blocked', 'canceled']];
    for (const [outcome, status] of outcomes) {
      const task = await makeTask(outcome);
      const call = open(await taskJob(task.taskId)).call;
      expect(errorCode(await call('task_close', { outcome: 'canceled', closeNote: 'n' }))).toBe('invalid_argument');
      expect(resultOf(await call('task_close', { outcome, closeNote: `note ${outcome}` })).structuredContent).toMatchObject({ closeOutcome: outcome, task: { status } });
      expect(errorCode(await call('task_close', { outcome: 'done', closeNote: 'again' }))).toBe('item_closed');
      expect(await tasks.getTask(task.taskId)).toMatchObject({ closeOutcome: outcome, closeNote: `note ${outcome}`, reportState: 'pending' });
    }
    const target = await makeTask('to cancel');
    const room = open(await roomJob());
    expect(errorCode(await room.call('task_cancel', { taskNumber: 999_999 }))).toBe('not_found');
    expect(resultOf(await room.call('task_cancel', { taskNumber: target.number, note: 'dropped' })).structuredContent).toMatchObject({ task: { status: 'canceled' } });
    expect(await tasks.getTask(target.taskId)).toMatchObject({ closeOutcome: 'canceled', closeNote: 'dropped' });
    expect(errorCode(await room.call('task_cancel', { taskNumber: target.number }))).toBe('item_closed');
  });

  it('lets the admin update the limits of an open task and wakes the task with the requirement', async () => {
    const task = await makeTask('to update');
    const room = open(await roomJob());
    expect(errorCode(await room.call('task_update', { taskNumber: task.number }))).toBe('invalid_argument');
    expect(errorCode(await room.call('task_update', { taskNumber: 999_999, limits: 'x' }))).toBe('not_found');
    expect(resultOf(await room.call('task_update', { taskNumber: task.number, limits: 'Pay up to 900' })).structuredContent).toMatchObject({ task: { number: task.number } });
    expect(await tasks.getTask(task.taskId)).toMatchObject({ limits: 'Pay up to 900', requirementRev: task.requirementRev + 1 });
    const wakes = await pool.query("SELECT reason FROM agent_task_wakes WHERE task_id = $1 AND state = 'open'", [task.taskId]);
    expect(wakes.rows.length).toBe(1);
    expect(JSON.stringify((await pool.query('SELECT payload FROM agent_task_wakes WHERE task_id = $1', [task.taskId])).rows)).toContain('requirement');
  });

  it('lets a task job write notebook entries that task_get shows, and refuses the admin', async () => {
    const task = await makeTask('notebook');
    const own = open(await taskJob(task.taskId));
    expect(errorCode(await own.call('task_note_set', { key: '', value: 'x' }))).toBe('invalid_argument');
    expect(resultOf(await own.call('task_note_set', { key: '日期', value: '12/10 18:30，確定' })).structuredContent).toMatchObject({ notes: [{ key: '日期', value: '12/10 18:30，確定' }] });
    expect(resultOf(await own.call('task_get')).structuredContent?.notes).toMatchObject([{ key: '日期', value: '12/10 18:30，確定' }]);
    const room = open(await roomJob());
    expect(errorCode(await room.call('task_note_set', { key: 'k', value: 'v' }))).toBe('task_not_permitted');
  });

  it('answers a question by number, shows the open ask in task_get, and keeps the admin message unsent', async () => {
    const task = await makeTask();
    const own = open(await taskJob(task.taskId));
    const asked = resultOf(await own.call('task_ask', { context: 'Need a limit', questions: [{ prompt: 'Pay up to 800?', options: [{ label: 'Yes' }, { label: 'No' }] }] })).structuredContent;
    expect(asked).toMatchObject({ task: { status: 'needs_you', needsYou: true } });
    expect(errorCode(await own.call('task_ask', { questions: [] }))).toBe('invalid_argument');
    expect(resultOf(await own.call('task_get')).structuredContent?.asks).toMatchObject([{ text: expect.stringContaining('Pay up to 800?') }]);
    const room = open(await roomJob());
    expect(resultOf(await room.call('task_answer', { taskNumber: task.number, text: 'Yes' })).structuredContent).toMatchObject({ task: { status: 'working' } });
    expect(resultOf(await room.call('task_get', { taskNumber: task.number })).structuredContent?.asks).toEqual([]);
    expect(errorCode(await room.call('task_answer', { taskNumber: 999_999, text: 'x' }))).toBe('not_found');
    expect((await tasks.getTask(task.taskId))?.reportState).toBe('none');
  });

  it('sets and removes triggers of the own task, refuses the deadline trigger and the trigger of another task', async () => {
    const task = await makeTask();
    const other = await makeTask('other');
    const otherTrigger = await tasks.setTrigger(other.taskId, { kind: 'message', filter: { mentionAgent: true } }, { kind: 'agent' }, new Date());
    const call = open(await taskJob(task.taskId)).call;
    const set = resultOf(await call('task_trigger_set', { kind: 'message', filter: { keywords: ['flight'] }, note: 'watch' })).structuredContent as { trigger: { triggerId: string } };
    expect((await tasks.listTriggers(task.taskId)).some((trigger) => trigger.triggerId === set.trigger.triggerId)).toBe(true);
    expect(errorCode(await call('task_trigger_set', { kind: 'recurring', recurrence: { kind: 'interval', everyMinutes: 5, anchorAt: new Date().toISOString() } }))).toBe('invalid_argument');
    expect(errorCode(await call('task_trigger_set', { kind: 'message', filter: {} }))).toBe('invalid_argument');
    const deadline = (await tasks.listTriggers(task.taskId)).find((trigger) => trigger.kind === 'deadline')!;
    expect(errorCode(await call('task_trigger_remove', { triggerId: deadline.triggerId }))).toBe('invalid_argument');
    expect(errorCode(await call('task_trigger_remove', { triggerId: otherTrigger.triggerId }))).toBe('not_found');
    expect(errorCode(await call('task_trigger_set', { triggerId: otherTrigger.triggerId, kind: 'message', filter: { mentionAgent: true } }))).toBe('not_found');
    expect(resultOf(await call('task_trigger_remove', { triggerId: set.trigger.triggerId })).structuredContent).toMatchObject({ trigger: { triggerId: set.trigger.triggerId } });
  });

  it('lists the index lines in pages of 50 with a keyset cursor, and reads the events in pages', async () => {
    for (let n = 0; n < 55; n++) {
      const task = await tasks.createTask({ goal: `task ${n}`, provider: 'claude', actor: admin, now: new Date(Date.now() + n * 1000) });
      await tasks.closeTask(task.taskId, { outcome: 'done', closeNote: 'ok' }, admin, new Date(Date.now() + n * 1000));
    }
    const live = await makeTask('live');
    const room = open(await roomJob());
    const openPage = resultOf(await room.call('task_list')).structuredContent as { items: Array<{ number: number; goal: string }>; nextCursor: string | null };
    expect(openPage.items.map((item) => item.goal)).toEqual(['live']);
    expect(openPage.nextCursor).toBeNull();
    const first = resultOf(await room.call('task_list', { status: 'all' })).structuredContent as { items: Array<{ number: number; needsYou: boolean }>; nextCursor: string | null };
    expect(first.items).toHaveLength(50);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = resultOf(await room.call('task_list', { status: 'all', cursor: first.nextCursor })).structuredContent as { items: Array<{ number: number }>; nextCursor: string | null };
    expect(second.items).toHaveLength(6);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.items, ...second.items].map((item) => item.number)).size).toBe(56);
    expect(errorCode(await room.call('task_list', { status: 'all', cursor: '!!' }))).toBe('invalid_argument');
    const events = resultOf(await room.call('task_events', { taskNumber: live.number, limit: 1 })).structuredContent as { events: Array<{ eventId: number }> };
    expect(events.events).toHaveLength(1);
    const next = resultOf(await room.call('task_events', { taskNumber: live.number, after: events.events[0]!.eventId })).structuredContent as { events: unknown[] };
    expect(next.events.length).toBeGreaterThanOrEqual(1);
    expect(errorCode(await room.call('task_events', { taskNumber: live.number, limit: 51 }))).toBe('invalid_argument');
    expect(errorCode(await room.call('task_events', {}))).toBe('invalid_argument');
  });
});
