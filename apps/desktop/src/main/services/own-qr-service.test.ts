import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InboundEnvelope, LineWorkerCommand, LineWorkerEvent, WorkerBinding } from '@line-agent/contracts';
import type { AccountCapabilities } from '@line-agent/database';
import { OwnQrService } from './own-qr-service.js';
import { stageManualMedia } from './manual-media-staging.js';
import { linePrompt } from './line-prompts.js';

const binding: WorkerBinding & { mode: 'ACTIVE_CONTROL' } = {
  accountId: 'account-a', workerInstanceId: 'worker-a', controlEpoch: 3,
  transportOwnerId: 'owner-a', transportGeneration: 4, writeGrantVersion: 5, mode: 'ACTIVE_CONTROL',
};
const ownMid = 'u' + 'b'.repeat(32);
const TICKET = 'tk-secret_Ticket9';
const message = (overrides: Partial<InboundEnvelope> = {}): InboundEnvelope => ({
  eventId: 'event-1', accountId: 'account-a', chatType: 'direct', chatId: 'admin-chat', senderId: 'admin-mid',
  messageId: 'message-1', kind: 'text', contact: undefined, text: '/qr', mentionIds: [], mentionRanges: [], replyToMessageId: null,
  ingestion: { source: 'live', cursor: null }, occurredAt: '2026-11-30T00:00:00.000Z', attachments: [], raw: {}, ...overrides,
});
const event = <T extends LineWorkerEvent['type']>(type: T, fields: Record<string, unknown>) =>
  ({ type, ...binding, ...fields }) as Extract<LineWorkerEvent, { type: T }>;

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function setup(options: { productRole?: 'AGENT' | 'PRIMARY_ADMIN'; ticket?: Record<string, unknown>; mediaStatus?: 'sent' | 'failed';
  stored?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'own-qr-test-'));
  roots.push(root);
  const admins = { isPrimaryAdministrator: vi.fn(async (accountId: string, chatId: string, senderId: string) =>
    accountId === 'account-a' && chatId === 'admin-chat' && senderId === 'admin-mid') };
  const accounts = {
    getAccount: vi.fn(async () => ({ accountId: 'account-a', mode: 'ACTIVE_CONTROL' as const, ownMid, productRole: options.productRole ?? 'AGENT' })),
    getControlState: vi.fn(async () => ({ activeAccountId: 'account-a', controlEpoch: 3 })),
    resolveCapabilities: vi.fn(async (): Promise<AccountCapabilities> => ({ accountId: 'account-a', productRole: 'AGENT',
      connectionMode: 'SYSTEM_LOGIN', roleRevision: 0, modeRevision: 0, selectedSourceId: null,
      selectedSourceGeneration: null, selectedSourceType: null, sourceState: null, canWriteLine: true })),
  };
  const sent: LineWorkerCommand[] = [];
  const media: Array<Record<string, unknown> & { filePath: string; sha256: string }> = [];
  const mediaCheck = { existed: false, matched: false };
  const workers = {
    binding: vi.fn(async () => binding),
    isCurrentActiveControlBinding: vi.fn(() => true),
    send: vi.fn(async (command: LineWorkerCommand) => {
      sent.push(command);
      return event('sendResult', { requestId: (command as { requestId: string }).requestId, status: 'sent', messageId: 'm', error: null });
    }),
    generateOwnTicket: vi.fn(async (command: Extract<LineWorkerCommand, { type: 'generateOwnTicket' }>) => event('ownTicketResult',
      { requestId: command.requestId, status: 'ok', ticketId: TICKET, error: null, ...options.ticket })),
    sendMedia: vi.fn(async (command: { requestId: string; filePath: string; sha256: string }) => {
      media.push(command as never);
      mediaCheck.existed = existsSync(command.filePath);
      mediaCheck.matched = mediaCheck.existed && createHash('sha256').update(readFileSync(command.filePath)).digest('hex') === command.sha256;
      return event('sendResult', { requestId: command.requestId, status: options.mediaStatus ?? 'sent', messageId: 'img', error: null });
    }),
  };
  const audit = {
    request: vi.fn((_action: string, _fields: unknown) => 'corr-1'),
    complete: vi.fn((_id: string, _phase: string, _fields: unknown) => undefined),
    observed: vi.fn(), failure: vi.fn(), outcome: vi.fn(),
  };
  let entry = options.stored ?? null;
  const ticketStore = {
    get: vi.fn(async (_accountId: string) => entry),
    set: vi.fn(async (_accountId: string, ticketId: string) => { entry = ticketId; }),
  };
  const service = new OwnQrService({ admins, accounts, workers, audit: audit as never, locale: 'zh-TW',
    stage: (files) => stageManualMedia(files, root), ticketStore });
  return { service, workers, admins, audit, sent, media, mediaCheck, root, ticketStore };
}

const textsOf = (sent: LineWorkerCommand[]) => sent.map((command) => {
  const text = (command as { text?: string }).text ?? '';
  if (!('text' in command)) return text;
  expect(text.startsWith('[系統] ')).toBe(true);
  return text.slice('[系統] '.length);
});

describe('OwnQrService', () => {
  it('makes a ticket, sends the PNG, then sends the link and removes the staged file', async () => {
    const { service, workers, sent, media, mediaCheck } = await setup();
    expect(await service.classify(message(), ownMid)).toBe(true);
    expect(await service.handle(message(), ownMid, binding)).toBe(true);
    expect(workers.generateOwnTicket).toHaveBeenCalledTimes(1);
    expect(media).toHaveLength(1);
    expect(media[0]).toMatchObject({ kind: 'image', chatType: 'direct', chatId: 'admin-chat', fileName: 'line-qr.png' });
    expect(mediaCheck).toEqual({ existed: true, matched: true });
    expect(existsSync(media[0]!.filePath)).toBe(false);
    expect(sent).toHaveLength(1);
    expect(textsOf(sent)[0]).toBe(linePrompt('zh-TW', 'ownQrSuccess', { text: `https://line.me/ti/p/${TICKET}` }));
    expect(textsOf(sent)[0]).toContain('先前的 QR 碼與連結已失效');
    expect(workers.sendMedia.mock.invocationCallOrder[0]!).toBeLessThan(workers.send.mock.invocationCallOrder[0]!);
  });

  it('accepts only /qr and /qr 更新 and ignores other text', async () => {
    const { service } = await setup();
    expect(await service.classify(message({ text: ' /QR ' }), ownMid)).toBe(true);
    expect(await service.classify(message({ text: '/qr 更新' }), ownMid)).toBe(true);
    expect(await service.classify(message({ text: ' /QR   更新 ' }), ownMid)).toBe(true);
    expect(await service.classify(message({ text: '/qr now' }), ownMid)).toBe(false);
    for (const text of ['/qr renew', '/加好友qr', '/加好友qr 更新', '/加好友qr renew']) {
      expect(await service.classify(message({ text }), ownMid)).toBe(false);
    }
  });

  it('sends the stored ticket again without a server call or an audit row', async () => {
    const { service, workers, sent, media, audit, ticketStore } = await setup({ stored: 'stored_Ticket-1' });
    await service.handle(message(), ownMid, binding);
    expect(workers.generateOwnTicket).not.toHaveBeenCalled();
    expect(ticketStore.set).not.toHaveBeenCalled();
    expect(audit.request).not.toHaveBeenCalled();
    expect(media).toHaveLength(1);
    expect(textsOf(sent)).toEqual([linePrompt('zh-TW', 'ownQrCurrent', { text: 'https://line.me/ti/p/stored_Ticket-1' })]);
  });

  it('makes and stores a ticket when no ticket is stored, also without an own MID', async () => {
    for (const mid of [ownMid, null]) {
      const { service, workers, sent, ticketStore } = await setup();
      await service.handle(message(), mid, binding);
      expect(workers.generateOwnTicket).toHaveBeenCalledTimes(1);
      expect(ticketStore.set).toHaveBeenCalledWith('account-a', TICKET);
      expect(textsOf(sent)).toEqual([linePrompt('zh-TW', 'ownQrSuccess', { text: `https://line.me/ti/p/${TICKET}` })]);
    }
  });

  it('always makes and stores a new ticket for the renew command', async () => {
    const { service, workers, sent, ticketStore } = await setup({ stored: 'stored_Ticket-1' });
    await service.handle(message({ text: '/qr 更新' }), ownMid, binding);
    expect(workers.generateOwnTicket).toHaveBeenCalledTimes(1);
    expect(ticketStore.set).toHaveBeenCalledWith('account-a', TICKET);
    expect(textsOf(sent)[0]).toBe(linePrompt('zh-TW', 'ownQrSuccess', { text: `https://line.me/ti/p/${TICKET}` }));
  });

  it('does nothing for a PRIMARY_ADMIN account', async () => {
    const { service, workers } = await setup({ productRole: 'PRIMARY_ADMIN' });
    expect(await service.classify(message(), ownMid)).toBe(false);
    expect(await service.handle(message(), ownMid, binding)).toBe(false);
    expect(workers.generateOwnTicket).not.toHaveBeenCalled();
  });

  it('does nothing for a sender who is not the Primary Admin', async () => {
    const { service, workers } = await setup();
    expect(await service.classify(message({ senderId: 'other-mid' }), ownMid)).toBe(false);
    expect(await service.handle(message({ senderId: 'other-mid' }), ownMid, binding)).toBe(false);
    expect(workers.generateOwnTicket).not.toHaveBeenCalled();
  });

  it('does nothing in a group chat', async () => {
    const { service, workers } = await setup();
    expect(await service.classify(message({ chatType: 'group', chatId: 'room-1' }), ownMid)).toBe(false);
    expect(await service.handle(message({ chatType: 'group', chatId: 'room-1' }), ownMid, binding)).toBe(false);
    expect(workers.generateOwnTicket).not.toHaveBeenCalled();
  });

  it('sends one failure text with the LINE code and no image when the ticket fails', async () => {
    const { service, sent, workers } = await setup({ ticket: { status: 'failed', ticketId: undefined, error: 'LINE_TALK_NOT_AUTHORIZED_DEVICE' } });
    await service.handle(message(), ownMid, binding);
    expect(workers.sendMedia).not.toHaveBeenCalled();
    expect(textsOf(sent)).toEqual([linePrompt('zh-TW', 'ownQrFailed', { code: 'LINE_TALK_NOT_AUTHORIZED_DEVICE' })]);
    expect(textsOf(sent)[0]).toBe('無法產生 QR 碼（LINE_TALK_NOT_AUTHORIZED_DEVICE）');
  });

  it('uses UNKNOWN for an error code that is not a plain code', async () => {
    const { service, sent } = await setup({ ticket: { status: 'failed', ticketId: undefined, error: 'bad code with spaces' } });
    await service.handle(message(), ownMid, binding);
    expect(textsOf(sent)).toEqual([linePrompt('zh-TW', 'ownQrFailed', { code: 'UNKNOWN' })]);
  });

  it('still sends the link with the image-failed note when the image send fails', async () => {
    const { service, sent, media } = await setup({ mediaStatus: 'failed' });
    await service.handle(message(), ownMid, binding);
    expect(media).toHaveLength(1);
    expect(existsSync(media[0]!.filePath)).toBe(false);
    expect(textsOf(sent)).toEqual([linePrompt('zh-TW', 'ownQrSuccessNoImage', { text: `https://line.me/ti/p/${TICKET}` })]);
    expect(textsOf(sent)[0]).toContain('（圖片傳送失敗）');
  });

  it('keeps the ticket id and the link out of the audit rows', async () => {
    const ok = await setup();
    await ok.service.handle(message(), ownMid, binding);
    const failed = await setup({ ticket: { status: 'failed', ticketId: undefined, error: 'LINE_TALK_NOT_AUTHORIZED_DEVICE' } });
    await failed.service.handle(message(), ownMid, binding);
    for (const run of [ok, failed]) {
      const everything = JSON.stringify([run.audit.request.mock.calls, run.audit.complete.mock.calls, run.audit.observed.mock.calls,
        run.audit.failure.mock.calls, run.audit.outcome.mock.calls]);
      expect(everything).not.toContain(TICKET);
      expect(everything).not.toContain('line.me');
    }
    expect(ok.audit.request).toHaveBeenCalledTimes(1);
    expect(ok.audit.request.mock.calls[0]![0]).toBe('friend_add_attempt');
    expect(failed.audit.complete.mock.calls[0]).toMatchObject(['corr-1', 'failed', { errorCode: 'LINE_TALK_NOT_AUTHORIZED_DEVICE',
      diagnostic: { detail: 'code:LINE_TALK_NOT_AUTHORIZED_DEVICE' } }]);
  });

  it('ignores a second command while one run is active', async () => {
    const { service, workers } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = workers.generateOwnTicket.getMockImplementation()!;
    workers.generateOwnTicket.mockImplementation(async (command) => { await gate; return original(command); });
    const first = service.handle(message(), ownMid, binding);
    await vi.waitFor(() => expect(workers.generateOwnTicket).toHaveBeenCalledTimes(1));
    expect(await service.handle(message({ messageId: 'message-2' }), ownMid, binding)).toBe(true);
    release();
    await first;
    expect(workers.generateOwnTicket).toHaveBeenCalledTimes(1);
  });
});
