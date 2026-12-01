import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { ExternalSessionRepository } from './external-session-repository.js';
import { createTestDatabase } from './test-database.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

database('External session replies (real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let repo: ExternalSessionRepository;
  const KEY = 'session-key-0001';

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    repo = new ExternalSessionRepository(pool);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await repo.upsertSession(client, { accountId: 'acc-agent', sessionKey: KEY, label: 'Build' });
      await client.query('COMMIT');
    } finally { client.release(); }
  });
  afterAll(async () => { await close(); });

  it('gives each session of an account the next seq and keeps it on a later call', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const second = await repo.upsertSession(client, { accountId: 'acc-agent', sessionKey: 'session-key-0002', label: 'Other' });
      const again = await repo.upsertSession(client, { accountId: 'acc-agent', sessionKey: KEY, label: 'Renamed' });
      await client.query('COMMIT');
      expect(second.seq).toBe(2);
      expect(again).toMatchObject({ seq: 1, label: 'Build' });
    } finally { client.release(); }
  });

  it('writes a reply once for an inbound message and marks it delivered once', async () => {
    const first = await repo.insertReply({ sessionKey: KEY, source: 'quote', inboundMessageId: 'in-1', text: 'hello', attachmentIds: [] });
    const repeat = await repo.insertReply({ sessionKey: KEY, source: 'agent', inboundMessageId: 'in-1', text: 'other', attachmentIds: [], note: 'n' });
    expect(first.inserted).toBe(true);
    expect(repeat).toMatchObject({ inserted: false, reply: { replyId: first.reply.replyId, text: 'hello', source: 'quote' } });
    const taken = await repo.takeUndeliveredReplies(KEY);
    expect(taken.map((reply) => reply.text)).toEqual(['hello']);
    expect(taken[0]!.deliveredAt).not.toBeNull();
    expect(await repo.takeUndeliveredReplies(KEY)).toEqual([]);
    expect((await repo.listReplies(KEY)).map((reply) => reply.replyId)).toEqual([first.reply.replyId]);
  });

  it('allows only delivered_at to change, and only from NULL to a time', async () => {
    const { reply } = await repo.insertReply({ sessionKey: KEY, source: 'quote', inboundMessageId: 'in-2', text: 'secret', attachmentIds: [] });
    await expect(pool.query("UPDATE external_session_replies SET text = 'changed' WHERE reply_id = $1", [reply.replyId])).rejects.toThrow(/append-only/);
    await expect(pool.query("UPDATE external_session_replies SET delivered_at = now(), note = 'x' WHERE reply_id = $1", [reply.replyId])).rejects.toThrow(/append-only/);
    await pool.query('UPDATE external_session_replies SET delivered_at = clock_timestamp() WHERE reply_id = $1', [reply.replyId]);
    await expect(pool.query('UPDATE external_session_replies SET delivered_at = NULL WHERE reply_id = $1', [reply.replyId])).rejects.toThrow(/append-only/);
    await expect(pool.query("UPDATE external_session_replies SET delivered_at = now() + interval '1 hour' WHERE reply_id = $1", [reply.replyId])).rejects.toThrow(/append-only/);
    await expect(pool.query('DELETE FROM external_session_replies WHERE reply_id = $1', [reply.replyId])).rejects.toThrow(/append-only/);
    await expect(pool.query('TRUNCATE external_session_replies')).rejects.toThrow(/append-only/);
    const row = await pool.query<{ text: string }>('SELECT text FROM external_session_replies WHERE reply_id = $1', [reply.replyId]);
    expect(row.rows[0]!.text).toBe('secret');
  });

  describe('watches for contact replies', () => {
    const ACCOUNT = 'acc-agent';
    const open = async (key: string, label: string) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const session = await repo.upsertSession(client, { accountId: ACCOUNT, sessionKey: key, label });
        await client.query('COMMIT');
        return session;
      } finally { client.release(); }
    };
    const find = (chatId: string, quotedMessageId: string | null = null) => repo.findSessionForContactMessage({ accountId: ACCOUNT, chatId, quotedMessageId });

    it('picks the quoted session first, else the watch with the newest last send, and ignores a chat without a watch', async () => {
      await open('watch-key-0001', 'One');
      await open('watch-key-0002', 'Two');
      await repo.openOrExtendWatch({ sessionKey: 'watch-key-0001', accountId: ACCOUNT, chatId: 'u-c1' });
      await repo.openOrExtendWatch({ sessionKey: 'watch-key-0002', accountId: ACCOUNT, chatId: 'u-c1' });
      await repo.recordMessage({ accountId: ACCOUNT, lineMessageId: 'out-w1', sessionKey: 'watch-key-0001' });
      expect((await find('u-c1'))?.sessionKey).toBe('watch-key-0002');
      expect((await find('u-c1', 'out-w1'))?.sessionKey).toBe('watch-key-0001');
      // Extending the first watch makes it the newest.
      await repo.openOrExtendWatch({ sessionKey: 'watch-key-0001', accountId: ACCOUNT, chatId: 'u-c1' });
      expect((await find('u-c1'))?.sessionKey).toBe('watch-key-0001');
      expect(await find('u-other')).toBeNull();
    });

    it('ends a watch at expiry, on close_session and on the idle close of the session', async () => {
      await open('watch-key-0003', 'Three');
      await repo.openOrExtendWatch({ sessionKey: 'watch-key-0003', accountId: ACCOUNT, chatId: 'u-c3' });
      await pool.query("UPDATE external_session_watches SET expires_at = clock_timestamp() - interval '1 second' WHERE chat_id = 'u-c3'");
      expect(await find('u-c3')).toBeNull();
      await repo.openOrExtendWatch({ sessionKey: 'watch-key-0003', accountId: ACCOUNT, chatId: 'u-c3' });
      expect((await find('u-c3'))?.sessionKey).toBe('watch-key-0003');
      await repo.closeSession(ACCOUNT, 'watch-key-0003');
      expect(await find('u-c3')).toBeNull();
      const closed = await pool.query('SELECT closed_at FROM external_session_watches WHERE chat_id = $1', ['u-c3']);
      expect(closed.rows[0]!.closed_at).not.toBeNull();

      await open('watch-key-0004', 'Four');
      await repo.openOrExtendWatch({ sessionKey: 'watch-key-0004', accountId: ACCOUNT, chatId: 'u-c4' });
      await pool.query("UPDATE external_sessions SET last_seen_at = clock_timestamp() - interval '8 days' WHERE session_key = 'watch-key-0004'");
      expect(await find('u-c4')).toBeNull();
      const idle = await pool.query('SELECT closed_at FROM external_session_watches WHERE chat_id = $1', ['u-c4']);
      expect(idle.rows[0]!.closed_at).not.toBeNull();
    });

    it('writes a contact reply with chat and sender, keeps the append-only rule and rejects a contact reply without them', async () => {
      await open('watch-key-0005', 'Five');
      const { reply } = await repo.insertReply({ sessionKey: 'watch-key-0005', source: 'contact', inboundMessageId: 'in-c1', text: 'hi',
        attachmentIds: [], chatId: 'u-c5', senderId: 'u-c5' });
      expect(reply).toMatchObject({ source: 'contact', chatId: 'u-c5', senderId: 'u-c5' });
      await expect(pool.query("UPDATE external_session_replies SET chat_id = 'u-x' WHERE reply_id = $1", [reply.replyId])).rejects.toThrow(/append-only/);
      await expect(repo.insertReply({ sessionKey: 'watch-key-0005', source: 'contact', inboundMessageId: 'in-c2', text: 'x', attachmentIds: [] })).rejects.toThrow();
      const taken = await repo.takeUndeliveredReplies('watch-key-0005');
      expect(taken[0]).toMatchObject({ chatId: 'u-c5', senderId: 'u-c5', deliveredAt: expect.any(String) });
    });
  });
});
