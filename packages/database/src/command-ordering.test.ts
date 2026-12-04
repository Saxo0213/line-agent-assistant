import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { InboundEnvelope, LineWorkerEvent } from '@line-agent/contracts';
import { AccountRepository } from './account-repository.js';
import { insertCommandRecord } from './command-scopes.js';
import { MessageRepository } from './message-repository.js';
import { createTestDatabase } from './test-database.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

database('the heal of unrouted messages and the applied commands of the chat (PostgreSQL)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let messages: MessageRepository;
  let accountId: string;
  let workerInstanceId: string;
  let controlEpoch: number;

  const envelope = (messageId: string, chatId = 'c-ordering'): InboundEnvelope => ({
    eventId: `event-${messageId}`, accountId, chatType: 'direct', chatId,
    senderId: 'u-sender', messageId, kind: 'text', text: messageId, mentionIds: [], mentionRanges: [],
    replyToMessageId: null, ingestion: { source: 'live', cursor: null },
    occurredAt: '2026-10-31T00:00:00.000Z', attachments: [], raw: {},
  });
  const batch = (batchId: string, before: string, after: string, envelopes: InboundEnvelope[]) => ({
    type: 'batch' as const, accountId, workerInstanceId, controlEpoch, batchId,
    cursorBefore: { version: 1 as const, revision: before, globalRev: '0', individualRev: '0' },
    cursorAfter: { version: 1 as const, revision: after, globalRev: '0', individualRev: '0' }, envelopes,
  }) satisfies Extract<LineWorkerEvent, { type: 'batch' }>;

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    messages = new MessageRepository(pool);
    accountId = `ordering-${randomUUID()}`;
    workerInstanceId = `ordering-worker-${randomUUID()}`;
    const accounts = new AccountRepository(pool);
    await accounts.ensureAccount(accountId);
    await pool.query("UPDATE line_accounts SET product_role='AGENT' WHERE account_id=$1", [accountId]);
    const control = await accounts.getControlState();
    const activated = await accounts.activateControl(accountId, control.controlEpoch);
    controlEpoch = activated.controlEpoch;
    const binding = { accountId, workerInstanceId, controlEpoch };
    await accounts.bindWorker(binding);
    expect(await accounts.applyWorkerLogin(binding, `u${'a'.repeat(32)}`, 'Agent')).toBe(true);
  });
  afterAll(async () => { await close?.(); });

  it('flags an unrouted message that arrived before an applied command of its chat, and an ignore route keeps it out of the heal (round 6, item 4)', async () => {
    // The observation id is the message id here, so the arrival order is a-old < b-stop < c-new. Another chat is not affected.
    await messages.ingestBatchSource(batch('ordering-1', '0', '1', [envelope('a-old'), envelope('b-stop'), envelope('c-new'), envelope('d-other-chat', 'c-other')]));
    const scoped = { accountId, workerInstanceId, controlEpoch };
    // No command was applied yet: nothing is flagged.
    expect((await messages.listUnroutedLiveSourceMessages(scoped)).map((item) => item.olderThanAppliedCommand)).toEqual([false, false, false, false]);
    // `/stop` (message b-stop) is applied: its record exists.
    await pool.query("INSERT INTO message_routes (account_id, message_id, action, creation_epoch) VALUES ($1, 'b-stop', 'stop', $2)", [accountId, controlEpoch]);
    await insertCommandRecord(pool, { accountId, chatType: 'direct', chatId: 'c-ordering', messageId: 'b-stop', command: 'stop', jobIds: [] });
    const listed = await messages.listUnroutedLiveSourceMessages(scoped);
    // b-stop has a route now: it is not unrouted. The older message is flagged; the newer one and the other chat are not.
    expect(listed.map((item) => [item.observationId, item.olderThanAppliedCommand])).toEqual([['a-old', true], ['c-new', false], ['d-other-chat', false]]);
    await messages.recordIgnoreRoute(accountId, 'a-old');
    expect((await pool.query("SELECT action FROM message_routes WHERE account_id = $1 AND message_id = 'a-old'", [accountId])).rows).toEqual([{ action: 'ignore' }]);
    expect((await messages.listUnroutedLiveSourceMessages(scoped)).map((item) => item.observationId)).toEqual(['c-new', 'd-other-chat']);
  });
});
