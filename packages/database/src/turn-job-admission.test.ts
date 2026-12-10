import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { AccountRepository } from './account-repository.js';
import { ConversationRepository } from './conversation-repository.js';
import { MessageRepository, type TurnJobDecision } from './message-repository.js';
import { createTestDatabase } from './test-database.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const ACCOUNT = 'turn-account';
const eligible: TurnJobDecision = { eligible: true, provider: 'codex', prompt: 'hello', workspacePath: 'C:\\trusted' };

database('admission of a Turn job (real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let messages: MessageRepository;
  let conversations: ConversationRepository;
  let sequence = 0;

  /** A collecting Session with one message and its Turn. Returns what admitTurnJob needs. */
  async function turn(): Promise<{ sessionId: string; turnId: string; messageId: string; chatId: string }> {
    const chatId = `turn-chat-${(sequence += 1)}`;
    const messageId = `${chatId}-m1`;
    await pool.query("INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ($1, 'direct', $2) ON CONFLICT DO NOTHING", [ACCOUNT, chatId]);
    await pool.query(
      `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, ingestion_source, occurred_at, raw)
       VALUES ($1, $2, $2, $3, 'direct', 'person', 'text', 'live', now(), '{}')`, [ACCOUNT, messageId, chatId]);
    const received = await conversations.receiveMessage({ accountId: ACCOUNT, chatId, messageId, kind: 'text', occurredAt: new Date() });
    const made = await conversations.withSessionLock(received.session.sessionId, (client) =>
      conversations.createTurn(client, { sessionId: received.session.sessionId, expectedVersion: received.version, stalled: false }));
    return { sessionId: received.session.sessionId, turnId: made!.turnId, messageId, chatId };
  }

  const admit = (t: Awaited<ReturnType<typeof turn>>, overrides: { workerInstanceId?: string; decision?: TurnJobDecision } = {}) =>
    conversations.withSessionLock(t.sessionId, (client) => messages.admitTurnJob(client, {
      accountId: ACCOUNT, chatType: 'direct', chatId: t.chatId, turnId: t.turnId, sourceMessageId: t.messageId, senderId: 'person',
      workerInstanceId: overrides.workerInstanceId ?? 'worker-1', controlEpoch: 1, decision: overrides.decision ?? eligible,
    }));

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    messages = new MessageRepository(pool);
    conversations = new ConversationRepository(pool);
    const accounts = new AccountRepository(pool);
    await accounts.ensureAccount(ACCOUNT);
    await pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = $1", [ACCOUNT]);
    await accounts.activateControl(ACCOUNT, 1);
    await accounts.bindWorker({ accountId: ACCOUNT, workerInstanceId: 'worker-1', controlEpoch: 1 });
    await accounts.applyWorkerLogin({ accountId: ACCOUNT, workerInstanceId: 'worker-1', controlEpoch: 1 }, 'turn-own-mid', 'Turn account');
  });
  afterAll(async () => { await close?.(); });

  it('inserts one job with the turn_id and returns the same job for the same source message', async () => {
    const t = await turn();
    const first = await admit(t);
    expect(first).toMatchObject({ kind: 'job', status: 'queued' });
    const again = await admit(t);
    expect(again).toMatchObject({ kind: 'job', jobId: (first as { jobId: string }).jobId });
    const rows = await pool.query('SELECT turn_id, source_message_id, prompt, status FROM agent_jobs WHERE account_id = $1 AND source_message_id = $2', [ACCOUNT, t.messageId]);
    expect(rows.rows).toEqual([{ turn_id: t.turnId, source_message_id: t.messageId, prompt: 'hello', status: 'queued' }]);
  });

  it('stores provider_pinned true only for a decision from a one-off provider prefix', async () => {
    const plain = await turn();
    const pinned = await turn();
    const failed = await turn();
    await admit(plain);
    await admit(pinned, { decision: { ...eligible, provider: 'agy', providerPinned: true } });
    await admit(failed, { decision: { eligible: false, providerPinned: true,
      workspaceFailure: { provider: 'agy', prompt: 'x', workspacePath: null, code: 'INVALID_WORKSPACE', reason: 'bad folder' } } });
    const read = async (t: Awaited<ReturnType<typeof turn>>) => (await pool.query(
      'SELECT provider, provider_pinned FROM agent_jobs WHERE account_id = $1 AND source_message_id = $2', [ACCOUNT, t.messageId])).rows;
    expect(await read(plain)).toEqual([{ provider: 'codex', provider_pinned: false }]);
    expect(await read(pinned)).toEqual([{ provider: 'agy', provider_pinned: true }]);
    expect(await read(failed)).toEqual([{ provider: 'agy', provider_pinned: true }]);
  });

  it('creates a failed job with a failed event for a workspace failure', async () => {
    const t = await turn();
    const result = await admit(t, { decision: { eligible: false, workspaceFailure: { provider: 'claude', prompt: 'x', workspacePath: null, code: 'INVALID_WORKSPACE', reason: 'bad folder' } } });
    expect(result).toMatchObject({ kind: 'job', status: 'failed' });
    const events = await pool.query('SELECT event FROM agent_events WHERE job_id = $1', [(result as { jobId: string }).jobId]);
    expect(events.rows[0]?.event).toMatchObject({ type: 'failed', code: 'INVALID_WORKSPACE', message: 'bad folder' });
  });

  it('returns no_binding for a stale worker lease and creates no job', async () => {
    const t = await turn();
    expect(await admit(t, { workerInstanceId: 'other-worker' })).toEqual({ kind: 'no_binding' });
    expect((await pool.query('SELECT count(*)::int AS n FROM agent_jobs WHERE source_message_id = $1', [t.messageId])).rows[0]?.n).toBe(0);
  });

  it('returns not_authorized when the friend grant is not valid and creates no job', async () => {
    const t = await turn();
    const result = await admit(t, { decision: { ...eligible, authorization: { directGrantId: randomUUID(), directGrantVersion: 1 } } });
    expect(result).toEqual({ kind: 'not_authorized' });
    expect((await pool.query('SELECT count(*)::int AS n FROM agent_jobs WHERE source_message_id = $1', [t.messageId])).rows[0]?.n).toBe(0);
  });

  it('changes the prompt of a queued job only', async () => {
    const t = await turn();
    const job = await admit(t) as { jobId: string };
    expect(await conversations.withSessionLock(t.sessionId, (client) => messages.updateQueuedJobPrompt(client, job.jobId, 'changed'))).toBe(true);
    expect((await pool.query('SELECT prompt FROM agent_jobs WHERE job_id = $1', [job.jobId])).rows[0]?.prompt).toBe('changed');
    await pool.query("UPDATE agent_jobs SET status = 'cancelled', completed_at = now() WHERE job_id = $1", [job.jobId]);
    expect(await conversations.withSessionLock(t.sessionId, (client) => messages.updateQueuedJobPrompt(client, job.jobId, 'late'))).toBe(false);
    expect((await pool.query('SELECT prompt FROM agent_jobs WHERE job_id = $1', [job.jobId])).rows[0]?.prompt).toBe('changed');
  });
});
