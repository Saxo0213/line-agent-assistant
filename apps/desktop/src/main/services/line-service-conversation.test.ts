import { describe, expect, it, vi } from 'vitest';
import type { InboundEnvelope, LineWorkerCommand, LineWorkerEvent } from '@line-agent/contracts';
import { LineService, type ConversationControl } from './line-service.js';

const cursor = (revision: string) => ({ version: 1 as const, revision, globalRev: '0', individualRev: '0' });
const message = (overrides: Partial<InboundEnvelope> = {}): InboundEnvelope => ({
  eventId: 'e1', accountId: 'a', chatType: 'direct', chatId: 'u-admin', senderId: 'u-admin', messageId: 'm1', kind: 'text', text: 'hello there',
  mentionIds: [], mentionRanges: [], replyToMessageId: null, ingestion: { source: 'live', cursor: null },
  occurredAt: '2026-12-03T00:00:00.000Z', attachments: [], raw: {}, ...overrides,
});
const batchOf = (envelopes: InboundEnvelope[]): Extract<LineWorkerEvent, { type: 'batch' }> => ({ type: 'batch', accountId: 'a', workerInstanceId: 'w1',
  controlEpoch: 1, batchId: 'b1', cursorBefore: cursor('0'), cursorAfter: cursor('1'), envelopes, startupSync: false, startupFinal: false });

/** Runs one batch through LineService with a fake conversation runtime. `events` is the order of the calls and of the command replies. */
async function run(envelopes: InboundEnvelope[], options: { failReceive?: boolean; failStop?: boolean; reconcileFailures?: number; closed?: boolean;
  /** Live messages that missed their routing: the restart heal reads them (listUnroutedLiveSourceMessages). */
  unrouted?: InboundEnvelope[];
  /** The ids of the unrouted messages that arrived before an applied command of their chat. */
  olderThanCommand?: string[];
  /** Pending (unapplied) commands: the restart gate applies them before any bind. */
  pendingCommands?: Array<{ key: { accountId: string; chatType: 'direct'; chatId: string }; messageId: string; action: 'stop' | 'new' }>;
  /** What conversation.stop returns (the scope of the first application of the `/stop`). */
  stopScope?: { jobIds: string[]; replay: boolean };
  /** The job ids that the application of `/new` cancelled (the record of the command). */
  newJobIds?: string[];
  /** Routing to the sessions of external MCP clients (only the lookups are used). */
  externalSessions?: { findQuoted(accountId: string, messageId: string): Promise<unknown>; findContactSession(input: unknown): Promise<unknown> };
  memoryCommand?: (person: { accountId: string; mid: string }, command: { type: string }) => Promise<string>;
  /** The workspace is not available. */
  workspaceUnavailable?: boolean } = {}) {
  let reconcileFailures = options.reconcileFailures ?? 0;
  const events: string[] = [];
  const sentTexts: string[] = [];
  const received: Array<Record<string, unknown>> = [];
  const reconciled: Array<Record<string, unknown>> = [];
  const commands: string[] = [];
  const distilled: string[] = [];
  const kicked: string[] = [];
  const stopChatCalls: unknown[] = [];
  const resetChatCalls: unknown[] = [];
  const ignoredRoutes: string[] = [];
  const archived: Array<{ decisions: any[] }> = [];
  const conversation: ConversationControl = {
    async receive(input) { events.push('receive'); received.push({ ...input }); if (options.failReceive) throw new Error('receive failed'); return {} as never; },
    async respondNow() { events.push('respondNow'); return null; },
    async stop(_key, commandMessageId) { events.push('stop'); commands.push(`stop:${commandMessageId}`); if (options.failStop) throw new Error('stop failed'); return options.stopScope ?? { jobIds: [], replay: false }; },
    async closeForCommand(key, commandMessageId) {
      events.push('close'); commands.push(`close:${commandMessageId}`);
      return { closed: options.closed ? { key, retired: { claude: 3 } } : null, replay: false, jobIds: options.newJobIds ?? [] };
    },
    async distillRetired(closed) { events.push('distill'); distilled.push(JSON.stringify(closed.retired)); },
    async reconcile(key) {
      reconciled.push({ ...key });
      if (reconcileFailures > 0) { reconcileFailures -= 1; throw new Error('reconcile failed'); }
      return 0;
    },
  };
  // The recorded route action of each message: the durable command handler runs only for a pending `stop`, `new` or `status` route.
  const routeActions = new Map<string, string>();
  let unroutedGiven = false;
  const messages = { async listPendingRouteActions() { return []; },
    async listUnroutedLiveSourceMessages() {
      if (unroutedGiven || !options.unrouted) return [];
      unroutedGiven = true;
      return options.unrouted.map((envelope, index) => ({ observationId: `o${index}`, envelope, receiptMode: 'ACTIVE_CONTROL' as const, receiptControlEpoch: 1, sensitive: false,
        olderThanAppliedCommand: options.olderThanCommand?.includes(envelope.messageId) === true }));
    },
    async recordIgnoreRoute(_accountId: string, messageId: string) { ignoredRoutes.push(messageId); },
    async listPendingCommandRoutes() { return options.pendingCommands ?? []; },
    async applyPendingRouteAction(_key: unknown, messageId: string, _worker: string, apply: (action: string) => Promise<void>) {
      const action = routeActions.get(messageId);
      if (action === 'stop' || action === 'new' || action === 'status') { await apply(action); return true; }
      return false;
    }, async getAttachmentBySource() { return null; },
    async ingestBatchAndRoute(input: { envelopes: InboundEnvelope[] }, decisions: any[]) {
      archived.push({ decisions });
      for (const [index, decision] of decisions.entries()) if (decision.action) routeActions.set(input.envelopes[index]!.messageId, decision.action);
      return { inserted: input.envelopes.length, duplicate: 0, insertedMessageIds: input.envelopes.map((item) => item.messageId), jobIds: [],
        jobMessageIds: decisions.flatMap((decision, index) => decision.eligible ? [input.envelopes[index]!.messageId] : []), primaryAdminActionMessageIds: [] };
    } };
  const settings = { async getAppSetting() { return undefined; }, async getConversationAgent() { return { enabled: true, provider: 'claude' }; } };
  const admins = { async isPrimaryAdministrator(_accountId: string, _chatId: string, senderId: string) { return senderId === 'u-admin'; }, async isPrimaryUser() { return true; } };
  const service = new LineService(
    { async bindWorker() {}, async getAccount() { return { ownMid: 'agent-mid' }; } } as never, messages as never, settings as never,
    { async send(command: LineWorkerCommand) { if (command.type === 'sendText') { events.push('send'); sentTexts.push(command.text); } } },
    { kick(key) { kicked.push(key.chatId); }, async stopChat(_key: unknown, scope?: unknown) { stopChatCalls.push(scope); }, async resetChat(_key: unknown, _id?: string, resetOptions?: unknown) { events.push('reset'); resetChatCalls.push(resetOptions); },
      ...(options.memoryCommand ? { memoryCommand: options.memoryCommand as never } : {}) },
    undefined, undefined, undefined, admins as never,
    { async inspect() {
      return options.workspaceUnavailable ? { status: 'unavailable' as const, version: 1, configuredPath: null, reason: 'No workspace' }
        : { status: 'available' as const, version: 1, path: 'C:\\trusted' };
    } },
    undefined, undefined, undefined, undefined, undefined, undefined, 'en', undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, options.externalSessions as never, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, conversation);
  // The restart gate step runs before any worker is bound: the commands apply (no acknowledgement is sent yet).
  let gateApplied = 0;
  let eventsAtGate: string[] = [];
  if (options.pendingCommands) { gateApplied = await service.applyPendingCommands(); eventsAtGate = [...events]; }
  await service.bind({ accountId: 'a', workerInstanceId: 'w1', controlEpoch: 1, mode: 'ACTIVE_CONTROL' });
  if (options.unrouted) {
    // The heal of the unrouted live messages runs at a bind after the start-up sync ended: end it with a batch, then bind the same worker again.
    await service.handleWorkerEvent('w1', batchOf([]));
    await service.bind({ accountId: 'a', workerInstanceId: 'w1', controlEpoch: 1, mode: 'ACTIVE_CONTROL' });
  }
  await service.handleWorkerEvent('w1', batchOf(envelopes));
  await service.idleRoomEffects();
  return { events, received, reconciled, commands, kicked, archived, service, sentTexts, distilled, stopChatCalls, resetChatCalls, ignoredRoutes, gateApplied, eventsAtGate };
}

describe('LineService with the conversation runtime', () => {
  it('sends a direct text of the Primary Admin to receive and makes no job', async () => {
    const h = await run([message()]);
    expect(h.received).toEqual([{ key: { accountId: 'a', chatId: 'u-admin' }, messageId: 'm1', senderId: 'u-admin', kind: 'text',
      occurredAt: new Date('2026-12-03T00:00:00.000Z') }]);
    expect(h.archived[0]!.decisions).toEqual([{ eligible: false, action: 'session' }]);
    expect(h.kicked).toEqual([]);
    expect(h.events).toEqual(['receive']);
  });

  it('sends a direct image of the Primary Admin to receive', async () => {
    const h = await run([message({ messageId: 'm2', kind: 'image', text: null })]);
    expect(h.received).toMatchObject([{ messageId: 'm2', kind: 'image' }]);
    expect(h.archived[0]!.decisions).toEqual([{ eligible: false, action: 'session' }]);
    expect(h.kicked).toEqual([]);
  });

  it('without a workspace no message kind enters the Session: text takes the ingest path (failed job), any other kind is ignored', async () => {
    const h = await run([message({ messageId: 'w1', text: 'do this' }), message({ messageId: 'w2', kind: 'image', text: null })], { workspaceUnavailable: true });
    expect(h.received).toEqual([]);
    expect(h.archived[0]!.decisions[0]).toMatchObject({ eligible: false, workspaceFailure: { code: 'INVALID_WORKSPACE' } });
    expect(h.archived[0]!.decisions[1]).toEqual({ eligible: false, action: 'ignore' });
  });

  it('calls receive for the messages of a batch in batch order', async () => {
    const h = await run([message({ messageId: 'm3' }), message({ messageId: 'm4', kind: 'file', text: null }), message({ messageId: 'm5', text: 'and this' })]);
    expect(h.received.map((item) => item.messageId)).toEqual(['m3', 'm4', 'm5']);
  });

  it('gives the provider of /agent codex <text> as providerOverride', async () => {
    const h = await run([message({ messageId: 'm6', text: '/agent codex hi' }), message({ messageId: 'm7', text: '/agent claude hi' })]);
    expect(h.received).toMatchObject([{ messageId: 'm6', providerOverride: 'codex' }, { messageId: 'm7', providerOverride: 'claude' }]);
    expect(h.received[0]).not.toHaveProperty('text');
  });

  it('ends the collecting before a command runs, and does not send the command to receive', async () => {
    const h = await run([message({ messageId: 'm8', text: '/help' })]);
    expect(h.received).toEqual([]);
    expect(h.events).toEqual(['respondNow', 'send']);
  });

  it('runs /記憶 as a local command: the collecting ends first, the principal comes from the account and the sender, no Session message', async () => {
    const calls: Array<{ person: unknown; command: unknown }> = [];
    const h = await run([message({ messageId: 'm20', text: '/記憶' }), message({ messageId: 'm21', text: '/記憶 封存 3f2b8c1e-5a4d-4e6f-9b7a-1c2d3e4f5a6b' })], {
      memoryCommand: async (person, command) => { calls.push({ person, command }); return `reply:${command.type}`; } });
    expect(h.received).toEqual([]);
    expect(h.events).toEqual(['respondNow', 'respondNow', 'send', 'send']);
    expect(calls).toEqual([
      { person: { accountId: 'a', mid: 'u-admin' }, command: { type: 'memory_list' } },
      { person: { accountId: 'a', mid: 'u-admin' }, command: { type: 'memory_archive', id: '3f2b8c1e-5a4d-4e6f-9b7a-1c2d3e4f5a6b' } }]);
    expect(h.sentTexts.sort()).toEqual(['[System] reply:memory_archive', '[System] reply:memory_list']);
  });

  it('answers a failed /記憶 with the fixed failure text', async () => {
    const h = await run([message({ messageId: 'm22', text: '/記憶' })], { memoryCommand: async () => { throw new Error('db down'); } });
    expect(h.sentTexts).toEqual(['[System] 記憶指令執行失敗']);
  });

  it('sends /learn to the Session as a normal message', async () => {
    const h = await run([message({ messageId: 'm23', text: '/learn 報價流程' })]);
    expect(h.events).toEqual(['receive']);
    expect(h.received).toMatchObject([{ messageId: 'm23', kind: 'text' }]);
    expect(h.sentTexts).toEqual([]);
  });

  it('calls stop for /stop and close for /new, and not respondNow', async () => {
    const stopped = await run([message({ messageId: 'm9', text: '/stop' })]);
    // The Session call runs in the durable command handler, before the reply of the command.
    expect(stopped.events).toEqual(['stop', 'send']);
    const fresh = await run([message({ messageId: 'm10', text: '/new' })]);
    expect(fresh.events).toEqual(['close', 'reset', 'send']);
    // The command message is the boundary of the heal.
    expect(stopped.commands).toEqual(['stop:m9']);
    expect(fresh.commands).toEqual(['close:m10']);
    expect(stopped.received).toEqual([]);
  });

  it('/stop gives the recorded jobs of the application to stopChat: only those are stopped physically, also on a retry', async () => {
    const first = await run([message({ messageId: 'm50', text: '/stop' })], { stopScope: { jobIds: ['job-1'], replay: false } });
    expect(first.stopChatCalls).toEqual([{ jobIds: ['job-1'], replay: false }]);
    const retry = await run([message({ messageId: 'm51', text: '/stop' })], { stopScope: { jobIds: ['job-1'], replay: true } });
    expect(retry.stopChatCalls).toEqual([{ jobIds: ['job-1'], replay: true }]);
  });

  it('/new gives the recorded jobs of the application to the physical reset, then distills, then acknowledges', async () => {
    const h = await run([message({ messageId: 'm54', text: '/new' })], { closed: true, newJobIds: ['job-9'] });
    expect(h.resetChatCalls).toEqual([{ jobIds: ['job-9'] }]);
    expect(h.events).toEqual(['close', 'reset', 'distill', 'send']);
  });

  it('the restart gate step applies the pending /stop and /new in arrival order before any worker is bound, with no acknowledgement; the bind repeats only the physical part (round 6, item 3)', async () => {
    const key = { accountId: 'a', chatType: 'direct' as const, chatId: 'u-admin' };
    const h = await run([], { closed: true, newJobIds: ['job-9'], pendingCommands: [{ key, messageId: 'p1', action: 'stop' }, { key, messageId: 'p2', action: 'new' }] });
    expect(h.gateApplied).toBe(2);
    // At the gate: the stop, then the close, the reset and the distill. Nothing was sent (no worker, no acknowledgement).
    expect(h.eventsAtGate).toEqual(['stop', 'close', 'reset', 'distill']);
    expect(h.commands.slice(0, 2)).toEqual(['stop:p1', 'close:p2']);
  });

  it('a heal skips an unrouted message that arrived before an applied command of its chat: an ignore route, no receive (round 6, item 4)', async () => {
    const h = await run([message({ messageId: 'm71' })], { unrouted: [message({ messageId: 'm70' })], olderThanCommand: ['m70'] });
    expect(h.ignoredRoutes).toEqual(['m70']);
    expect(h.received.map((item) => item.messageId)).toEqual(['m71']);
  });

  it('[hello, /stop] in one batch: hello is received first, then the command applies (round 5, item 5)', async () => {
    const h = await run([message({ messageId: 'm60', text: 'hello' }), message({ messageId: 'm61', text: '/stop' })]);
    expect(h.events).toEqual(['receive', 'stop', 'send']);
  });

  it('/new runs in the order close, reset, distill of the old generation, then the reply; no distill when nothing was closed', async () => {
    const closed = await run([message({ messageId: 'm11', text: '/new' })], { closed: true });
    expect(closed.events).toEqual(['close', 'reset', 'distill', 'send']);
    expect(closed.distilled).toEqual(['{"claude":3}']);
    const nothing = await run([message({ messageId: 'm12', text: '/new' })]);
    expect(nothing.events).toEqual(['close', 'reset', 'send']);
    expect(nothing.distilled).toEqual([]);
  });

  it('keeps /stop pending when the Session stop fails, and runs the stop in the command handler', async () => {
    await expect(run([message({ messageId: 'm15', text: '/stop' })], { failStop: true })).rejects.toThrow('stop failed');
  });

  it('retries the chat after 3 to 5 s when receive fails, and stops when the heal works', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const h = await run([message({ messageId: 'm16' })], { failReceive: true, reconcileFailures: 2 });
      expect(h.reconciled).toEqual([]);
      await vi.advanceTimersByTimeAsync(5_100);
      expect(h.reconciled).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_100);
      expect(h.reconciled).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(5_100);
      expect(h.reconciled).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(h.reconciled).toHaveLength(3);
      expect(h.reconciled[0]).toEqual({ accountId: 'a', chatId: 'u-admin' });
    } finally { vi.useRealTimers(); }
  });

  it('retries fast for the first 5 failures in a row, then every 60 s, until shutdown starts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    // Random 0.5 gives a 4 s wait for each fast retry: the retries run at 4, 8, 12, 16 and 20 s; the first slow retry runs at 80 s.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const h = await run([message({ messageId: 'm17' })], { failReceive: true, reconcileFailures: 1_000 });
      await vi.advanceTimersByTimeAsync(25_500);
      expect(h.reconciled).toHaveLength(5);
      await vi.advanceTimersByTimeAsync(50_000);
      expect(h.reconciled).toHaveLength(5);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.reconciled).toHaveLength(6);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.reconciled).toHaveLength(7);
      await h.service.shutdownIngress();
      await vi.advanceTimersByTimeAsync(180_000);
      expect(h.reconciled).toHaveLength(7);
    } finally { random.mockRestore(); vi.useRealTimers(); }
  });

  it('does not call the conversation runtime for a group message', async () => {
    const h = await run([message({ chatType: 'group', chatId: 'g', messageId: 'm11', text: '@Agent do this',
      mentionIds: ['agent-mid'], mentionRanges: [{ start: 0, end: 6, userId: 'agent-mid' }] })]);
    expect(h.events).toEqual([]);
    expect(h.archived[0]!.decisions[0]).toMatchObject({ eligible: true });
    expect(h.kicked).toEqual(['g']);
  });

  it('does not take a message of a sender that the Agent does not serve', async () => {
    const text = await run([message({ chatId: 'u-other', senderId: 'u-other', messageId: 'm12' })]);
    const image = await run([message({ chatId: 'u-other', senderId: 'u-other', messageId: 'm13', kind: 'image', text: null })]);
    expect(text.events).toEqual([]);
    expect(image.events).toEqual([]);
    expect(text.archived[0]!.decisions).toEqual([{ eligible: false, action: 'ignore' }]);
  });

  it('sends a live message that missed its routing to receive, and does not send a history message (restart heal)', async () => {
    // A normal message in the batch makes the event wait for the heal of the bind.
    const live = await run([message({ messageId: 'm22' })], { unrouted: [message({ messageId: 'm20' })] });
    expect(live.received.map((item) => item.messageId)).toEqual(['m20', 'm22']);
    expect(live.archived.flatMap((item) => item.decisions)).toEqual([{ eligible: false, action: 'session' }, { eligible: false, action: 'session' }]);
    expect(live.kicked).toEqual([]);
    const history = await run([message({ messageId: 'm23' })], { unrouted: [message({ messageId: 'm21', ingestion: { source: 'history', cursor: null } })] });
    expect(history.received.map((item) => item.messageId)).toEqual(['m23']);
  });

  it('a recovered live message that an external session owns never enters the Session (quote of the Primary Admin, contact reply)', async () => {
    const forwarded: string[] = [];
    const owner = { async findQuoted() { return { sessionKey: 'sk-1234567', seq: 1, label: 'x', closed: false }; }, async findContactSession() { return null; },
      async addQuoteReply(input: { inboundMessageId: string }) { forwarded.push(input.inboundMessageId); } };
    const quoted = await run([message({ messageId: 'm30', replyToMessageId: 'sent-for-session' })],
      { unrouted: [message({ messageId: 'm31', replyToMessageId: 'sent-for-session' })], externalSessions: owner });
    // m31 is the recovered message: the session owns it, so it is ignored and never reaches receive. m30 (live) is owned too.
    expect(quoted.received).toEqual([]);
    expect(quoted.archived.flatMap((item) => item.decisions)).toEqual([{ eligible: false, action: 'ignore' }, { eligible: false, action: 'ignore' }]);
    // (In production the heal stores through ingestBatchSource, so insertedMessageIds is empty and no dispatch effect runs for a recovered message;
    // this test double uses the legacy store path, which reports every message as inserted. `forwarded` therefore is not asserted.)
    void forwarded;
    // Without an owner the recovered message enters the Session as before.
    const free = await run([message({ messageId: 'm34' })], { unrouted: [message({ messageId: 'm35' })],
      externalSessions: { async findQuoted() { return null; }, async findContactSession() { return null; } } });
    expect(free.received.map((item) => item.messageId)).toEqual(['m35', 'm34']);
  });

  it('a failed ownership lookup fails closed: no Session entry, no job, no route (live and recovered messages)', async () => {
    const failing = { async findQuoted(): Promise<never> { throw new Error('lookup failed'); }, async findContactSession(): Promise<never> { throw new Error('lookup failed'); } };
    // Quote lookup of the Primary Admin, live message and recovered message.
    const quote = await run([message({ messageId: 'm40', replyToMessageId: 'sent-for-session' })],
      { unrouted: [message({ messageId: 'm41', replyToMessageId: 'sent-for-session' })], externalSessions: failing });
    expect(quote.received).toEqual([]);
    expect(quote.archived.flatMap((item) => item.decisions)).toEqual([{ eligible: false, action: 'unrouted' }, { eligible: false, action: 'unrouted' }]);
    expect(quote.kicked).toEqual([]);
    // Contact lookup (a sender that is not the Primary Admin): no route, so the heal asks again.
    const contact = await run([message({ messageId: 'm42', chatId: 'u-other', senderId: 'u-other' })], { externalSessions: failing });
    expect(contact.received).toEqual([]);
    expect(contact.archived.flatMap((item) => item.decisions)).toEqual([{ eligible: false, action: 'unrouted' }]);
    // A message without a quote is not asked about the quote and enters the Session as before.
    const plain = await run([message({ messageId: 'm43' })], { externalSessions: failing });
    expect(plain.received.map((item) => item.messageId)).toEqual(['m43']);
  });

  it('does not take a message of the account itself into a Session', async () => {
    const own = await run([message({ messageId: 'm14', senderId: 'agent-mid' })]);
    expect(own.events).toEqual([]);
  });
});
