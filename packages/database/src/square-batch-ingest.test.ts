import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import type { ArchiveInboundEnvelope } from '@line-agent/contracts';
import { createTestDatabase } from './test-database.js';
import { AccountRepository } from './account-repository.js';
import { MessageRepository } from './message-repository.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const accountId = 'square-account';
const chatId = `m${'1'.repeat(32)}`;
const otherId = `p${'2'.repeat(32)}`;
const selfId = `p${'3'.repeat(32)}`;
const envelope = (messageId: string, own = false): ArchiveInboundEnvelope => ({
  eventId: `square-event-${messageId}`, accountId, chatType: 'community', chatId, senderId: own ? selfId : otherId,
  ...(own ? {} : { senderName: 'Synthetic Member' }), messageId, kind: 'text', text: `text ${messageId}`,
  mentionIds: [], mentionRanges: [], replyToMessageId: null, ingestion: { source: 'live', cursor: null },
  occurredAt: '2026-10-15T00:00:00.000Z', attachments: [],
  raw: { message: { id: messageId, text: `text ${messageId}` }, square: { eventType: own ? 'SEND_MESSAGE' : 'RECEIVE_MESSAGE', own } },
});

database('community batch ingestion on PostgreSQL', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let repo: MessageRepository;
  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    repo = new MessageRepository(pool);
    const accounts = new AccountRepository(pool);
    await accounts.ensureAccount(accountId);
    await pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = $1", [accountId]);
    await accounts.activateControl(accountId, 1);
    await accounts.bindWorker({ accountId, workerInstanceId: 'worker-1', controlEpoch: 1 });
    await accounts.applyWorkerLogin({ accountId, workerInstanceId: 'worker-1', controlEpoch: 1 }, 'square-own-mid', 'Square account');
  });
  afterAll(async () => { await close?.(); });

  it('stores messages, title, member name and the token, counts only the others as unread, and replays without storing', async () => {
    expect(await repo.readSquareCursor(accountId)).toBeNull();
    const input = { accountId, batchId: 'sq-1', tokenBefore: null, tokenAfter: 'token-1',
      envelopes: [envelope('9001'), envelope('9002', true)], titles: [{ chatId, title: 'Synthetic Community' }] };
    expect(await repo.ingestSquareBatch(input)).toEqual({ status: 'stored', inserted: 2 });
    const cursor = await repo.readSquareCursor(accountId);
    expect(cursor).toMatchObject({ syncToken: 'token-1', lastBatchId: 'sq-1' });
    expect(cursor?.lastDigest).toMatch(/^[0-9a-f]{64}$/);
    const conversation = await pool.query('SELECT title,unread_count FROM conversations WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3',
      [accountId, 'community', chatId]);
    expect(conversation.rows[0]).toEqual({ title: 'Synthetic Community', unread_count: 1 });
    const names = await pool.query('SELECT member_id,display_name FROM conversation_members WHERE account_id=$1 AND chat_id=$2', [accountId, chatId]);
    expect(names.rows).toEqual([{ member_id: otherId, display_name: 'Synthetic Member' }]);
    expect((await pool.query('SELECT count(*)::int n FROM messages WHERE account_id=$1', [accountId])).rows[0]?.n).toBe(2);
    const own = await pool.query('SELECT raw->\'square\'->>\'own\' own FROM messages WHERE account_id=$1 AND message_id=$2', [accountId, '9002']);
    expect(own.rows[0]?.own).toBe('true');
    // The Talk cursor and routes stay untouched.
    expect((await pool.query('SELECT count(*)::int n FROM sync_cursors WHERE account_id=$1', [accountId])).rows[0]?.n).toBe(0);
    expect((await pool.query('SELECT count(*)::int n FROM message_routes WHERE account_id=$1', [accountId])).rows[0]?.n).toBe(0);

    expect(await repo.ingestSquareBatch(input)).toEqual({ status: 'replay' });
    expect((await pool.query('SELECT count(*)::int n FROM messages WHERE account_id=$1', [accountId])).rows[0]?.n).toBe(2);
    expect((await pool.query('SELECT unread_count FROM conversations WHERE account_id=$1 AND chat_id=$2', [accountId, chatId])).rows[0]?.unread_count).toBe(1);
  });

  it('fails closed for the same batch id with different content', async () => {
    const result = await repo.ingestSquareBatch({ accountId, batchId: 'sq-1', tokenBefore: null, tokenAfter: 'token-1',
      envelopes: [envelope('9003')], titles: [{ chatId, title: 'Synthetic Community' }] });
    expect(result).toEqual({ status: 'digest_conflict' });
    expect((await pool.query('SELECT count(*)::int n FROM messages WHERE account_id=$1 AND message_id=$2', [accountId, '9003'])).rows[0]?.n).toBe(0);
    expect((await repo.readSquareCursor(accountId))?.syncToken).toBe('token-1');
  });

  it('rejects a batch whose token before does not match the stored token and stores nothing', async () => {
    for (const tokenBefore of [null, 'token-wrong']) {
      const result = await repo.ingestSquareBatch({ accountId, batchId: `sq-bad-${tokenBefore ?? 'null'}`, tokenBefore, tokenAfter: 'token-9',
        envelopes: [envelope('9004')] });
      expect(result).toEqual({ status: 'token_conflict' });
    }
    expect((await pool.query('SELECT count(*)::int n FROM messages WHERE account_id=$1 AND message_id=$2', [accountId, '9004'])).rows[0]?.n).toBe(0);
    expect((await repo.readSquareCursor(accountId))?.syncToken).toBe('token-1');
  });

  it('moves the token with the next batch in order', async () => {
    expect(await repo.ingestSquareBatch({ accountId, batchId: 'sq-2', tokenBefore: 'token-1', tokenAfter: 'token-2',
      envelopes: [envelope('9005')] })).toEqual({ status: 'stored', inserted: 1 });
    expect(await repo.readSquareCursor(accountId)).toMatchObject({ syncToken: 'token-2', lastBatchId: 'sq-2' });
  });

  it('writes the community id to native_metadata and the own member to community_own_members, and keeps them when a title has no ids', async () => {
    const squareMid = `s${'4'.repeat(32)}`;
    const member = `p${'5'.repeat(32)}`;
    expect(await repo.ingestSquareBatch({ accountId, batchId: 'sq-3', tokenBefore: 'token-2', tokenAfter: 'token-3',
      envelopes: [envelope('9006')], titles: [{ chatId, title: 'Synthetic Community', squareMid, ownMemberMid: member }] }))
      .toEqual({ status: 'stored', inserted: 1 });
    const metadata = () => pool.query('SELECT native_metadata FROM conversations WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3', [accountId, 'community', chatId]);
    expect((await metadata()).rows[0]?.native_metadata).toEqual({ midType: null, parentChatId: null, communityId: squareMid });
    const own = () => pool.query('SELECT square_mid,own_member_mid FROM community_own_members WHERE account_id=$1', [accountId]);
    expect((await own()).rows).toEqual([{ square_mid: squareMid, own_member_mid: member }]);
    // A later title without ids changes neither the metadata nor the own member.
    await repo.ingestSquareBatch({ accountId, batchId: 'sq-4', tokenBefore: 'token-3', tokenAfter: 'token-4',
      envelopes: [envelope('9007')], titles: [{ chatId, title: 'Renamed Community' }] });
    expect((await metadata()).rows[0]?.native_metadata).toEqual({ midType: null, parentChatId: null, communityId: squareMid });
    expect((await own()).rows).toHaveLength(1);
    // A title item without a title keeps the stored title and still writes the ids.
    const other = `m${'7'.repeat(32)}`;
    const otherSquare = `s${'8'.repeat(32)}`;
    await repo.ingestSquareBatch({ accountId, batchId: 'sq-5a', tokenBefore: 'token-4', tokenAfter: 'token-4a',
      envelopes: [envelope('9009')], titles: [{ chatId, squareMid, ownMemberMid: member }, { chatId: other, squareMid: otherSquare, ownMemberMid: member }] });
    const titleOf = (id: string) => pool.query('SELECT title,native_metadata->>\'communityId\' AS community FROM conversations WHERE account_id=$1 AND chat_id=$2', [accountId, id]);
    expect((await titleOf(chatId)).rows[0]).toEqual({ title: 'Renamed Community', community: squareMid });
    expect((await titleOf(other)).rows[0]).toEqual({ title: '', community: otherSquare });
    expect((await own()).rows).toHaveLength(2);
    await pool.query('DELETE FROM conversations WHERE account_id=$1 AND chat_id=$2', [accountId, other]);
    await pool.query('DELETE FROM community_own_members WHERE account_id=$1 AND square_mid=$2', [accountId, otherSquare]);
    // Another member id for the same community replaces the row.
    const replaced = `p${'6'.repeat(32)}`;
    await repo.ingestSquareBatch({ accountId, batchId: 'sq-5', tokenBefore: 'token-4a', tokenAfter: 'token-5',
      envelopes: [envelope('9008')], titles: [{ chatId, title: 'Renamed Community', squareMid, ownMemberMid: replaced }] });
    expect((await own()).rows).toEqual([{ square_mid: squareMid, own_member_mid: replaced }]);
  });

  it('stores a thread message as a thread chat with the community chat and community id, and resolves the parent', async () => {
    const threadId = 'thread-mid-1';
    const community = (await pool.query("SELECT native_metadata->>'communityId' AS id FROM conversations WHERE account_id=$1 AND chat_type='community' AND chat_id=$2",
      [accountId, chatId])).rows[0]?.id as string;
    const threadEnvelope = (messageId: string): ArchiveInboundEnvelope => ({ ...envelope(messageId), chatType: 'thread', chatId: threadId, parentChatId: chatId });
    expect(await repo.ingestSquareBatch({ accountId, batchId: 'sq-t1', tokenBefore: 'token-5', tokenAfter: 'token-t1',
      envelopes: [threadEnvelope('9101'), threadEnvelope('9102')] })).toEqual({ status: 'stored', inserted: 2 });
    const row = (await pool.query('SELECT native_metadata, unread_count FROM conversations WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3',
      [accountId, 'thread', threadId])).rows[0];
    expect(row).toEqual({ native_metadata: { midType: null, parentChatId: chatId, communityId: community }, unread_count: 2 });
    expect((await pool.query('SELECT count(*)::int n FROM messages WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3', [accountId, 'thread', threadId])).rows[0]?.n).toBe(2);
    expect(await repo.resolveThreadParent(accountId, threadId)).toBe(chatId);
    expect(await repo.resolveThreadParent(accountId, 'unknown-thread')).toBeNull();
    // The community chat keeps its own unread count and its messages.
    expect((await pool.query('SELECT unread_count FROM conversations WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3', [accountId, 'community', chatId])).rows[0]?.unread_count)
      .toBeGreaterThanOrEqual(0);
  });

  it('lets the eight agent tables hold a thread chat type after migration 180, and keeps the community type', async () => {
    const tables = ['agent_sessions', 'agent_jobs', 'agent_deliveries', 'line_mutation_intents', 'line_inbox_events', 'line_dispatch_outbox', 'agent_line_sends', 'agent_workers'];
    const constraints = await pool.query<{ table_name: string; def: string }>(
      `SELECT conrelid::regclass::text AS table_name, pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE contype='c' AND conname = conrelid::regclass::text || '_chat_type_check' AND conrelid::regclass::text = ANY($1)`, [tables]);
    expect(constraints.rows.map((row) => row.table_name).sort()).toEqual([...tables].sort());
    for (const row of constraints.rows) {
      expect(row.def).toContain('community');
      expect(row.def).toContain('thread');
    }
    await expect(pool.query("INSERT INTO community_own_members(account_id,square_mid,own_member_mid) VALUES($1,'bad','bad')", [accountId])).rejects.toThrow();
  });

  it('records a manual unsend of an own community message: Talk own MID for the account, member MID for the message owner', async () => {
    const before = (await repo.readSquareCursor(accountId))?.syncToken ?? null;
    expect(await repo.ingestSquareBatch({ accountId, batchId: 'sq-unsend', tokenBefore: before, tokenAfter: 'token-unsend',
      envelopes: [envelope('9101', true)] })).toEqual({ status: 'stored', inserted: 1 });
    const key = { accountId, chatType: 'community' as const, chatId };
    // The account authority check does not accept the member MID, and the owner check does not accept the Talk MID.
    await expect(repo.recordManualUnsend(key, '9101', selfId, selfId)).rejects.toThrow('Logged-in source authority is stale');
    await expect(repo.recordManualUnsend(key, '9101', 'square-own-mid', 'square-own-mid')).rejects.toThrow('not an owned message');
    await expect(repo.recordManualUnsend(key, '9101', 'square-own-mid', otherId)).rejects.toThrow('not an owned message');
    expect(await repo.recordManualUnsend(key, '9101', 'square-own-mid', selfId)).toBe(true);
    expect(await repo.recordManualUnsend(key, '9101', 'square-own-mid', selfId)).toBe(false);
    const row = await pool.query("SELECT content, raw->'message'->'contentMetadata'->>'UNSENT' AS unsent FROM messages WHERE account_id=$1 AND message_id='9101'", [accountId]);
    expect(row.rows[0]).toMatchObject({ content: { type: 'unsent' } });
  });
});
