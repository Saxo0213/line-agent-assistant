import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { AccountRepository } from './account-repository.js';
import { AgentRepository } from './agent-repository.js';
import { ConversationRepository } from './conversation-repository.js';
import { readCommandRecord } from './command-scopes.js';
import { createTestDatabase } from './test-database.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const ACCOUNT = 'scope-account';

database('applied commands of a chat without a Session (migration 156, real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let agents: AgentRepository;
  let sequence = 0;
  const freshChat = (): string => `scope-chat-${(sequence += 1)}`;

  const storeMessage = async (chatType: string, chatId: string, messageId: string): Promise<void> => {
    await pool.query('INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [ACCOUNT, chatType, chatId]);
    await pool.query(
      `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, text_content, ingestion_source, occurred_at, raw)
       VALUES ($1, $2, $2, $3, $4, 'person', 'text', 'x', 'live', now(), '{}')`, [ACCOUNT, messageId, chatId, chatType]);
  };
  /** A command message and its route (what the ingest records). Nothing about a target is stored. */
  const routeCommand = async (chatType: 'direct' | 'group', chatId: string, messageId: string, command: 'stop' | 'new'): Promise<void> => {
    await storeMessage(chatType, chatId, messageId);
    await pool.query('INSERT INTO message_routes (account_id, message_id, action, creation_epoch) VALUES ($1, $2, $3, 1)', [ACCOUNT, messageId, command]);
  };
  const setGenerations = async (chatType: string, chatId: string, claude: number, codex: number): Promise<void> => {
    for (const [provider, generation] of [['claude', claude], ['codex', codex]] as const) {
      await pool.query(
        `INSERT INTO agent_sessions (chat_type, chat_id, provider, source_type, generation) VALUES ($1, $2, $3, 'line', $4)
         ON CONFLICT (chat_type, chat_id, provider, source_type) DO UPDATE SET generation = $4`, [chatType, chatId, provider, generation]);
    }
  };
  const generationOf = async (chatId: string, provider = 'claude') =>
    (await pool.query('SELECT generation FROM agent_sessions WHERE chat_id = $1 AND provider = $2', [chatId, provider])).rows[0]?.generation as number | undefined;
  const insertJob = async (chatId: string, status: 'queued' | 'running', generation = 0): Promise<string> => {
    const jobId = randomUUID();
    const messageId = `job-message-${jobId}`;
    await storeMessage('group', chatId, messageId);
    await pool.query(
      `INSERT INTO agent_jobs (job_id, account_id, chat_type, chat_id, provider, source_type, source_message_id, prompt, workspace_path, generation, creation_epoch, status)
       VALUES ($1, $2, 'group', $3, 'claude', 'line', $4, 'p', 'C:\\workspace', $5, 1, $6)`, [jobId, ACCOUNT, chatId, messageId, generation, status]);
    return jobId;
  };
  const statusOf = async (jobId: string) => (await pool.query('SELECT status FROM agent_jobs WHERE job_id = $1', [jobId])).rows[0].status as string;

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    agents = new AgentRepository(pool);
    const accounts = new AccountRepository(pool);
    await accounts.ensureAccount(ACCOUNT);
    await pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = $1", [ACCOUNT]);
    await accounts.activateControl(ACCOUNT, 1);
    await accounts.bindWorker({ accountId: ACCOUNT, workerInstanceId: 'worker-1', controlEpoch: 1 });
    await accounts.applyWorkerLogin({ accountId: ACCOUNT, workerInstanceId: 'worker-1', controlEpoch: 1 }, 'scope-own-mid', 'Scope account');
  });
  afterAll(async () => { await close?.(); });

  it('a group /stop applies in one transaction: it cancels the jobs of the chat and records them; a retry returns the record and cancels nothing (round 5, item 7)', async () => {
    const chat = freshChat();
    const key = { accountId: ACCOUNT, chatType: 'group' as const, chatId: chat };
    const first = await insertJob(chat, 'running');
    const second = await insertJob(chat, 'queued');
    await routeCommand('group', chat, `${chat}-stop`, 'stop');
    // Nothing is recorded at ingest: the command is pending.
    expect(await readCommandRecord(pool, ACCOUNT, `${chat}-stop`)).toBeNull();
    const applied = await agents.applyChatStop(key, `${chat}-stop`);
    expect(applied.replay).toBe(false);
    expect([...applied.jobIds].sort()).toEqual([first, second].sort());
    expect(await statusOf(first)).toBe('cancelled');
    expect(await readCommandRecord(pool, ACCOUNT, `${chat}-stop`)).toMatchObject({ command: 'stop' });
    // The acknowledgement failed. A new job of the chat starts (a later job of the same chat, generation and Session-less queue).
    const later = await insertJob(chat, 'running');
    const retry = await agents.applyChatStop(key, `${chat}-stop`);
    expect(retry.replay).toBe(true);
    expect([...retry.jobIds].sort()).toEqual([first, second].sort());
    expect(await statusOf(later)).toBe('running');
  });

  it('a group /new applies in one transaction (generation +1 once, jobs cancelled, record); a retry cancels and raises nothing and returns the record', async () => {
    const chat = freshChat();
    const key = { accountId: ACCOUNT, chatType: 'group' as const, chatId: chat };
    await setGenerations('group', chat, 2, 2);
    const running = await insertJob(chat, 'running', 2);
    await routeCommand('group', chat, `${chat}-new`, 'new');
    const reset = await agents.resetConversationForMessage(key, `${chat}-new`);
    expect(reset).toMatchObject({ result: 'applied', cancelledJobIds: [running], recorded: true });
    expect(await generationOf(chat)).toBe(3);
    expect(await statusOf(running)).toBe('cancelled');
    // A job of the new generation starts. The retry returns the record, raises no generation and cancels nothing.
    const fresh = await insertJob(chat, 'running', 3);
    const retry = await agents.resetConversationForMessage(key, `${chat}-new`);
    expect(retry).toMatchObject({ result: 'already_applied', cancelledJobIds: [running], recorded: true });
    expect(await generationOf(chat)).toBe(3);
    expect(await statusOf(fresh)).toBe('running');
  });

  it('a /new that was applied before the upgrade (route marked, no record) returns no job and no record', async () => {
    const chat = freshChat();
    const key = { accountId: ACCOUNT, chatType: 'group' as const, chatId: chat };
    await routeCommand('group', chat, `${chat}-old-new`, 'new');
    await pool.query('UPDATE message_routes SET generation_applied_at = now() WHERE account_id = $1 AND message_id = $2', [ACCOUNT, `${chat}-old-new`]);
    const job = await insertJob(chat, 'running');
    expect(await agents.resetConversationForMessage(key, `${chat}-old-new`)).toMatchObject({ result: 'already_applied', cancelledJobIds: [], recorded: false });
    expect(await statusOf(job)).toBe('running');
  });

  it('a /new for a route that is not a current /new of the chat is stale and changes nothing', async () => {
    const chat = freshChat();
    const key = { accountId: ACCOUNT, chatType: 'group' as const, chatId: chat };
    await routeCommand('group', chat, `${chat}-stop`, 'stop');
    const job = await insertJob(chat, 'running');
    expect(await agents.resetConversationForMessage(key, `${chat}-stop`)).toMatchObject({ result: 'stale', recorded: false });
    expect(await statusOf(job)).toBe('running');
  });

  it('records the Turn messages that a job supplied, once for the same rows', async () => {
    const chat = freshChat();
    const conversations = new ConversationRepository(pool);
    await pool.query("INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ($1, 'direct', $2) ON CONFLICT DO NOTHING", [ACCOUNT, chat]);
    await pool.query(
      `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, text_content, ingestion_source, occurred_at, raw)
       VALUES ($1, $2, $2, $3, 'direct', 'person', 'text', 'x', 'live', now(), '{}')`, [ACCOUNT, `${chat}-m1`, chat]);
    const received = await conversations.receiveMessage({ accountId: ACCOUNT, chatId: chat, messageId: `${chat}-m1`, kind: 'text', occurredAt: new Date() });
    const turnId = await conversations.withSessionLock(received.session.sessionId, async (client) =>
      (await conversations.createTurn(client, { sessionId: received.session.sessionId, expectedVersion: received.version, stalled: false }))!.turnId);
    const jobId = randomUUID();
    await pool.query(
      `INSERT INTO agent_jobs (job_id, account_id, chat_type, chat_id, provider, source_type, source_message_id, prompt, workspace_path, generation, creation_epoch, status, turn_id)
       VALUES ($1, $2, 'direct', $3, 'claude', 'line', $4, 'p', 'C:\\workspace', 1, 1, 'running', $5)`, [jobId, ACCOUNT, chat, `${chat}-m1`, turnId]);
    await agents.recordSuppliedTurnMessages(jobId);
    await agents.recordSuppliedTurnMessages(jobId);
    expect((await pool.query('SELECT message_id, version FROM job_supplied_messages WHERE job_id = $1', [jobId])).rows).toEqual([{ message_id: `${chat}-m1`, version: '1' }]);
  });
});
