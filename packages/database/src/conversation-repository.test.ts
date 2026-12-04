import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { AccountRepository } from './account-repository.js';
import { ConversationRepository } from './conversation-repository.js';
import { createTestDatabase } from './test-database.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

database('conversation session, buffer and turn (migration 149, real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let repo: ConversationRepository;
  let sequence = 0;

  /** Stores a message row and returns a fresh chat with it received. */
  async function receive(chatId: string, messageId: string, at: number, onInserted?: () => Promise<void>, joinQueuedTurn?: boolean): Promise<Awaited<ReturnType<ConversationRepository['receiveMessage']>>> {
    await pool.query("INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ('acct-C', 'direct', $1) ON CONFLICT DO NOTHING", [chatId]);
    await pool.query(
      `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, ingestion_source, occurred_at, raw)
       VALUES ('acct-C', $1, $1, $2, 'direct', 'sender', 'text', 'live', $3, '{}') ON CONFLICT DO NOTHING`, [messageId, chatId, new Date(at)]);
    return repo.receiveMessage({ accountId: 'acct-C', chatId, messageId, kind: 'text', occurredAt: new Date(at),
      ...(joinQueuedTurn === undefined ? {} : { joinQueuedTurn }) }, onInserted);
  }
  const freshChat = (): string => `chat-${(sequence += 1)}`;

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    repo = new ConversationRepository(pool);
    await new AccountRepository(pool).ensureAccount('acct-C');
  });
  afterAll(async () => { await close?.(); });

  it('reports the previous state of the Session with a received message', async () => {
    const chat = freshChat();
    const first = await receive(chat, `${chat}-m1`, 1000);
    expect(first.previousState).toBe('idle');
    await repo.withSessionLock(first.session.sessionId, (client) => repo.setState(client, first.session.sessionId, 'suspended', null));
    const second = await receive(chat, `${chat}-m2`, 2000);
    expect(second.previousState).toBe('suspended');
    expect(second.session.state).toBe('collecting');
  });

  it('gives one log line for each written event after the commit, none for a duplicate or a rolled-back event', async () => {
    const lines: string[] = [];
    const logged = new ConversationRepository(pool, { log: (line) => lines.push(line) });
    const chat = freshChat();
    const { session } = await receive(chat, `${chat}-m1`, 1000);
    const key = `LOG:${chat}`;
    await logged.withSessionLock(session.sessionId, async (client) => {
      await logged.appendEvent(client, { sessionId: session.sessionId, type: 'SESSION_PAUSED', idempotencyKey: key });
      // The line waits for the commit.
      expect(lines).toEqual([]);
    });
    expect(lines).toEqual([`event=SESSION_PAUSED session=${session.sessionId.slice(0, 8)}`]);
    // The same key writes nothing and logs nothing.
    await logged.withSessionLock(session.sessionId, (client) => logged.appendEvent(client, { sessionId: session.sessionId, type: 'SESSION_PAUSED', idempotencyKey: key }));
    expect(lines).toHaveLength(1);
    // A rollback drops the line.
    await expect(logged.withSessionLock(session.sessionId, async (client) => {
      await logged.appendEvent(client, { sessionId: session.sessionId, type: 'SESSION_RESUMED', idempotencyKey: `${key}:rolled` });
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(lines).toHaveLength(1);
    // Outside a transaction the line goes out at once.
    await logged.appendEvent(pool, { sessionId: session.sessionId, type: 'MEMORY_SAVED', idempotencyKey: `${key}:pool` });
    expect(lines[1]).toBe(`event=MEMORY_SAVED session=${session.sessionId.slice(0, 8)}`);
  });

  it('does not increase the version when a message arrives twice', async () => {
    const chat = freshChat();
    const first = await receive(chat, `${chat}-m1`, 1000);
    const again = await receive(chat, `${chat}-m1`, 1000);
    expect(first.inserted).toBe(true);
    expect(first.version).toBe(1);
    expect(again.inserted).toBe(false);
    expect(again.version).toBe(1);
    expect(again.session.contextVersion).toBe(1);
    expect(again.session.state).toBe('collecting');
  });

  it('returns null from createTurn on a version mismatch', async () => {
    const chat = freshChat();
    const { session } = await receive(chat, `${chat}-m1`, 1000);
    await receive(chat, `${chat}-m2`, 2000);
    const stale = await repo.withSessionLock(session.sessionId, (client) => repo.createTurn(client, { sessionId: session.sessionId, expectedVersion: 1, stalled: false }));
    expect(stale).toBeNull();
    expect(await repo.listPending(session.sessionId)).toHaveLength(2);
  });

  it('keeps a message pending in a queued Session when joinQueuedTurn is false', async () => {
    const chat = freshChat();
    const { session } = await receive(chat, `${chat}-m1`, 1000);
    const turn = (await repo.withSessionLock(session.sessionId, (client) => repo.createTurn(client, { sessionId: session.sessionId, expectedVersion: 1, stalled: false })))!;
    const apart = await receive(chat, `${chat}-m2`, 2000, undefined, false);
    expect(apart.inserted).toBe(true);
    expect(apart.attachedTurnId).toBeNull();
    expect(apart.session.state).toBe('queued');
    expect((await repo.listPending(session.sessionId)).map((m) => m.messageId)).toEqual([`${chat}-m2`]);
    expect((await repo.listTurnMessages(turn.turnId)).map((m) => m.messageId)).toEqual([`${chat}-m1`]);
  });

  it('extends a queued turn and does nothing after the claim', async () => {
    const chat = freshChat();
    const { session } = await receive(chat, `${chat}-m1`, 1000);
    const turn = (await repo.withSessionLock(session.sessionId, (client) => repo.createTurn(client, { sessionId: session.sessionId, expectedVersion: 1, stalled: false })))!;
    expect(turn.messageIds).toEqual([`${chat}-m1`]);
    const other = '00000000-0000-4000-8000-000000000000';
    // Nothing is pending in the queued state: the active turn gets an empty move, a turn that is not active is refused.
    expect(await repo.withSessionLock(session.sessionId, (client) => repo.extendTurn(client, { sessionId: session.sessionId, turnId: turn.turnId }))).toEqual([]);
    expect(await repo.withSessionLock(session.sessionId, (client) => repo.extendTurn(client, { sessionId: session.sessionId, turnId: other }))).toBeNull();
    expect(await repo.withSessionLock(session.sessionId, (client) => repo.claimTurn(client, { sessionId: session.sessionId, turnId: other }))).toBeNull();
    expect(await repo.withSessionLock(session.sessionId, (client) => repo.claimTurn(client, { sessionId: session.sessionId, turnId: turn.turnId }))).not.toBeNull();
    await receive(chat, `${chat}-m3`, 3000);
    expect(await repo.withSessionLock(session.sessionId, (client) => repo.extendTurn(client, { sessionId: session.sessionId, turnId: turn.turnId }))).toBeNull();
    expect((await repo.listPending(session.sessionId)).map((m) => m.messageId)).toEqual([`${chat}-m3`]);
  });

  it('keeps the active turn for interrupting and refuses setState closed', async () => {
    const chat = freshChat();
    const { session } = await receive(chat, `${chat}-m1`, 1000);
    const turn = (await repo.withSessionLock(session.sessionId, (client) => repo.createTurn(client, { sessionId: session.sessionId, expectedVersion: 1, stalled: false })))!;
    await repo.setState(pool, session.sessionId, 'interrupting');
    const kept = await repo.getOrCreateActiveSession({ accountId: 'acct-C', chatId: chat });
    expect([kept.state, kept.activeTurnId]).toEqual(['interrupting', turn.turnId]);
    await expect(repo.setState(pool, session.sessionId, 'closed')).rejects.toThrow(/closeSession/);
  });

  it('refuses createTurn when the session is not collecting', async () => {
    const chat = freshChat();
    const { session } = await receive(chat, `${chat}-m1`, 1000);
    await repo.withSessionLock(session.sessionId, (client) => repo.createTurn(client, { sessionId: session.sessionId, expectedVersion: 1, stalled: false }));
    await pool.query("UPDATE conversation_messages SET state = 'pending', turn_id = NULL WHERE session_id = $1", [session.sessionId]);
    expect(await repo.withSessionLock(session.sessionId, (client) => repo.createTurn(client, { sessionId: session.sessionId, expectedVersion: 1, stalled: false }))).toBeNull();
  });

  it('attaches a message that arrives in the queued state to the active turn, and keeps it pending while processing', async () => {
    const chat = freshChat();
    const { session } = await receive(chat, `${chat}-m1`, 1000);
    const turn = (await repo.withSessionLock(session.sessionId, (client) => repo.createTurn(client, { sessionId: session.sessionId, expectedVersion: 1, stalled: false })))!;
    let called = 0;
    const joined = await receive(chat, `${chat}-m2`, 2000, async () => { called += 1; });
    expect(joined.attachedTurnId).toBe(turn.turnId);
    expect(called).toBe(1);
    expect((await repo.listTurnMessages(turn.turnId)).map((m) => m.messageId)).toEqual([`${chat}-m1`, `${chat}-m2`]);
    await repo.withSessionLock(session.sessionId, (client) => repo.claimTurn(client, { sessionId: session.sessionId, turnId: turn.turnId }));
    const later = await receive(chat, `${chat}-m3`, 3000);
    expect(later.attachedTurnId).toBeNull();
    expect((await repo.listPending(session.sessionId)).map((m) => m.messageId)).toEqual([`${chat}-m3`]);
  });

  it('returns the messages of a claimed turn in order', async () => {
    const chat = freshChat();
    const { session } = await receive(chat, `${chat}-b`, 2000);
    await receive(chat, `${chat}-a`, 1000);
    await receive(chat, `${chat}-c`, 2000);
    const turn = (await repo.withSessionLock(session.sessionId, (client) => repo.createTurn(client, { sessionId: session.sessionId, expectedVersion: 3, stalled: true })))!;
    const claimed = await repo.withSessionLock(session.sessionId, (client) => repo.claimTurn(client, { sessionId: session.sessionId, turnId: turn.turnId }));
    expect(claimed!.map((m) => m.messageId)).toEqual([`${chat}-a`, `${chat}-b`, `${chat}-c`]);
    expect(turn.messageIds).toEqual([`${chat}-a`, `${chat}-b`, `${chat}-c`]);
    const again = await repo.withSessionLock(session.sessionId, (client) => repo.claimTurn(client, { sessionId: session.sessionId, turnId: turn.turnId }));
    expect(again).toBeNull();
  });

  it('rejects a row where in_turn and turn_id do not match', async () => {
    const chat = freshChat();
    const { session } = await receive(chat, `${chat}-m1`, 1000);
    await expect(pool.query("UPDATE conversation_messages SET state = 'in_turn' WHERE session_id = $1", [session.sessionId])).rejects.toThrow(/conversation_messages_turn_check/);
  });
});
