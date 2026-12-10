import { describe, expect, it, vi } from 'vitest';
import type { LineWorkerCommand, LineWorkerEvent, SafeDiagnostic } from '@line-agent/contracts';
import { LineService } from './line-service.js';

type SquareBatch = Extract<LineWorkerEvent, { type: 'squareBatch' }>;
const chatId = `m${'1'.repeat(32)}`;
const senderId = `p${'2'.repeat(32)}`;
const binding = { accountId: 'a', workerInstanceId: 'w1', controlEpoch: 1, mode: 'ACTIVE_CONTROL' as const };
const squareBatch = (overrides: Partial<SquareBatch> = {}): SquareBatch => ({ type: 'squareBatch', accountId: 'a', workerInstanceId: 'w1',
  controlEpoch: 1, batchId: 'sq1', tokenBefore: null, tokenAfter: 'token-1',
  envelopes: [{ eventId: 'e1', accountId: 'a', chatType: 'community', chatId, senderId, messageId: 'sm1', kind: 'text', text: 'hello',
    mentionIds: [], mentionRanges: [], replyToMessageId: null, ingestion: { source: 'live', cursor: null },
    occurredAt: '2026-10-15T00:00:00.000Z', attachments: [], raw: { square: { eventType: 'RECEIVE_MESSAGE', own: false } } }],
  ...overrides } as SquareBatch);

function harness(options: { status?: unknown; receive?: boolean; role?: 'AGENT' | 'PRIMARY_ADMIN' } = {}) {
  const commands: LineWorkerCommand[] = [];
  const diagnostics: SafeDiagnostic[] = [];
  const forbidden = vi.fn(async () => { throw new Error('Talk routing must not run for a community batch'); });
  const ingestSquareBatch = vi.fn(async (_input: unknown) => options.status ?? { status: 'stored', inserted: 1 });
  const getAttachmentBySource = vi.fn(async () => null as { attachmentId: string } | null);
  const setAttachmentBlockReason = vi.fn(async () => true);
  const messages = { ingestSquareBatch, getAttachmentBySource, setAttachmentBlockReason,
    ingestBatchAndRoute: forbidden, ingestBatchSource: forbidden, admitLiveBatch: forbidden, prepareBatchConversations: forbidden,
    existingLiveRoutes: forbidden, recordBatchRoutes: forbidden };
  const accounts = { async bindWorker() {}, async getAccount() { return { ownMid: 'agent-mid' }; },
    async resolveCapabilities() { return { productRole: options.role ?? 'AGENT', connectionMode: 'SYSTEM_LOGIN' }; } };
  const settings = { getLineSquareReceive: vi.fn(async () => options.receive ?? true) };
  const kick = vi.fn();
  const classifyInbound = vi.fn(async () => false);
  const service = new LineService(accounts as never, messages as never, settings as never, { async send(command) { commands.push(command); } },
    { kick, async stopChat() {}, async resetChat() {} }, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    classifyInbound, undefined, undefined, undefined, 'en', (diagnostic) => diagnostics.push(diagnostic));
  return { service, commands, diagnostics, ingestSquareBatch, getAttachmentBySource, setAttachmentBlockReason, kick, classifyInbound, forbidden };
}

describe('LineService community batch', () => {
  it('stores a batch for archive only, acks it with the batch token and gives the new message ids', async () => {
    const h = harness();
    await h.service.bind(binding);
    await expect(h.service.handleWorkerEvent('w1', squareBatch())).resolves.toEqual(['sm1']);
    expect(h.ingestSquareBatch).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'a', batchId: 'sq1', tokenBefore: null,
      tokenAfter: 'token-1', lease: { workerInstanceId: 'w1', controlEpoch: 1 } }));
    expect(h.commands).toEqual([{ type: 'ackSquareBatch', accountId: 'a', workerInstanceId: 'w1', controlEpoch: 1, batchId: 'sq1', tokenAfter: 'token-1' }]);
    expect(h.forbidden).not.toHaveBeenCalled();
    expect(h.classifyInbound).not.toHaveBeenCalled();
    expect(h.kick).not.toHaveBeenCalled();
    expect(h.diagnostics).toEqual([]);
  });

  it('acks a replay again and publishes nothing', async () => {
    const h = harness({ status: { status: 'replay' } });
    await h.service.bind(binding);
    await expect(h.service.handleWorkerEvent('w1', squareBatch())).resolves.toBeUndefined();
    expect(h.commands).toMatchObject([{ type: 'ackSquareBatch', batchId: 'sq1', tokenAfter: 'token-1' }]);
  });

  it.each(['token_conflict', 'digest_conflict'])('does not ack %s and records one diagnostic for each batch', async (status) => {
    const h = harness({ status: { status } });
    await h.service.bind(binding);
    await h.service.handleWorkerEvent('w1', squareBatch());
    await h.service.handleWorkerEvent('w1', squareBatch());
    expect(h.commands).toEqual([]);
    expect(h.diagnostics).toEqual([expect.objectContaining({ operation: 'ackSquareBatch', detail: `square_batch:${status}` })]);
    await h.service.handleWorkerEvent('w1', squareBatch({ batchId: 'sq2' }));
    expect(h.diagnostics).toHaveLength(2);
  });

  it('does not store or ack when the setting is off, and records one diagnostic', async () => {
    const h = harness({ receive: false });
    await h.service.bind(binding);
    await h.service.handleWorkerEvent('w1', squareBatch());
    await h.service.handleWorkerEvent('w1', squareBatch({ batchId: 'sq2' }));
    expect(h.ingestSquareBatch).not.toHaveBeenCalled();
    expect(h.commands).toEqual([]);
    expect(h.diagnostics).toEqual([expect.objectContaining({ operation: 'ackSquareBatch', detail: 'square_receive_off' })]);
  });

  it('does not store a batch of a non-Agent account', async () => {
    const h = harness({ role: 'PRIMARY_ADMIN' });
    await h.service.bind(binding);
    await h.service.handleWorkerEvent('w1', squareBatch());
    expect(h.ingestSquareBatch).not.toHaveBeenCalled();
    expect(h.commands).toEqual([]);
  });

  it('does not store a batch from a stale control epoch', async () => {
    const h = harness();
    await h.service.bind(binding);
    await h.service.handleWorkerEvent('w1', squareBatch({ controlEpoch: 2 }));
    expect(h.ingestSquareBatch).not.toHaveBeenCalled();
    expect(h.commands).toEqual([]);
  });

  it('keeps a store failure as one diagnostic with no ack and no throw', async () => {
    const h = harness();
    h.ingestSquareBatch.mockRejectedValue(new Error('db down'));
    await h.service.bind(binding);
    await expect(h.service.handleWorkerEvent('w1', squareBatch())).resolves.toBeUndefined();
    expect(h.commands).toEqual([]);
    expect(h.diagnostics).toEqual([expect.objectContaining({ operation: 'ackSquareBatch', detail: 'square_batch:store_failed' })]);
  });

  it('sets no block reason on a new community attachment (the attachment service downloads it)', async () => {
    const h = harness();
    h.getAttachmentBySource.mockResolvedValue({ attachmentId: 'att-1' });
    const event = squareBatch();
    event.envelopes = [{ ...event.envelopes[0]!, kind: 'image',
      attachments: [{ id: 'ext-1', kind: 'image', name: 'a.jpg', mimeType: 'image/jpeg', sizeBytes: 1 }] } as never];
    await h.service.bind(binding);
    await h.service.handleWorkerEvent('w1', event);
    expect(h.setAttachmentBlockReason).not.toHaveBeenCalled();
    expect(h.commands).toMatchObject([{ type: 'ackSquareBatch' }]);
  });

  it('does not change the connection state for the square suspension error', async () => {
    const h = harness();
    await h.service.bind(binding);
    const apply = vi.fn(async () => true);
    (h.service as unknown as { accounts: { applyWorkerConnectionStatus: unknown } }).accounts.applyWorkerConnectionStatus = apply;
    await h.service.handleWorkerEvent('w1', { type: 'error', accountId: 'a', workerInstanceId: 'w1', controlEpoch: 1,
      code: 'LINE_SQUARE_SUSPENDED', message: 'LINE_SQUARE_SUSPENDED', retryable: false } as LineWorkerEvent);
    expect(apply).not.toHaveBeenCalled();
  });
});

describe('LineService community routing (C2)', () => {
  const ownMember = `p${'a'.repeat(32)}`;
  const talkOwnMid = `u${'9'.repeat(32)}`;
  const memberMid = `p${'b'.repeat(32)}`;
  const grant = { squareMid: `s${'c'.repeat(32)}`, memberMid, role: 'MEMBER' as const, level: 'AGENT_USE' as const, grantId: 'g1', version: 3 };
  const inSession = () => new Date(Date.now() + 1000).toISOString();

  /** `tail[n]` is the constructor argument that follows freeMode by n + 1: 0 projectFolders, 8 chatRules, 17 extensionCommands. */
  function routing(actor: { role: 'MEMBER' | 'PRIMARY_ADMIN' } | null, freeMode?: ConstructorParameters<typeof LineService>[18],
    extra: { roomControl?: unknown; memoryCommand?: unknown; tail?: Record<number, unknown> } = {}) {
    const commands: LineWorkerCommand[] = [];
    const decisions: unknown[][] = [];
    const recordBatchRoutes = vi.fn(async () => undefined);
    const applyPendingRouteAction = vi.fn(async (_key: unknown, _id: string, _worker: string, apply: (action: 'stop') => Promise<void>) => { await apply('stop'); return true; });
    const messages = {
      ingestSquareBatch: vi.fn(async () => ({ status: 'stored', inserted: 1 })),
      getAttachmentBySource: vi.fn(async () => null), setAttachmentBlockReason: vi.fn(async () => true),
      existingLiveRoutes: vi.fn(async () => new Set<string>()),
      admitLiveBatch: vi.fn(async (batch: { envelopes: Array<{ messageId: string }> }, list: Array<{ eligible: boolean }>) => {
        decisions.push(list);
        return { routeDecisions: list, jobStatuses: [], jobMessageIds: list.flatMap((item, index) => item.eligible ? [batch.envelopes[index]!.messageId] : []) };
      }),
      recordBatchRoutes, applyPendingRouteAction };
    const accounts = { async bindWorker() {}, async getAccount() { return { ownMid: talkOwnMid }; },
      async resolveCapabilities() { return { productRole: 'AGENT', connectionMode: 'SYSTEM_LOGIN' }; } };
    const settings = { getLineSquareReceive: async () => true, getConversationAgent: async () => ({ enabled: false, provider: null }),
      getAppSetting: async () => null };
    const resolveCommunityActor = vi.fn(async () => actor ? { ...grant, ...actor } : null);
    const resolveOwnMember = vi.fn(async () => ({ squareMid: grant.squareMid, ownMemberMid: ownMember }));
    const kick = vi.fn();
    const stopChat = vi.fn(async () => true);
    const workspace = { async inspect() { return { status: 'available' as const, version: 1, path: 'C:\work' }; } };
    const none = Array.from({ length: 19 }, (_, index) => extra.tail?.[index] as never);
    const service = new LineService(accounts as never, messages as never, settings as never, { async send(command) { commands.push(command); } },
      { kick, stopChat, async resetChat() {}, ...(extra.memoryCommand ? { memoryCommand: extra.memoryCommand } : {}) } as never, undefined, undefined, undefined, undefined, workspace, extra.roomControl as never, undefined,
      undefined, undefined, undefined, undefined, 'en', undefined, freeMode, ...none,
      { resolveCommunityActor, resolveOwnMember } as never);
    return { service, commands, decisions, messages, kick, recordBatchRoutes, applyPendingRouteAction, resolveCommunityActor, stopChat };
  }
  const message = (over: Record<string, unknown> = {}, text = '@A hello', mention: string | null = ownMember): SquareBatch => {
    const base = squareBatch();
    return { ...base, envelopes: [{ ...base.envelopes[0]!, text, occurredAt: inSession(),
      mentionIds: mention ? [mention] : [], mentionRanges: mention ? [{ start: 0, end: 2, userId: mention }] : [], senderId: memberMid, ...over } as never] };
  };

  it('gives one job to a MEMBER grant that mentions the own member', async () => {
    const h = routing({ role: 'MEMBER' });
    await h.service.bind(binding);
    await h.service.handleWorkerEvent('w1', message());
    expect(h.decisions).toHaveLength(1);
    expect(h.decisions[0]).toEqual([expect.objectContaining({ eligible: true, prompt: 'hello', authorization: { directGrantId: 'g1', directGrantVersion: 3 } })]);
    expect(h.kick).toHaveBeenCalledWith({ accountId: 'a', chatType: 'community', chatId });
  });

  it('gives no job and no reply to a member without an ACTIVE grant', async () => {
    const h = routing(null);
    await h.service.bind(binding);
    await h.service.handleWorkerEvent('w1', message());
    expect(h.decisions[0]).toEqual([{ eligible: false, action: 'ignore' }]);
    expect(h.kick).not.toHaveBeenCalled();
    expect(h.commands.filter((command) => command.type === 'sendText')).toEqual([]);
  });

  it('does not count a mention of the Talk own MID in a community', async () => {
    const h = routing({ role: 'MEMBER' });
    await h.service.bind(binding);
    await h.service.handleWorkerEvent('w1', message({}, '@A hello', talkOwnMid));
    expect(h.decisions[0]).toEqual([{ eligible: false, action: 'ignore' }]);
    expect(h.kick).not.toHaveBeenCalled();
  });

  it('applies /stop of the PRIMARY_ADMIN member as a pending action', async () => {
    const h = routing({ role: 'PRIMARY_ADMIN' });
    await h.service.bind(binding);
    await h.service.handleWorkerEvent('w1', message({}, '@A /stop'));
    expect(h.decisions[0]).toEqual([expect.objectContaining({ eligible: false, action: 'stop' })]);
    expect(h.applyPendingRouteAction).toHaveBeenCalledTimes(1);
    expect(h.stopChat).toHaveBeenCalledWith({ accountId: 'a', chatType: 'community', chatId }, { commandMessageId: 'sm1' });
    expect(h.commands.filter((command) => command.type === 'sendText')).toHaveLength(1);
  });

  it('gives an ignore route and no job to a message of a startup batch, and acks the batch', async () => {
    const h = routing({ role: 'MEMBER' });
    await h.service.bind(binding);
    await h.service.handleWorkerEvent('w1', { ...message(), startup: true });
    expect(h.decisions[0]).toEqual([{ eligible: false, action: 'ignore' }]);
    expect(h.resolveCommunityActor).not.toHaveBeenCalled();
    expect(h.kick).not.toHaveBeenCalled();
    expect(h.commands).toMatchObject([{ type: 'ackSquareBatch' }]);
  });

  it('does not add a member without a grant to the free-mode batch, and adds a member with a grant', async () => {
    const freeMode = { isActive: () => true, audience: () => 'whitelist' as const, statusText: () => null, handleCommand: vi.fn(async () => undefined), addMessage: vi.fn() };
    const none = routing(null, freeMode);
    await none.service.bind(binding);
    await none.service.handleWorkerEvent('w1', message({}, 'plain text', null));
    expect(none.decisions[0]).toEqual([{ eligible: false, action: 'ignore' }]);
    expect(freeMode.addMessage).not.toHaveBeenCalled();
    expect(none.kick).not.toHaveBeenCalled();
    const granted = routing({ role: 'MEMBER' }, freeMode);
    await granted.service.bind(binding);
    await granted.service.handleWorkerEvent('w1', message({}, 'plain text', null));
    expect(freeMode.addMessage).toHaveBeenCalledTimes(1);
  });

  it('does not route a history row', async () => {
    const h = routing({ role: 'MEMBER' });
    await h.service.bind(binding);
    await h.service.handleWorkerEvent('w1', message({ ingestion: { source: 'history', cursor: null } }));
    expect(h.messages.admitLiveBatch).not.toHaveBeenCalled();
    expect(h.recordBatchRoutes).not.toHaveBeenCalled();
  });

  const communityKey = { accountId: 'a', chatType: 'community', chatId };
  const sendTexts = (commands: LineWorkerCommand[]) => commands.filter((command) => command.type === 'sendText');

  it('runs /folder and /擴充 of the PRIMARY_ADMIN member for the community key, and gives them no job', async () => {
    const projectFolders = { handleCommand: vi.fn(async () => undefined) };
    const extensionCommands = { handleCommand: vi.fn(async () => undefined), classify: vi.fn(() => null), enqueue: vi.fn(), clearTicket: vi.fn(() => null), hasDialogue: vi.fn(() => false) };
    const h = routing({ role: 'PRIMARY_ADMIN' }, undefined, { tail: { 0: projectFolders, 17: extensionCommands } });
    await h.service.bind(binding);
    await h.service.handleWorkerEvent('w1', message({}, '/folder', null));
    await h.service.handleWorkerEvent('w1', message({ messageId: 'sm2' }, '/擴充', null));
    await vi.waitFor(() => expect(projectFolders.handleCommand).toHaveBeenCalledWith(communityKey, memberMid, expect.objectContaining({ type: 'folder', action: 'list' })));
    await vi.waitFor(() => expect(extensionCommands.handleCommand).toHaveBeenCalledWith(communityKey, memberMid, expect.objectContaining({ type: 'extension' })));
    expect(h.decisions.flat().every((decision) => (decision as { eligible: boolean }).eligible === false)).toBe(true);
    expect(h.kick).not.toHaveBeenCalled();
  });

  it('does not run /folder for a MEMBER grant', async () => {
    const projectFolders = { handleCommand: vi.fn(async () => undefined) };
    const h = routing({ role: 'MEMBER' }, undefined, { tail: { 0: projectFolders } });
    await h.service.bind(binding);
    await h.service.handleWorkerEvent('w1', message({}, '/folder', null));
    expect(projectFolders.handleCommand).not.toHaveBeenCalled();
  });

  it('runs /rules, the help and an unknown command for the PRIMARY_ADMIN member, each as a sendText of the community', async () => {
    const chatRules = { execute: vi.fn(async () => 'rules text') };
    const h = routing({ role: 'PRIMARY_ADMIN' }, undefined, { tail: { 8: chatRules } });
    await h.service.bind(binding);
    for (const [id, text] of [['sm1', '@A /rules'], ['sm2', '@A /help'], ['sm3', '@A /zzz']] as const) {
      await h.service.handleWorkerEvent('w1', message({ messageId: id }, text));
    }
    await vi.waitFor(() => expect(sendTexts(h.commands)).toHaveLength(3));
    expect(chatRules.execute).toHaveBeenCalledWith(communityKey, expect.objectContaining({ type: 'rules', action: 'show' }), 'en');
    expect(sendTexts(h.commands).every((command) => command.type === 'sendText' && command.chatType === 'community' && command.chatId === chatId)).toBe(true);
    expect(sendTexts(h.commands).map((command) => command.type === 'sendText' && command.replyToMessageId).sort()).toEqual(['sm1', 'sm2', 'sm3']);
    expect(h.kick).not.toHaveBeenCalled();
  });

  it('keeps /待辦 and /記憶 as plain prompts for the PRIMARY_ADMIN member, and /help for a MEMBER grant', async () => {
    const todoCommands = { execute: vi.fn(async () => 'todo text') };
    const memoryCommand = vi.fn(async () => 'memory text');
    const admin = routing({ role: 'PRIMARY_ADMIN' }, undefined, { memoryCommand, tail: { 13: todoCommands } });
    await admin.service.bind(binding);
    await admin.service.handleWorkerEvent('w1', message({}, '@A /待辦'));
    await admin.service.handleWorkerEvent('w1', message({ messageId: 'sm2' }, '@A /記憶'));
    // /待辦 is a plain prompt. /記憶 is not a known group command: the group admin gets the unknown-command reply, as in a group.
    expect(admin.decisions[0]).toEqual([expect.objectContaining({ eligible: true, prompt: '/待辦' })]);
    expect(admin.decisions[1]).toEqual([{ eligible: false, action: 'ignore' }]);
    await vi.waitFor(() => expect(sendTexts(admin.commands)).toHaveLength(1));
    expect(todoCommands.execute).not.toHaveBeenCalled();
    expect(memoryCommand).not.toHaveBeenCalled();
    const member = routing({ role: 'MEMBER' });
    await member.service.bind(binding);
    await member.service.handleWorkerEvent('w1', message({}, '@A /help'));
    expect(member.decisions[0]).toEqual([expect.objectContaining({ eligible: true, prompt: '/help' })]);
    expect(sendTexts(member.commands)).toEqual([]);
  });

  it('keeps a number reply of the /擴充 dialogue out of the job and queues its ticket', async () => {
    const ticket = { kind: 'reply', pendingId: 1, serverIds: [] };
    const extensionCommands = { handleCommand: vi.fn(), classify: vi.fn(() => ticket), enqueue: vi.fn(), clearTicket: vi.fn(() => null), hasDialogue: vi.fn(() => true) };
    const h = routing({ role: 'PRIMARY_ADMIN' }, undefined, { tail: { 17: extensionCommands } });
    await h.service.bind(binding);
    await h.service.handleWorkerEvent('w1', message({}, '1', null));
    expect(extensionCommands.classify).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'sm1' }), true, expect.any(Set));
    expect(extensionCommands.enqueue).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'sm1' }), ticket);
    expect(h.decisions[0]).toEqual([{ eligible: false, action: 'ignore' }]);
    expect(h.kick).not.toHaveBeenCalled();
  });

  it('runs the auto-reply rules for a mention by a member without a grant, and gives a member with a grant a job instead', async () => {
    const respond = vi.fn(async () => undefined);
    const none = routing(null, undefined, { roomControl: { respond } });
    await none.service.bind(binding);
    await none.service.handleWorkerEvent('w1', message({}, '@A hello'));
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(respond).toHaveBeenCalledWith(expect.objectContaining({ chatType: 'community', chatId, messageId: 'sm1' }), 'hello');
    expect(none.kick).not.toHaveBeenCalled();
    // A message without the own mention gets no auto-reply.
    await none.service.handleWorkerEvent('w1', message({ messageId: 'sm2' }, 'hello', null));
    expect(respond).toHaveBeenCalledTimes(1);
    const granted = routing({ role: 'MEMBER' }, undefined, { roomControl: { respond } });
    await granted.service.bind(binding);
    await granted.service.handleWorkerEvent('w1', message({}, '@A hello'));
    expect(granted.kick).toHaveBeenCalled();
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it('gives no job for an own message', async () => {
    const h = routing({ role: 'MEMBER' });
    await h.service.bind(binding);
    await h.service.handleWorkerEvent('w1', message({ raw: { square: { eventType: 'RECEIVE_MESSAGE', own: true } } }));
    expect(h.decisions[0]).toEqual([{ eligible: false, action: 'ignore' }]);
    expect(h.kick).not.toHaveBeenCalled();
  });

  describe('thread (C4)', () => {
    const threadId = 'thread-mid-1';
    const thread = (text = '@A hello', over: Record<string, unknown> = {}) =>
      message({ chatType: 'thread', chatId: threadId, parentChatId: chatId, ...over }, text);

    it('gives a job under the thread key and reads the own member of the community chat', async () => {
      const h = routing({ role: 'MEMBER' });
      await h.service.bind(binding);
      await h.service.handleWorkerEvent('w1', thread());
      expect(h.decisions[0]).toEqual([expect.objectContaining({ eligible: true, prompt: 'hello' })]);
      expect(h.kick).toHaveBeenCalledWith({ accountId: 'a', chatType: 'thread', chatId: threadId });
    });

    it('gives no job to a thread message of a member without an ACTIVE grant', async () => {
      const h = routing(null);
      await h.service.bind(binding);
      await h.service.handleWorkerEvent('w1', thread());
      expect(h.decisions[0]).toEqual([{ eligible: false, action: 'ignore' }]);
      expect(h.kick).not.toHaveBeenCalled();
    });

    it('gives no job for a thread message of the own member (event 54 has no own marker)', async () => {
      const h = routing({ role: 'MEMBER' });
      await h.service.bind(binding);
      await h.service.handleWorkerEvent('w1', thread('@A hello', { senderId: ownMember }));
      expect(h.decisions[0]).toEqual([{ eligible: false, action: 'ignore' }]);
      expect(h.kick).not.toHaveBeenCalled();
    });

    it.each(['/folder', '/stop', '/new', '/status', '/help', '/unknown_cmd'])('gives no job, no action and no reply for %s in a thread', async (command) => {
      const h = routing({ role: 'PRIMARY_ADMIN' });
      await h.service.bind(binding);
      await h.service.handleWorkerEvent('w1', thread(`@A ${command}`));
      expect(h.decisions[0]).toEqual([{ eligible: false, action: 'ignore' }]);
      expect(h.kick).not.toHaveBeenCalled();
      expect(h.applyPendingRouteAction).not.toHaveBeenCalled();
      expect(h.stopChat).not.toHaveBeenCalled();
      expect(h.commands.filter((item) => item.type === 'sendText')).toEqual([]);
    });

    it('gives a thread message no auto-reply, for a member without a grant', async () => {
      const respond = vi.fn(async () => undefined);
      const h = routing(null, undefined, { roomControl: { respond } });
      await h.service.bind(binding);
      await h.service.handleWorkerEvent('w1', thread('@A hello'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(respond).not.toHaveBeenCalled();
      expect(h.kick).not.toHaveBeenCalled();
    });

    it('refuses a system text to a thread with a code', async () => {
      const h = routing({ role: 'MEMBER' });
      await h.service.bind(binding);
      const send = (h.service as unknown as { sendChatText(binding: unknown, key: unknown, text: string, reply: string): Promise<void> }).sendChatText.bind(h.service);
      await expect(send({ ...binding }, { accountId: 'a', chatType: 'thread', chatId: threadId }, 'x', 'sm1')).rejects.toMatchObject({ code: 'THREAD_SYSTEM_TEXT_REFUSED' });
      expect(h.commands.filter((item) => item.type === 'sendText')).toEqual([]);
    });

    it('gives no job for a thread message without the parent community chat', async () => {
      const h = routing({ role: 'MEMBER' });
      await h.service.bind(binding);
      await h.service.handleWorkerEvent('w1', thread('@A hello', { parentChatId: undefined }));
      expect(h.decisions[0]).toEqual([{ eligible: false, action: 'ignore' }]);
      expect(h.kick).not.toHaveBeenCalled();
    });
  });
});
