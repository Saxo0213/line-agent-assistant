import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { AGENT_ROOM_KEY, AGENT_SCHEDULE_QUEUE_KEY, AGENT_TASK_QUEUE_KEY, type AgentRunRequest } from '@line-agent/contracts';
import { AgentRepository } from './agent-repository.js';
import { AgentTaskRepository } from './agent-task-repository.js';
import { allPermissions, deriveToolPolicy, resolveJobPolicy } from './agent-permissions.js';
import { McpTokenRepository, mayLineSend } from './mcp-token-repository.js';
import { createTestDatabase } from './test-database.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const WORKSPACE = 'C:\\work';
const NOW = new Date('2026-10-01T00:00:00Z');

database('task jobs and task sessions (migration 126, real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let agents: AgentRepository;
  let tasks: AgentTaskRepository;

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    agents = new AgentRepository(pool);
    tasks = new AgentTaskRepository(pool);
  });
  afterAll(async () => { await close(); });
  beforeEach(async () => {
    await pool.query('DELETE FROM agent_jobs');
    await pool.query('DELETE FROM agent_tasks');
    await pool.query('DELETE FROM agent_sessions');
  });

  const makeTask = (provider: 'claude' | 'codex' = 'claude') => tasks.createTask({ goal: 'goal', provider, actor: { kind: 'admin' }, now: NOW });
  /** Enqueues one task job for a fresh wake id. */
  const enqueue = async (taskId: string, wakeId: string, provider: 'claude' | 'codex' = 'claude') =>
    agents.enqueueTaskJob({ taskId, wakeId, provider, prompt: `wake ${wakeId}`, workspacePath: WORKSPACE });
  const wakeId = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const taskRequest = (jobId: string, provider: 'claude' | 'codex', requestId: string, resumeSessionId: string): AgentRunRequest => ({
    jobId, provider, source: { type: 'task', requestId }, prompt: 'p', workspacePath: WORKSPACE, resumeSessionId,
    tools: { localTools: true, fileRead: true, fileWrite: true, linkedReadDirs: [], projectDirs: [], workspaceRootDir: null, level: 'workspace_write', webTools: true, interactiveApproval: false },
  });

  it('enqueues idempotently per wake and stores the task id, with no session row', async () => {
    const task = await makeTask();
    const first = await enqueue(task.taskId, wakeId(1));
    expect(first.disposition).toBe('inserted');
    expect(await enqueue(task.taskId, wakeId(1))).toEqual({ disposition: 'duplicate', jobId: first.jobId });
    const row = (await pool.query('SELECT account_id, chat_type, chat_id, generation, source_type, source_request_id, task_id FROM agent_jobs WHERE job_id = $1', [first.jobId])).rows[0];
    expect(row).toEqual({ account_id: null, chat_type: null, chat_id: null, generation: 0, source_type: 'task', source_request_id: `task-wake:${wakeId(1)}`, task_id: task.taskId });
    expect((await pool.query('SELECT count(*)::int AS n FROM agent_sessions')).rows[0].n).toBe(0);
    expect((await agents.getJob(first.jobId))).toMatchObject({ sourceType: 'task', taskId: task.taskId, accountId: null, chatType: 'task' });
  });

  it('claims on its own queue, one run at a time, independent of the schedule queue and the room', async () => {
    const task = await makeTask();
    const a = await enqueue(task.taskId, wakeId(1));
    const b = await enqueue(task.taskId, wakeId(2));
    const room = await agents.enqueueUiJob({ provider: 'claude', requestId: 'r1', prompt: 'room', workspacePath: WORKSPACE });
    expect(await agents.listQueuedConversations()).toEqual(expect.arrayContaining([AGENT_TASK_QUEUE_KEY, AGENT_ROOM_KEY]));
    const claimed = await agents.claimNext(AGENT_TASK_QUEUE_KEY);
    expect(claimed).toMatchObject({ jobId: a.jobId, status: 'running', sourceType: 'task', taskId: task.taskId });
    expect(claimed?.sessionKey).toBeUndefined();
    expect(await agents.claimNext(AGENT_TASK_QUEUE_KEY)).toBeNull();
    expect((await agents.listQueuedConversations()).some((key) => key.chatType === 'task')).toBe(false);
    // The room and the schedule queue do not wait for the running task job.
    expect((await agents.claimNext(AGENT_ROOM_KEY))?.jobId).toBe(room.jobId);
    expect(await agents.claimNext(AGENT_SCHEDULE_QUEUE_KEY)).toBeNull();
    await expect(pool.query("UPDATE agent_jobs SET status = 'running' WHERE job_id = $1", [b.jobId])).rejects.toMatchObject({ code: '23505' });
    await agents.completeJob(a.jobId, 'done', ['done'], 0);
    expect((await agents.claimNext(AGENT_TASK_QUEUE_KEY))?.jobId).toBe(b.jobId);
    expect((await agents.getJobForKey(AGENT_TASK_QUEUE_KEY, b.jobId))?.jobId).toBe(b.jobId);
    expect(await agents.getJobForKey(AGENT_SCHEDULE_QUEUE_KEY, b.jobId)).toBeNull();
  });

  it('writes the output of a task job and no LINE delivery', async () => {
    const task = await makeTask();
    const job = await enqueue(task.taskId, wakeId(1));
    await agents.claimNext(AGENT_TASK_QUEUE_KEY);
    await agents.completeJob(job.jobId, 'secret final text', ['secret final text'], 0);
    expect((await pool.query('SELECT final_text FROM agent_outputs WHERE job_id = $1', [job.jobId])).rows).toEqual([{ final_text: 'secret final text' }]);
    expect((await pool.query('SELECT count(*)::int AS n FROM agent_deliveries WHERE job_id = $1', [job.jobId])).rows[0].n).toBe(0);
  });

  it('resumes the same session on two wakes and starts again after the session is cleared', async () => {
    const task = await makeTask();
    expect(await tasks.getSession(task.taskId)).toBeNull();
    const first = await enqueue(task.taskId, wakeId(1));
    await agents.claimNext(AGENT_TASK_QUEUE_KEY);
    // Wake 1: nothing to resume. The turn binds the provider session id.
    expect(await tasks.bindSession(task.taskId, 'claude', 'session-1', 0)).toBe(true);
    await agents.completeJob(first.jobId, 'ok', ['ok'], 0);
    // Wake 2: the stored id is the resume id, and the bridge check accepts it.
    const second = await enqueue(task.taskId, wakeId(2));
    await agents.claimNext(AGENT_TASK_QUEUE_KEY);
    const stored = await tasks.getSession(task.taskId);
    expect(stored).toMatchObject({ provider: 'claude', externalSessionId: 'session-1', generation: 0 });
    const request = taskRequest(second.jobId, 'claude', `task-wake:${wakeId(2)}`, stored!.externalSessionId!);
    expect(await agents.validateResumeSession(request)).toEqual({ status: 'valid' });
    // The check refuses another id, another provider, another request id and a job that does not run.
    expect(await agents.validateResumeSession({ ...request, resumeSessionId: 'other' })).toEqual({ status: 'invalid' });
    expect(await agents.validateResumeSession({ ...request, provider: 'codex' })).toEqual({ status: 'invalid' });
    expect(await agents.validateResumeSession({ ...request, source: { type: 'task', requestId: 'task-wake:x' } })).toEqual({ status: 'invalid' });
    expect(await agents.validateResumeSession({ ...request, jobId: first.jobId })).toEqual({ status: 'invalid' });
    // A clear with a stale id changes nothing. A clear with the current id empties the session: the next turn is fresh.
    expect(await tasks.clearSession(task.taskId, 'session-0')).toBe(false);
    expect((await tasks.getSession(task.taskId))?.externalSessionId).toBe('session-1');
    expect(await tasks.clearSession(task.taskId, 'session-1')).toBe(true);
    expect(await tasks.getSession(task.taskId)).toMatchObject({ externalSessionId: null, generation: 0 });
    expect(await agents.validateResumeSession(request)).toEqual({ status: 'invalid' });
    expect(await tasks.bindSession(task.taskId, 'claude', 'session-2', 0)).toBe(true);
  });

  it('starts the session again when the provider changes, and refuses a stale bind', async () => {
    const task = await makeTask();
    await tasks.bindSession(task.taskId, 'claude', 'session-1', 0);
    expect(await tasks.resetSessionForProvider(task.taskId, 'claude')).toBe(false);
    expect(await tasks.resetSessionForProvider(task.taskId, 'codex')).toBe(true);
    expect(await tasks.getSession(task.taskId)).toMatchObject({ provider: 'codex', externalSessionId: null, generation: 1 });
    // A bind from a run that read generation 0 or the old provider is refused.
    expect(await tasks.bindSession(task.taskId, 'claude', 'late', 0)).toBe(false);
    expect(await tasks.bindSession(task.taskId, 'codex', 'late', 0)).toBe(false);
    expect(await tasks.bindSession(task.taskId, 'codex', 'thread-1', 1)).toBe(true);
    // The agent_tasks row keeps its provider.
    expect((await tasks.getTask(task.taskId))?.provider).toBe('claude');
  });

  it('applyRoute on a task job takes the provider and resets the task session on a provider change', async () => {
    const task = await makeTask();
    await tasks.bindSession(task.taskId, 'claude', 'session-1', 0);
    const job = await enqueue(task.taskId, wakeId(1));
    await agents.claimNext(AGENT_TASK_QUEUE_KEY);
    const applied = await agents.applyRoute({ jobId: job.jobId, sessionGeneration: 0, provider: 'codex', sourceId: 'codex' });
    expect(applied).toEqual({ switched: true, sessionKey: null, generation: 0 });
    expect((await agents.getJob(job.jobId))?.provider).toBe('codex');
    expect(await tasks.getSession(task.taskId)).toMatchObject({ provider: 'codex', externalSessionId: null, generation: 1 });
    expect((await pool.query('SELECT count(*)::int AS n FROM agent_session_routes')).rows[0].n).toBe(0);
  });

  it('ends the wake of a job as done or failed, once', async () => {
    const task = await makeTask();
    const wake = (await tasks.listWakes(task.taskId))[0]!;
    const job = await enqueue(task.taskId, wake.wakeId);
    expect((await tasks.claimWake(wake.wakeId, job.jobId, NOW)).claimed).toBe(true);
    expect(await tasks.finishWakeForJob(job.jobId, 'done')).toBe(true);
    expect(await tasks.finishWakeForJob(job.jobId, 'failed', 'failed')).toBe(false);
    expect((await tasks.listWakes(task.taskId))[0]).toMatchObject({ state: 'done', jobId: job.jobId });
    const second = await tasks.answer(task.number, 'yes', { kind: 'admin' }, NOW);
    const wake2 = (await tasks.listWakes(second.taskId)).find((item) => item.state === 'open')!;
    const job2 = await enqueue(task.taskId, wake2.wakeId);
    await tasks.claimWake(wake2.wakeId, job2.jobId, NOW);
    expect(await tasks.finishWakeForJob(job2.jobId, 'failed', 'failed')).toBe(true);
    expect((await tasks.listWakes(task.taskId)).find((item) => item.wakeId === wake2.wakeId)).toMatchObject({ state: 'failed', error: 'failed' });
  });

  it('copies the task id onto a continuation of a failed task job', async () => {
    const task = await makeTask();
    const wake = (await tasks.listWakes(task.taskId))[0]!;
    const job = await enqueue(task.taskId, wake.wakeId);
    await tasks.claimWake(wake.wakeId, job.jobId, NOW);
    await agents.claimNext(AGENT_TASK_QUEUE_KEY);
    await agents.failJob(job.jobId);
    const next = await agents.enqueueContinuation({ originJobId: job.jobId, prompt: 'again' });
    expect(next).toMatchObject({ sourceType: 'task', status: 'queued' });
    const row = (await pool.query('SELECT task_id, source_request_id FROM agent_jobs WHERE job_id = $1', [next!.jobId])).rows[0];
    expect(row.task_id).toBe(task.taskId);
    expect(row.source_request_id).toBe(`task-wake:${wake.wakeId}:continue:${next!.jobId}`);
    // The wake of the origin job ends through the continuation job, and then names it.
    expect(await tasks.finishWakeForJob(next!.jobId, 'done')).toBe(true);
    expect((await tasks.listWakes(task.taskId))[0]).toMatchObject({ state: 'done', jobId: next!.jobId });
  });

  it('gives a running task job the internal:task principal and LINE send; a job that does not run is refused', async () => {
    const task = await makeTask();
    const job = await enqueue(task.taskId, wakeId(1));
    const mcp = new McpTokenRepository(pool);
    const context = { sourceType: 'job' as const, jobId: job.jobId, generation: 0, accountId: null };
    await expect(mcp.verifyInternalAgentAccess({ context })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
    await agents.claimNext(AGENT_TASK_QUEUE_KEY);
    const access = await mcp.verifyInternalAgentAccess({ context });
    expect(access).toMatchObject({ lineSend: true, roomHistory: false, chatFolders: false, forwardToSession: false });
    expect(access.permissions).toEqual(allPermissions('ALLOW'));
    expect(mayLineSend(`internal:task:${task.taskId}`)).toBe(true);
    expect(mayLineSend('internal:line:unauthorized')).toBe(false);
    // The refusal before the claim is audited.
    expect((await pool.query("SELECT count(*)::int AS n FROM mcp_agent_audit WHERE action = 'AUTH_REJECTED'")).rows[0].n).toBe(1);
  });

  it('derives unattended tool policy for a task job: web on, approval off, file write by level', async () => {
    const task = await makeTask();
    const job = await enqueue(task.taskId, wakeId(1));
    const policy = (await resolveJobPolicy(pool, job.jobId))!;
    expect(policy).toMatchObject({ principal: { kind: 'task' }, accountId: null, chatType: null, chatId: null });
    expect(policy.permissions).toEqual(allPermissions('ALLOW'));
    expect(deriveToolPolicy(policy)).toMatchObject({ localTools: true, fileRead: true, fileWrite: true, webTools: true, interactiveApproval: false, level: 'workspace_write' });
    expect(deriveToolPolicy(policy, 'read_only')).toMatchObject({ fileWrite: false, level: 'read_only', webTools: true, interactiveApproval: false });
  });
});
