import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { AgentTaskRepository, addWake, captureTaskTriggers, captureTaskTriggersSafely, taskMessageKey, type AgentTaskActor } from './agent-task-repository.js';
import { AccountRepository } from './account-repository.js';
import { MessageRepository } from './message-repository.js';
import { createTestDatabase } from './test-database.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

const NOW = new Date('2026-10-01T00:00:00Z');
const DAY = 86_400_000;
const at = (ms: number): Date => new Date(NOW.getTime() + ms);
const admin: AgentTaskActor = { kind: 'admin' };
const agent: AgentTaskActor = { kind: 'agent' };

database('Agent task repository (real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let repo: AgentTaskRepository;

  const make = (goal = 'goal') => repo.createTask({ goal, provider: 'claude', actor: admin, now: NOW });

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    repo = new AgentTaskRepository(pool);
  });
  afterAll(async () => { await close(); });
  beforeEach(async () => { await pool.query('DELETE FROM agent_tasks'); });

  it('refuses the 21st open task and frees a place when one closes', async () => {
    const first = await make('first');
    for (let i = 1; i < 20; i++) await make(`task ${i}`);
    await expect(make('too many')).rejects.toMatchObject({ code: 'limit_reached' });
    await repo.closeTask(first.taskId, { outcome: 'done', closeNote: 'ok' }, agent, NOW);
    await expect(make('fits now')).resolves.toMatchObject({ status: 'planned' });
  });

  it('creates with the default deadline, a made event, a deadline trigger and one created wake', async () => {
    const task = await make();
    expect(task.deadlineAt).toBe(at(30 * DAY).toISOString());
    expect((await repo.listEvents(task.taskId)).map((event) => event.kind)).toEqual(['made', 'wake']);
    expect((await repo.listTriggers(task.taskId)).map((trigger) => trigger.kind)).toEqual(['deadline']);
    expect((await repo.listWakes(task.taskId)).map((wake) => [wake.reason, wake.state])).toEqual([['created', 'open']]);
  });

  it('refuses a deadline past 90 days, and one that is not after now', async () => {
    const input = { goal: 'g', provider: 'claude' as const, actor: admin, now: NOW };
    await expect(repo.createTask({ ...input, deadlineAt: at(90 * DAY + 1) })).rejects.toMatchObject({ code: 'invalid_argument' });
    await expect(repo.createTask({ ...input, deadlineAt: NOW })).rejects.toMatchObject({ code: 'invalid_argument' });
    await expect(repo.createTask({ ...input, deadlineAt: at(90 * DAY) })).resolves.toBeTruthy();
  });

  it('refuses every write on a closed task', async () => {
    const task = await make();
    await repo.closeTask(task.taskId, { outcome: 'done', closeNote: 'ok' }, agent, NOW);
    const ask = { questions: [{ prompt: 'q?', options: [] }] };
    await expect(repo.updateStage(task.taskId, { stageNote: 'x' }, agent, NOW)).rejects.toMatchObject({ code: 'item_closed' });
    await expect(repo.updateRequirement(task.taskId, { goal: 'x' }, admin, NOW)).rejects.toMatchObject({ code: 'item_closed' });
    await expect(repo.answer(task.number, 'x', admin, NOW)).rejects.toMatchObject({ code: 'item_closed' });
    await expect(repo.ask(task.taskId, ask, agent, NOW)).rejects.toMatchObject({ code: 'item_closed' });
    await expect(repo.setTrigger(task.taskId, { kind: 'timer', dueAt: at(1000) }, agent, NOW)).rejects.toMatchObject({ code: 'item_closed' });
    await expect(repo.closeTask(task.taskId, { outcome: 'done', closeNote: 'again' }, agent, NOW)).rejects.toMatchObject({ code: 'item_closed' });
  });

  it('keeps a task notebook: the same key replaces the entry, the 51st new key is refused, a missing key is not_found, a closed task is read only', async () => {
    const task = await make();
    await repo.setNote(task.taskId, '日期', '12/10，待確認', agent, NOW);
    const replaced = await repo.setNote(task.taskId, '日期', '12/10 18:30，確定', agent, at(1000));
    expect(replaced.map((note) => [note.key, note.value])).toEqual([['日期', '12/10 18:30，確定']]);
    for (let i = 1; i < 50; i++) await repo.setNote(task.taskId, `key ${i}`, 'v', agent, at(2000 + i));
    await expect(repo.setNote(task.taskId, 'one too many', 'v', agent, NOW)).rejects.toMatchObject({ code: 'limit_reached' });
    await expect(repo.setNote(task.taskId, 'key 1', 'changed', agent, NOW)).resolves.toHaveLength(50);
    await expect(repo.removeNote(task.taskId, 'missing', agent, NOW)).rejects.toMatchObject({ code: 'not_found' });
    await expect(repo.removeNote(task.taskId, 'key 1', agent, NOW)).resolves.toHaveLength(49);
    await repo.closeTask(task.taskId, { outcome: 'done', closeNote: 'ok' }, agent, NOW);
    await expect(repo.setNote(task.taskId, 'late', 'v', agent, NOW)).rejects.toMatchObject({ code: 'item_closed' });
  });

  it('folds requirement and answer events into the one open wake', async () => {
    const task = await make();
    await repo.updateRequirement(task.taskId, { goal: 'new goal' }, admin, NOW);
    await repo.ask(task.taskId, { questions: [{ prompt: 'q?', options: [] }] }, agent, NOW);
    const answered = await repo.answer(task.number, 'yes', admin, NOW);
    expect(answered.status).toBe('working');
    expect((await repo.getTask(task.taskId))!.requirementRev).toBe(2);
    const wakes = await repo.listWakes(task.taskId);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.payload).toHaveLength(3);
    expect(wakes[0]!.reason).toBe('created');
  });

  it('claims a wake, and at 200 wakes sets needs_you instead of submitting', async () => {
    const task = await make();
    const [wake] = await repo.listWakes(task.taskId);
    const claim = await repo.claimWake(wake!.wakeId, randomUUID(), NOW);
    expect(claim).toMatchObject({ claimed: true });
    expect((await repo.getTask(task.taskId))!.wakeCount).toBe(1);
    expect(await repo.finishWake(wake!.wakeId, 'done')).toBe(true);

    await pool.query('UPDATE agent_tasks SET wake_count = 200 WHERE task_id = $1', [task.taskId]);
    await repo.answer(task.number, 'again', admin, NOW);
    const second = (await repo.listWakes(task.taskId)).find((row) => row.state === 'open');
    expect(await repo.claimWake(second!.wakeId, randomUUID(), NOW)).toEqual({ claimed: false, reason: 'wake_limit' });
    expect((await repo.getTask(task.taskId))!.status).toBe('needs_you');
    const events = await repo.listEvents(task.taskId);
    expect(events.at(-1)).toMatchObject({ kind: 'asked', data: { limit: 'wakes' } });

    expect(await repo.answer(task.number, 'continue', admin, NOW)).toMatchObject({ status: 'working', wakeCount: 0 });
    const third = (await repo.listWakes(task.taskId)).find((row) => row.state === 'open');
    expect(await repo.claimWake(third!.wakeId, randomUUID(), NOW)).toMatchObject({ claimed: true });
  });

  it('fires a due timer once and moves a recurring trigger to its next time', async () => {
    const task = await make();
    const timer = await repo.setTrigger(task.taskId, { kind: 'timer', dueAt: at(60_000) }, agent, NOW);
    const recurring = await repo.setTrigger(task.taskId, { kind: 'recurring', recurrence: { kind: 'interval', everyMinutes: 60, anchorAt: NOW.toISOString() } }, agent, NOW);
    expect(recurring.nextFireAt).toBe(at(3_600_000).toISOString());
    await expect(repo.setTrigger(task.taskId, { kind: 'timer', dueAt: at(31 * DAY) }, agent, NOW)).rejects.toMatchObject({ code: 'invalid_argument' });
    expect(await repo.dueTriggers(at(30_000))).toEqual([]);

    const later = at(3_700_000);
    expect((await repo.dueTriggers(later)).map((trigger) => trigger.kind).sort()).toEqual(['recurring', 'timer']);
    await repo.fireTrigger(timer.triggerId, later);
    await repo.fireTrigger(recurring.triggerId, later);
    expect(await repo.fireTrigger(timer.triggerId, later)).toBeNull();
    const triggers = await repo.listTriggers(task.taskId);
    expect(triggers.find((trigger) => trigger.triggerId === timer.triggerId)!.enabled).toBe(false);
    expect(triggers.find((trigger) => trigger.triggerId === recurring.triggerId)).toMatchObject({ enabled: true, nextFireAt: at(7_200_000).toISOString() });
    expect(await repo.listWakes(task.taskId)).toHaveLength(1);
  });

  it('refuses a recurrence below 30 minutes and the deadline trigger through the trigger tools', async () => {
    const task = await make();
    const anchorAt = NOW.toISOString();
    await expect(repo.setTrigger(task.taskId, { kind: 'recurring', recurrence: { kind: 'interval', everyMinutes: 15, anchorAt } }, agent, NOW)).rejects.toMatchObject({ code: 'invalid_argument' });
    await expect(repo.setTrigger(task.taskId, { kind: 'recurring', recurrence: { kind: 'cron', expression: '*/10 * * * *' } }, agent, NOW)).rejects.toMatchObject({ code: 'invalid_argument' });
    await expect(repo.setTrigger(task.taskId, { kind: 'recurring', recurrence: { kind: 'cron', expression: '0 * * * *' } }, agent, NOW)).resolves.toBeTruthy();
    const deadline = (await repo.listTriggers(task.taskId)).find((trigger) => trigger.kind === 'deadline');
    await expect(repo.removeTrigger(deadline!.triggerId, agent, NOW)).rejects.toMatchObject({ code: 'invalid_argument' });
    await expect(repo.setTrigger(task.taskId, { triggerId: deadline!.triggerId, kind: 'timer', dueAt: at(1000) }, agent, NOW)).rejects.toMatchObject({ code: 'invalid_argument' });
  });

  it('dispatches open wakes oldest first and skips a task that has a submitted wake', async () => {
    const a = await make('a');
    const b = await repo.createTask({ goal: 'b', provider: 'claude', actor: admin, now: at(1000) });
    const [wakeA] = await repo.listWakes(a.taskId);
    expect((await repo.openWakesToDispatch(10)).map((wake) => wake.taskId)).toEqual([a.taskId, b.taskId]);
    expect((await repo.openWakesToDispatch(1)).map((wake) => wake.taskId)).toEqual([a.taskId]);
    expect((await repo.claimWake(wakeA!.wakeId, randomUUID(), NOW)).claimed).toBe(true);
    // A new open wake of task A waits while its first wake runs.
    await repo.answer(a.number, 'answer', admin, NOW);
    expect((await repo.openWakesToDispatch(10)).map((wake) => wake.taskId)).toEqual([b.taskId]);
    expect(await repo.submittedWakes()).toMatchObject([{ wake: { wakeId: wakeA!.wakeId, state: 'submitted' }, jobStatus: null }]);
    await repo.finishWake(wakeA!.wakeId, 'done');
    expect((await repo.openWakesToDispatch(10)).map((wake) => wake.taskId).sort()).toEqual([a.taskId, b.taskId].sort());
    await repo.closeTask(b.taskId, { outcome: 'done', closeNote: 'ok' }, agent, NOW);
    expect((await repo.openWakesToDispatch(10)).map((wake) => wake.taskId)).toEqual([a.taskId]);
  });

  it('writes skipped_overlap for a recurring trigger whose item is already in the open wake, and still moves the trigger', async () => {
    const task = await make();
    const recurring = await repo.setTrigger(task.taskId, { kind: 'recurring', recurrence: { kind: 'interval', everyMinutes: 60, anchorAt: NOW.toISOString() } }, agent, NOW);
    await repo.fireTrigger(recurring.triggerId, at(3_700_000));
    const again = await repo.fireTrigger(recurring.triggerId, at(7_300_000));
    expect(again).toMatchObject({ state: 'skipped_overlap', reason: 'recurring', triggerId: recurring.triggerId, payload: [] });
    const wakes = await repo.listWakes(task.taskId);
    expect(wakes.map((wake) => wake.state).sort()).toEqual(['open', 'skipped_overlap']);
    const open = wakes.find((wake) => wake.state === 'open')!;
    expect((open.payload as Array<{ triggerId?: string }>).filter((item) => item.triggerId === recurring.triggerId)).toHaveLength(1);
    expect((await repo.listTriggers(task.taskId)).find((trigger) => trigger.triggerId === recurring.triggerId)!.nextFireAt).toBe(at(10_800_000).toISOString());
  });

  it('lists the open tasks past the deadline whose deadline trigger fired and that have no open or submitted wake, and closes one as blocked', async () => {
    const task = await repo.createTask({ goal: 'late', provider: 'claude', actor: admin, deadlineAt: at(60_000), now: NOW });
    const waiting = await repo.createTask({ goal: 'not fired', provider: 'claude', actor: admin, deadlineAt: at(30_000), now: NOW });
    await pool.query("UPDATE agent_task_wakes SET state = 'done'");
    expect(await repo.tasksPastDeadline(at(120_000))).toEqual([]);
    const [deadline] = (await repo.dueTriggers(at(60_000))).filter((trigger) => trigger.taskId === task.taskId);
    await repo.fireTrigger(deadline!.triggerId, at(60_000));
    // The deadline wake is open: not yet.
    expect(await repo.tasksPastDeadline(at(120_000))).toEqual([]);
    await pool.query("UPDATE agent_task_wakes SET state = 'done'");
    expect((await repo.tasksPastDeadline(at(120_000))).map((row) => row.taskId)).toEqual([task.taskId]);
    expect((await repo.tasksPastDeadline(at(59_000))).map((row) => row.taskId)).toEqual([]);
    const closed = await repo.closeTask(task.taskId, { outcome: 'blocked', closeNote: 'The deadline passed and the task was not closed.' }, { kind: 'system' }, at(120_000));
    expect(closed).toMatchObject({ status: 'canceled', closeOutcome: 'blocked', reportState: 'pending' });
    expect(await repo.tasksPastDeadline(at(120_000))).toEqual([]);
    expect(waiting.status).toBe('planned');
  });

  it('keeps the state of an ask notice in the asked event: claim once, finish only from sending', async () => {
    const task = await make();
    const other = await repo.createTask({ goal: 'other', provider: 'claude', actor: admin, now: at(1000) });
    const ask = { questions: [{ prompt: 'Which day?', options: [{ label: 'Thursday' }, { label: 'Friday' }] }] };
    await repo.ask(task.taskId, ask, agent, NOW);
    await repo.ask(other.taskId, ask, agent, at(1000));
    const pending = await repo.pendingAskNotices();
    expect(pending.map((notice) => notice.taskId)).toEqual([task.taskId, other.taskId]);
    expect(pending[0]).toMatchObject({ number: task.number, goal: 'goal', data: { ask } });
    const claimed = await repo.claimAskNotice(pending[0]!.eventId);
    expect(claimed).toMatchObject({ eventId: pending[0]!.eventId, data: { notice: 'sending' } });
    expect(await repo.claimAskNotice(pending[0]!.eventId)).toBeNull();
    expect((await repo.pendingAskNotices()).map((notice) => notice.taskId)).toEqual([other.taskId]);
    expect(await repo.finishAskNotice(pending[1]!.eventId, 'sent')).toBe(false);
    expect(await repo.finishAskNotice(pending[0]!.eventId, 'unknown')).toBe(true);
    expect(await repo.finishAskNotice(pending[0]!.eventId, 'sent')).toBe(false);
    expect((await repo.listEvents(task.taskId)).find((event) => event.kind === 'asked')!.data).toMatchObject({ notice: 'unknown' });
    // An answered ask, and the ask of a closed task, are not pending.
    await repo.answer(other.number, 'Thursday', admin, at(2000));
    expect(await repo.pendingAskNotices()).toEqual([]);
    const third = await repo.createTask({ goal: 'third', provider: 'claude', actor: admin, now: at(3000) });
    await repo.ask(third.taskId, ask, agent, at(3000));
    await repo.closeTask(third.taskId, { outcome: 'done', closeNote: 'ok' }, agent, at(4000));
    expect(await repo.pendingAskNotices()).toEqual([]);
  });

  it('claims a close report once: pending becomes sent, and a failed send makes it failed', async () => {
    const task = await make();
    await repo.closeTask(task.taskId, { outcome: 'done', closeNote: 'all done' }, agent, at(1000));
    expect((await repo.claimReport(task.taskId))?.reportState).toBe('sent');
    expect(await repo.claimReport(task.taskId)).toBeNull();
    expect(await repo.pendingReports()).toEqual([]);
    expect(await repo.failReport(task.taskId)).toBe(true);
    expect((await repo.getTask(task.taskId))?.reportState).toBe('failed');
    expect(await repo.failReport(task.taskId)).toBe(false);
    expect(await repo.claimReport(task.taskId)).toBeNull();
  });

  it('closes with triggers disabled, the open wake failed and the report pending', async () => {
    const task = await make();
    await repo.setTrigger(task.taskId, { kind: 'message', filter: { mentionAgent: true } }, agent, NOW);
    const closed = await repo.closeTask(task.taskId, { outcome: 'refused', closeNote: 'no' }, agent, at(1000));
    expect(closed).toMatchObject({ status: 'canceled', closeOutcome: 'refused', reportState: 'pending', nextWakeAt: null });
    expect((await repo.listTriggers(task.taskId)).every((trigger) => !trigger.enabled)).toBe(true);
    expect((await repo.listWakes(task.taskId)).map((wake) => [wake.state, wake.error])).toEqual([['failed', 'task_closed']]);
    expect((await repo.pendingReports()).map((row) => row.taskId)).toEqual([task.taskId]);
    expect(await repo.markReport(task.taskId, 'sent')).toBe(true);
    expect(await repo.pendingReports()).toEqual([]);
  });
});

database('Agent task message watch (real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let repo: AgentTaskRepository;
  let messages: MessageRepository;
  let revision = 0;
  const cursor = (value: string) => ({ version: 1 as const, revision: value, globalRev: '0', individualRev: '0' });

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    repo = new AgentTaskRepository(pool);
    messages = new MessageRepository(pool);
    const accounts = new AccountRepository(pool);
    await accounts.ensureAccount('agent');
    await pool.query("UPDATE line_accounts SET product_role='AGENT' WHERE account_id='agent'");
    await accounts.activateControl('agent', 1);
    await accounts.bindWorker({ accountId: 'agent', workerInstanceId: 'w1', controlEpoch: 1 });
    await accounts.applyWorkerLogin({ accountId: 'agent', workerInstanceId: 'w1', controlEpoch: 1 }, 'u-agent', 'Agent');
  });
  afterAll(async () => { await close(); });
  beforeEach(async () => { await pool.query('DELETE FROM agent_tasks'); });

  /** Stores one message through the ingress path. Without `fresh` no capture runs, so the test calls the capture itself. */
  const ingest = async (id: string, options: { senderId?: string; text?: string; mentionIds?: string[]; replyTo?: string; chatId?: string; fresh?: boolean } = {}) => {
    const next = ++revision;
    const batch = { type: 'batch' as const, accountId: 'agent', workerInstanceId: 'w1', controlEpoch: 1, batchId: `p4-${next}`,
      cursorBefore: cursor(String(next - 1)), cursorAfter: cursor(String(next)),
      envelopes: [{ accountId: 'agent', eventId: id, chatType: 'group' as const, chatId: options.chatId ?? 'g1', senderId: options.senderId ?? 'u-alice', messageId: id,
        kind: 'text' as const, text: options.text ?? 'hello', mentionIds: options.mentionIds ?? [], mentionRanges: [], replyToMessageId: options.replyTo ?? null,
        ingestion: { source: 'live' as const, cursor: null }, occurredAt: new Date(Date.now() + 1000).toISOString(), raw: {}, attachments: [] }] };
    await messages.prepareBatchConversations(batch);
    await messages.ingestBatchSource(batch, new Set(), options.fresh === true);
    // The ingress path derives the reply id from the raw LINE message (relatedMessageId); the test sets the stored column directly.
    if (options.replyTo !== undefined) await pool.query('UPDATE messages SET reply_to_message_id = $2 WHERE account_id = $3 AND message_id = $1', [id, options.replyTo, 'agent']);
    return { accountId: 'agent', chatType: 'group', chatId: options.chatId ?? 'g1', messageId: id };
  };
  const capture = async (source: { accountId: string; chatType: string; chatId: string; messageId: string }) => {
    const client = await pool.connect();
    try { await client.query('BEGIN'); const woken = await captureTaskTriggers(client, source); await client.query('COMMIT'); return woken; }
    catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  };
  /** A task with message triggers whose created wake is already finished, so each capture opens a new wake. */
  const watcher = async (...filters: unknown[]) => {
    const task = await repo.createTask({ goal: 'watch', provider: 'claude', actor: admin, now: NOW });
    await pool.query("UPDATE agent_task_wakes SET state = 'done' WHERE task_id = $1", [task.taskId]);
    const triggers = [];
    for (const filter of filters) triggers.push(await repo.setTrigger(task.taskId, { kind: 'message', filter }, agent, NOW));
    return { task, triggers };
  };
  const openItems = async (taskId: string) => (await repo.listWakes(taskId)).find((wake) => wake.state === 'open')?.payload ?? [];

  it('matches the chats filter by the message chat, and not another chat', async () => {
    const hit = await watcher({ chats: [{ accountId: 'agent', chatType: 'group', chatId: 'g1' }] });
    const miss = await watcher({ chats: [{ accountId: 'agent', chatType: 'group', chatId: 'other' }] });
    expect(await capture(await ingest('c1'))).toBe(1);
    expect(await openItems(hit.task.taskId)).toHaveLength(1);
    expect(await openItems(miss.task.taskId)).toEqual([]);
  });

  it('matches the senders filter by the sender MID, and not another sender', async () => {
    const hit = await watcher({ senders: ['u-alice'] });
    const miss = await watcher({ senders: ['u-bob'] });
    await capture(await ingest('s1'));
    expect(await openItems(hit.task.taskId)).toHaveLength(1);
    expect(await openItems(miss.task.taskId)).toEqual([]);
  });

  it('matches mentionAgent when the mention list holds the AGENT MID, and not otherwise', async () => {
    const { task } = await watcher({ mentionAgent: true });
    expect(await capture(await ingest('m1', { mentionIds: ['u-someone'] }))).toBe(0);
    expect(await capture(await ingest('m2', { mentionIds: ['u-agent'] }))).toBe(1);
    expect(await openItems(task.taskId)).toMatchObject([{ reason: 'message', messageId: 'm2', senderId: 'u-alice', chatId: 'g1' }]);
  });

  it('matches replyToAgent when the replied message is an AGENT message of the same chat, and not otherwise', async () => {
    const { task } = await watcher({ replyToAgent: true });
    await ingest('agent-msg', { senderId: 'u-agent' });
    await ingest('other-msg', { senderId: 'u-bob' });
    expect(await capture(await ingest('r1', { replyTo: 'other-msg' }))).toBe(0);
    expect(await capture(await ingest('r2', { replyTo: 'agent-msg', chatId: 'g2' }))).toBe(0);
    expect(await capture(await ingest('r3', { replyTo: 'agent-msg' }))).toBe(1);
    expect(await openItems(task.taskId)).toMatchObject([{ messageId: 'r3' }]);
  });

  it('tells before storage whether a message matches an open task trigger, with the same match as the capture', async () => {
    const { task } = await watcher({ mentionAgent: true, keywords: ['flight'] });
    const probe = { accountId: 'agent', chatType: 'group', chatId: 'g1', senderId: 'u-alice', mentionIds: ['u-agent'], replyToMessageId: null, text: 'FLIGHT?' };
    expect(await repo.matchesOpenTaskTrigger(probe)).toBe(true);
    expect(await repo.matchesOpenTaskTrigger({ ...probe, mentionIds: [] })).toBe(false);
    expect(await repo.matchesOpenTaskTrigger({ ...probe, senderId: 'u-agent' })).toBe(false);
    await ingest('agent-q', { senderId: 'u-agent' });
    await watcher({ replyToAgent: true });
    expect(await repo.matchesOpenTaskTrigger({ ...probe, mentionIds: [], text: 'x', replyToMessageId: 'agent-q' })).toBe(true);
    await repo.closeTask(task.taskId, { outcome: 'done', closeNote: 'ok' }, agent, NOW);
    expect(await repo.matchesOpenTaskTrigger(probe)).toBe(false);
  });

  it('matches keywords without case, and not a text with no keyword', async () => {
    const { task } = await watcher({ keywords: ['Flight', 'price'] });
    expect(await capture(await ingest('k1', { text: 'nothing here' }))).toBe(0);
    expect(await capture(await ingest('k2', { text: 'The FLIGHT is cheaper' }))).toBe(1);
    expect(JSON.stringify(await openItems(task.taskId))).not.toContain('cheaper');
  });

  it('wakes nothing for the AGENT own message, an unsent message, a deleted source and a non-AGENT account', async () => {
    const { task } = await watcher({ keywords: ['hello'] });
    expect(await capture(await ingest('own', { senderId: 'u-agent' }))).toBe(0);
    const unsent = await ingest('unsent');
    await pool.query(`UPDATE messages SET content = '{"type":"unsent"}'::jsonb WHERE message_id = 'unsent'`);
    expect(await capture(unsent)).toBe(0);
    const deleted = await ingest('deleted');
    await pool.query(`UPDATE messages SET raw = '{"sourceDeleted":true}'::jsonb WHERE message_id = 'deleted'`);
    expect(await capture(deleted)).toBe(0);
    expect(await capture({ accountId: 'agent', chatType: 'group', chatId: 'g1', messageId: 'no-such-message' })).toBe(0);
    const plain = await ingest('plain');
    await pool.query("UPDATE line_accounts SET product_role = NULL WHERE account_id = 'agent'");
    try { expect(await capture(plain)).toBe(0); }
    finally { await pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = 'agent'"); }
    expect(await openItems(task.taskId)).toEqual([]);
    expect(await capture(plain)).toBe(1);
  });

  it('gives one payload item for a task whose two triggers match, and wakes nothing for a closed task', async () => {
    const { task } = await watcher({ keywords: ['hello'] }, { senders: ['u-alice'] });
    expect(await capture(await ingest('two'))).toBe(1);
    const items = await openItems(task.taskId) as Array<{ triggerId: string }>;
    expect(items).toHaveLength(1);
    const first = (await repo.listTriggers(task.taskId)).filter((trigger) => trigger.kind === 'message')[0]!;
    expect(items[0]!.triggerId).toBe(first.triggerId);
    await repo.closeTask(task.taskId, { outcome: 'done', closeNote: 'ok' }, agent, NOW);
    expect(await capture(await ingest('after-close'))).toBe(0);
  });

  it('keeps at most 50 items in a wake payload and drops the oldest when the 51st comes', async () => {
    const task = await repo.createTask({ goal: 'cap', provider: 'claude', actor: admin, now: NOW });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (let n = 1; n <= 51; n++) await addWake(client, task.taskId, { reason: 'message', payloadItem: { n } }, NOW);
      await client.query('COMMIT');
    } finally { client.release(); }
    const payload = await openItems(task.taskId) as Array<{ n?: number; reason?: string }>;
    expect(payload).toHaveLength(50);
    // The created item (index 0) and the item n=1 are gone; the oldest left is n=2.
    expect(payload[0]).toEqual({ n: 2 });
    expect(payload[49]).toEqual({ n: 51 });
  });

  it('wakes a task from the live ingress path (message-repository call site)', async () => {
    const { task } = await watcher({ keywords: ['ingress'] });
    await ingest('live-1', { text: 'ingress check', fresh: true });
    expect(await openItems(task.taskId)).toMatchObject([{ reason: 'message', messageId: 'live-1' }]);
    await ingest('live-2', { text: 'ingress check', fresh: false });
    expect(await openItems(task.taskId)).toHaveLength(1);
  });

  it('loads the messages of a wake with the resolved sender name and the gone flag', async () => {
    const kept = await ingest('load-1', { senderId: 'u-alice', text: 'Thursday works' });
    const unsent = await ingest('load-2', { senderId: 'u-alice', text: 'oops' });
    await pool.query(`UPDATE messages SET content = '{"type":"unsent"}'::jsonb WHERE message_id = 'load-2'`);
    const loaded = await repo.loadWakeMessages([kept, unsent, { ...kept, messageId: 'no-such' }]);
    expect(loaded.size).toBe(2);
    const first = loaded.get(taskMessageKey(kept))!;
    expect(first).toMatchObject({ text: 'Thursday works', senderId: 'u-alice', gone: false });
    expect(first.senderName.length).toBeGreaterThan(0);
    expect(loaded.get(taskMessageKey(unsent))).toMatchObject({ gone: true });
  });

  it('keeps the ingress transaction alive when the capture fails inside its SAVEPOINT', async () => {
    await watcher({ keywords: ['x'] });
    const client = await pool.connect();
    try {
      await client.query('CREATE TEMP TABLE capture_probe (x int)');
      await client.query('BEGIN');
      await client.query('INSERT INTO capture_probe VALUES (1)');
      // A real database error inside the capture aborts the transaction until the savepoint rolls back.
      const failing = new Proxy(client, { get: (target, property) => property === 'query'
        ? async (sql: unknown, ...rest: unknown[]) => {
          if (typeof sql === 'string' && sql.includes('FROM agent_task_triggers t')) await target.query('SELECT 1/0');
          return (target.query as (...args: unknown[]) => Promise<unknown>)(sql, ...rest);
        } : Reflect.get(target, property) }) as typeof client;
      expect(await captureTaskTriggersSafely(failing, { accountId: 'agent', chatType: 'group', chatId: 'g1', messageId: 'whatever' })).toBe(0);
      await client.query('INSERT INTO capture_probe VALUES (2)');
      await client.query('COMMIT');
      expect((await client.query('SELECT count(*)::int AS n FROM capture_probe')).rows[0].n).toBe(2);
    } finally { client.release(); }
  });
});
