import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { AgentScheduleCreateInputSchema } from '@line-agent/contracts';
import { AgentScheduleRepository } from './agent-schedule-repository.js';
import { createTestDatabase } from './test-database.js';
import { AccountRepository } from './account-repository.js';
import { MessageRepository } from './message-repository.js';
import { McpTokenRepository } from './mcp-token-repository.js';
import { TodoRepository } from './todo-repository.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const ADMIN = 'u-admin-mid';

database('todo capture on the live ingress path', () => {
  let pool: Pool, close: () => Promise<void>, messages: MessageRepository, todos: TodoRepository, schedules: AgentScheduleRepository;
  let revision = 0;
  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    messages = new MessageRepository(pool); todos = new TodoRepository(pool); schedules = new AgentScheduleRepository(pool);
    const accounts = new AccountRepository(pool);
    await accounts.ensureAccount('agent');
    await pool.query("UPDATE line_accounts SET product_role='AGENT' WHERE account_id='agent'");
    await accounts.activateControl('agent', 1);
    await accounts.bindWorker({ accountId: 'agent', workerInstanceId: 'w1', controlEpoch: 1 });
    await accounts.applyWorkerLogin({ accountId: 'agent', workerInstanceId: 'w1', controlEpoch: 1 }, 'u-agent', 'Agent');
    await pool.query("INSERT INTO account_administrators(account_id,chat_type,chat_id,user_id,role) VALUES ('agent','direct',$1,$1,'PRIMARY_ADMIN')", [ADMIN]);
  });
  afterAll(async () => { await close?.(); });

  const cursor = (value: string) => ({ version: 1 as const, revision: value, globalRev: '0', individualRev: '0' });
  const ingest = async (id: string, input: { sender?: string; mentions?: string[]; text?: string; fresh?: boolean; chatType?: 'group' | 'direct'; chatId?: string; replyTo?: string | null }) => {
    const next = ++revision;
    const batch = { type: 'batch' as const, accountId: 'agent', workerInstanceId: 'w1', controlEpoch: 1, batchId: `t${next}`,
      cursorBefore: cursor(String(next - 1)), cursorAfter: cursor(String(next)),
      envelopes: [{ accountId: 'agent', eventId: id, chatType: input.chatType ?? 'group' as const, chatId: input.chatId ?? 'g-todo', senderId: input.sender ?? 'u-alice', messageId: id,
        kind: 'text' as const, text: input.text ?? 'hello', mentionIds: input.mentions ?? [], mentionRanges: [], replyToMessageId: input.replyTo ?? null,
        ingestion: { source: 'live' as const, cursor: null }, occurredAt: new Date(Date.now() + 1000).toISOString(),
        // The content bridge reads the reply from the relation fields of the raw message.
        raw: input.replyTo ? { message: { contentType: 0, text: input.text ?? 'hello', messageRelationType: 3, relatedMessageId: input.replyTo } } : {}, attachments: [] }] };
    await messages.prepareBatchConversations(batch);
    await messages.ingestBatchSource(batch, new Set(), input.fresh ?? true);
  };
  // Reads the table, so that the `pending` candidates show as well.
  const rows = async () => (await pool.query<{ source_message_id: string; source: string; status: string; text: string; sender_id: string; chat_id: string }>(
    'SELECT source_message_id, source, status, text, sender_id, chat_id FROM todos')).rows;
  const ids = async () => (await rows()).map((todo) => `${todo.source_message_id}:${todo.source}`).sort();

  it('adds a pending candidate for a live mention of the admin and a reply to the admin, and ignores @all, history, direct chats and the admin', async () => {
    await ingest('mention-admin', { mentions: [ADMIN], text: 'please look' });
    await ingest('mention-all', { mentions: ['@all'] });
    await ingest('history', { mentions: [ADMIN], fresh: false });
    await ingest('direct', { mentions: [ADMIN], chatType: 'direct', chatId: 'd-todo' });
    await ingest('from-admin', { sender: ADMIN, mentions: ['@all'] });
    await ingest('reply', { replyTo: 'from-admin' });
    await ingest('plain', {});
    expect(await ids()).toEqual(['mention-admin:mention', 'reply:reply']);
    expect((await rows()).find((todo) => todo.source_message_id === 'mention-admin')).toMatchObject({ text: 'please look', sender_id: 'u-alice', chat_id: 'g-todo', status: 'pending' });
    // A pending candidate is neither listed nor counted.
    expect(await todos.list()).toEqual([]);
    expect(await todos.openCount()).toBe(0);
  });

  it('adds a todo for a matching rule with the todo action, with and without other actions', async () => {
    const rule = await schedules.create(AgentScheduleCreateInputSchema.parse({ title: 'Todo rule', provider: 'claude', recurrence: { kind: 'message' },
      targets: [{ accountId: 'agent', chatType: 'group', chatId: 'g-rule', title: 'Rule group' }],
      task: { type: 'message_forward', match: { mode: 'contains', keywords: ['urgent'] }, actions: { forward: false, notify: false, agent: null, todo: true } },
      delivery: { mode: 'record_only' } }));
    await ingest('rule-hit', { chatId: 'g-rule', text: 'this is urgent' });
    await ingest('rule-miss', { chatId: 'g-rule', text: 'calm' });
    await ingest('rule-admin', { chatId: 'g-rule', sender: ADMIN, text: 'urgent from the admin' });
    expect((await ids()).filter((entry) => entry.startsWith('rule-'))).toEqual(['rule-hit:rule']);
    expect((await todos.list()).find((todo) => todo.sourceMessageId === 'rule-hit')).toMatchObject({ scheduleId: rule.scheduleId });
    // A todo-only rule creates no forwarding work and no run.
    expect((await pool.query('SELECT count(*) FROM agent_schedule_forward_work')).rows[0].count).toBe('0');
    // The same message that mentions the admin gives one todo only (the rule runs first, the mention capture finds it).
    await ingest('rule-and-mention', { chatId: 'g-rule', text: 'urgent', mentions: [ADMIN] });
    expect((await todos.list()).filter((todo) => todo.sourceMessageId === 'rule-and-mention')).toHaveLength(1);
    // Switching the setting off stops the mention capture, not the rule.
    await todos.setAutoCapture(false);
    await ingest('off-mention', { mentions: [ADMIN] });
    await ingest('off-rule', { chatId: 'g-rule', text: 'urgent' });
    expect(await ids()).toEqual(expect.not.arrayContaining(['off-mention:mention']));
    expect(await ids()).toEqual(expect.arrayContaining(['off-rule:rule']));
    await todos.setAutoCapture(true);
  });

  it('lets a schedule job of a rule add a todo to the source chat of that rule only', async () => {
    const rule = await schedules.create(AgentScheduleCreateInputSchema.parse({ title: 'Agent rule', provider: 'claude', recurrence: { kind: 'message' },
      targets: [{ accountId: 'agent', chatType: 'group', chatId: 'g-agent-rule', title: 'Agent rule group' }],
      task: { type: 'message_forward', match: { mode: 'contains', keywords: ['hand over'] },
        actions: { forward: false, notify: false, todo: false, agent: { prompt: '', target: { accountId: 'agent', chatType: 'group', chatId: 'g-agent-rule', title: '' } } } },
      delivery: { mode: 'record_only' } }));
    await ingest('agent-hit', { chatId: 'g-agent-rule', text: 'hand over please' });
    const work = (await pool.query('SELECT work_id FROM agent_schedule_forward_work WHERE message_id = $1', ['agent-hit'])).rows[0];
    const jobId = (await pool.query(
      `INSERT INTO agent_jobs (job_id, provider, source_type, source_request_id, prompt, workspace_path, generation, status)
       VALUES (gen_random_uuid(), 'claude', 'schedule', $1, 'p', 'C:\\w', 0, 'running') RETURNING job_id`, [`schedule:${rule.scheduleId}:forward:${work.work_id}`])).rows[0].job_id as string;
    const tokens = new McpTokenRepository(pool);
    const call = (id: string, toolName: 'todo_add' | 'todo_list', requestedTodoChat?: { accountId: string; chatType: 'group'; chatId: string }) =>
      tokens.executeForInternalAgent({ context: { sourceType: 'job', jobId: id, generation: 0, accountId: null }, toolName, ...(requestedTodoChat ? { requestedTodoChat } : {}),
        execute: async ({ todoChat, todoScheduleId }) => ({ data: { todoChat, todoScheduleId }, resultCount: 1 }) });
    expect(await call(jobId, 'todo_add')).toEqual({ todoChat: { accountId: 'agent', chatType: 'group', chatId: 'g-agent-rule' }, todoScheduleId: rule.scheduleId });
    await expect(call(jobId, 'todo_add', { accountId: 'agent', chatType: 'group', chatId: 'g-todo' })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
    await expect(call(jobId, 'todo_list')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect((await tokens.verifyInternalAgentAccess({ context: { sourceType: 'job', jobId, generation: 0, accountId: null } })).todoTools).toEqual(['todo_add']);
    // Only one schedule job runs at a time. A schedule job that is not a rule run has no source chat.
    await pool.query("UPDATE agent_jobs SET status = 'completed' WHERE job_id = $1", [jobId]);
    const otherJobId = (await pool.query(
      `INSERT INTO agent_jobs (job_id, provider, source_type, source_request_id, prompt, workspace_path, generation, status)
       VALUES (gen_random_uuid(), 'claude', 'schedule', $1, 'p', 'C:\\w', 0, 'running') RETURNING job_id`, [`schedule:${rule.scheduleId}:1700000000`])).rows[0].job_id as string;
    await expect(call(otherJobId, 'todo_add')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect((await tokens.verifyInternalAgentAccess({ context: { sourceType: 'job', jobId: otherJobId, generation: 0, accountId: null } })).todoTools).toEqual([]);
  });
});
