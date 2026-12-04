import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { AccountRepository } from './account-repository.js';
import {
  activeGeneration, endGeneration, latestGeneration, setAbsorbedVersion, outputBlockersAfter, setMidTurnVerdict, startGeneration,
  ConversationRepository,
} from './conversation-repository.js';
import { ConversationReplyItemsRepository } from './conversation-reply-items-repository.js';
import { createTestDatabase } from './test-database.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

database('generations, mid-turn verdicts and plan dependencies (migration 157, real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let repo: ConversationRepository;
  let items: ConversationReplyItemsRepository;
  let controlEpoch: number;
  let sequence = 0;

  async function message(chatId: string, messageId: string, at: number, joinQueuedTurn?: boolean): Promise<Awaited<ReturnType<ConversationRepository['receiveMessage']>>> {
    await pool.query("INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ('acct-G', 'direct', $1) ON CONFLICT DO NOTHING", [chatId]);
    await pool.query(
      `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, ingestion_source, occurred_at, raw)
       VALUES ('acct-G', $1, $1, $2, 'direct', 'sender', 'text', 'live', $3, '{}') ON CONFLICT DO NOTHING`, [messageId, chatId, new Date(at)]);
    return repo.receiveMessage({ accountId: 'acct-G', chatId, messageId, kind: 'text', occurredAt: new Date(at),
      ...(joinQueuedTurn === undefined ? {} : { joinQueuedTurn }) });
  }

  /** A Session with one Turn and one job. */
  async function fixture(): Promise<{ sessionId: string; turnId: string; jobId: string; chatId: string }> {
    sequence += 1;
    const chatId = `gen-chat-${sequence}`;
    const first = await message(chatId, `${chatId}-m1`, 1000);
    const sessionId = first.session.sessionId;
    const turn = await repo.withSessionLock(sessionId, (client) => repo.createTurn(client, { sessionId, expectedVersion: first.version, stalled: false }));
    const senderId = `gen-sender-${sequence}`;
    const grantId = randomUUID();
    const jobId = randomUUID();
    await pool.query(`INSERT INTO line_friend_whitelist_grants (grant_id, target_mid, capability, version, state)
      VALUES ($1, $2, 'AGENT_USE', 1, 'ACTIVE')`, [grantId, senderId]);
    await pool.query(
      `INSERT INTO agent_jobs (job_id, account_id, chat_type, chat_id, provider, source_type, source_message_id, source_sender_id, prompt, workspace_path,
         generation, status, creation_epoch, direct_friend_grant_id, direct_friend_grant_version, free_mode, turn_id)
       VALUES ($1, 'acct-G', 'direct', $2, 'claude', 'line', $3, $4, 'prompt', 'C:\\work', 0, 'running', $5, $6, 1, false, $7)`,
      [jobId, chatId, `${chatId}-m1`, senderId, controlEpoch, grantId, turn!.turnId]);
    return { sessionId, turnId: turn!.turnId, jobId, chatId };
  }

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    repo = new ConversationRepository(pool);
    items = new ConversationReplyItemsRepository(pool);
    const accounts = new AccountRepository(pool);
    await accounts.ensureAccount('acct-G');
    await pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = 'acct-G'");
    controlEpoch = (await accounts.getControlState()).controlEpoch;
    await accounts.activateControl('acct-G', controlEpoch);
  });
  afterAll(async () => { await close?.(); });

  it('starts, advances and ends generations; a job has at most one active generation', async () => {
    const { sessionId, turnId, jobId } = await fixture();
    await repo.withSessionLock(sessionId, async (client) => {
      const first = await startGeneration(client, { sessionId, jobId, turnId, baseVersion: 1 });
      const active = await activeGeneration(client, jobId);
      expect(active).toMatchObject({ id: first, baseVersion: 1, absorbedVersion: 1, status: 'active', endReason: null, endedAt: null });
      expect(await setAbsorbedVersion(client, first, 3)).toBe(true);
      expect(await setAbsorbedVersion(client, first, 2)).toBe(true);
      expect((await activeGeneration(client, jobId))!.absorbedVersion).toBe(3);
      await client.query('SAVEPOINT s');
      await expect(startGeneration(client, { sessionId, jobId, turnId, baseVersion: 1 })).rejects.toThrow();
      await client.query('ROLLBACK TO SAVEPOINT s');
      expect(await endGeneration(client, first, 'replanned', 'redirect')).toBe(true);
      expect(await endGeneration(client, first, 'failed', 'late')).toBe(false);
      expect(await setAbsorbedVersion(client, first, 9)).toBe(false);
      expect(await activeGeneration(client, jobId)).toBeNull();
      const second = await startGeneration(client, { sessionId, jobId, turnId, baseVersion: 3 });
      expect(second).not.toBe(first);
    });
    const latest = await latestGeneration(pool, jobId);
    expect(latest).toMatchObject({ baseVersion: 3, absorbedVersion: 3, status: 'active' });
    // Both generations have the same started_at (one transaction): the newest one is chosen by seq.
    const times = (await pool.query<{ n: string }>('SELECT count(DISTINCT started_at) AS n FROM conversation_generations WHERE job_id = $1', [jobId])).rows[0]!.n;
    expect(times).toBe('1');
    expect(latest!.status).toBe('active');
    expect(await latestGeneration(pool, randomUUID())).toBeNull();
    await expect(pool.query("UPDATE conversation_generations SET status = 'bogus' WHERE job_id = $1", [jobId])).rejects.toThrow();
  });

  it('records the verdict; only pending messages above the version without a queue verdict block the send', async () => {
    const { sessionId, chatId } = await fixture();
    // The Session is queued: joinQueuedTurn false keeps the messages pending.
    await message(chatId, `${chatId}-m2`, 2000, false);
    await message(chatId, `${chatId}-m3`, 3000, false);
    await message(chatId, `${chatId}-m4`, 4000, false);
    await repo.withSessionLock(sessionId, async (client) => {
      const versions = async (after: number): Promise<number[]> => (await outputBlockersAfter(client, sessionId, after)).map((m) => m.version);
      expect((await outputBlockersAfter(client, sessionId, 1)).map((m) => [m.messageId, m.version])).toEqual([[`${chatId}-m2`, 2], [`${chatId}-m3`, 3], [`${chatId}-m4`, 4]]);
      // A supplement verdict (the steer echo is not read yet) still blocks.
      expect(await setMidTurnVerdict(client, sessionId, [`${chatId}-m2`], 'supplement')).toBe(1);
      expect(await setMidTurnVerdict(client, sessionId, [], 'queue')).toBe(0);
      expect(await versions(1)).toEqual([2, 3, 4]);
      // A message at or below the version does not block.
      expect(await versions(2)).toEqual([3, 4]);
      expect(await versions(4)).toEqual([]);
      // A queue verdict does not block.
      expect(await setMidTurnVerdict(client, sessionId, [`${chatId}-m3`], 'queue')).toBe(1);
      expect(await versions(1)).toEqual([2, 4]);
      await client.query('SAVEPOINT s');
      await expect(setMidTurnVerdict(client, sessionId, [`${chatId}-m4`], 'bogus' as never)).rejects.toThrow();
      await client.query('ROLLBACK TO SAVEPOINT s');
      // An ignored message does not block, even with a blocking verdict.
      await client.query("UPDATE conversation_messages SET state = 'ignored' WHERE session_id = $1 AND message_id = $2", [sessionId, `${chatId}-m4`]);
      expect(await versions(1)).toEqual([2]);
      await setMidTurnVerdict(client, sessionId, [`${chatId}-m2`], 'queue');
      expect(await versions(0)).toEqual([]);
    });
  });

  it('appends points with dependencies after the last seq and drops the open points', async () => {
    const { jobId, chatId } = await fixture();
    const base = { jobId, accountId: 'acct-G', chatId };
    const first = await items.replacePlan({ ...base, texts: ['一', '二'] });
    expect(first.map((row) => row.dependsOn)).toEqual([[], []]);
    expect(await items.markAnswered(first[0]!.itemId)).toBe(true);
    const next = await items.appendItems({ ...base, items: [{ text: '三', dependsOn: [2] }, { text: '四', dependsOn: [1, 3] }, { text: '五' }] });
    expect(next.map((row) => [row.seq, row.text, row.status, row.dependsOn])).toEqual([
      [1, '一', 'answered', []], [2, '二', 'open', []], [3, '三', 'open', [2]], [4, '四', 'open', [1, 3]], [5, '五', 'open', []]]);
    await expect(items.appendItems({ ...base, items: [{ text: '六', dependsOn: [7] }] })).rejects.toThrow(RangeError);
    await expect(items.appendItems({ ...base, items: [] })).rejects.toThrow(RangeError);
    expect((await items.list([jobId])).map((row) => row.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(await items.dropOpen(jobId)).toBe(4);
    expect((await items.list([jobId])).map((row) => row.status)).toEqual(['answered', 'dropped', 'dropped', 'dropped', 'dropped']);
    expect(await items.dropOpen(jobId)).toBe(0);
    // replacePlan still keeps the dropped points and numbers the new points after them.
    const replaced = await items.replacePlan({ ...base, texts: ['七'] });
    expect(replaced.at(-1)).toMatchObject({ seq: 6, text: '七', status: 'open', dependsOn: [] });
  });
});
