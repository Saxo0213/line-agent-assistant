import { describe, expect, it, vi } from 'vitest';
import type { InboundEnvelope, LineWorkerCommand, LineWorkerEvent, WorkerBinding } from '@line-agent/contracts';
import type { AccountCapabilities } from '@line-agent/database';
import { UpdateCommandService, adminNoticeCoveredByCommand, updateErrorCode, type UpdateControl } from './update-command-service.js';
import { linePrompt } from './line-prompts.js';

const binding: WorkerBinding & { mode: 'ACTIVE_CONTROL' } = {
  accountId: 'account-a', workerInstanceId: 'worker-a', controlEpoch: 3,
  transportOwnerId: 'owner-a', transportGeneration: 4, writeGrantVersion: 5, mode: 'ACTIVE_CONTROL',
};
const ownMid = 'u' + 'b'.repeat(32);
const message = (overrides: Partial<InboundEnvelope> = {}): InboundEnvelope => ({
  eventId: 'event-1', accountId: 'account-a', chatType: 'direct', chatId: 'admin-chat', senderId: 'admin-mid',
  messageId: 'message-1', kind: 'text', contact: undefined, text: '/更新', mentionIds: [], mentionRanges: [], replyToMessageId: null,
  ingestion: { source: 'live', cursor: null }, occurredAt: '2026-12-01T00:00:00.000Z', attachments: [], raw: {}, ...overrides,
});

function setup(options: { productRole?: 'AGENT' | 'PRIMARY_ADMIN'; update?: UpdateControl | null } = {}) {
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
  const workers = {
    binding: vi.fn(async () => binding),
    isCurrentActiveControlBinding: vi.fn(() => true),
    send: vi.fn(async (command: LineWorkerCommand) => {
      sent.push(command);
      return { type: 'sendResult', ...binding, requestId: (command as { requestId: string }).requestId, status: 'sent', messageId: 'm', error: null } as Extract<LineWorkerEvent, { type: 'sendResult' }>;
    }),
  };
  const update: UpdateControl | undefined = options.update === null ? undefined : options.update
    ?? { run: vi.fn(async (_origin, report) => { await report({ kind: 'upToDate', current: '1.0.440' }); }), pendingNotice: () => null, clearNotice: async () => undefined };
  const service = new UpdateCommandService({ admins, accounts, workers, update, locale: 'zh-TW' });
  return { service, workers, admins, sent, update };
}
const textsOf = (sent: LineWorkerCommand[]) => sent.map((command) => {
  const text = (command as { text?: string }).text ?? '';
  expect(text.startsWith('[系統] ')).toBe(true);
  return text.slice('[系統] '.length);
});

describe('UpdateCommandService', () => {
  it('runs the update flow for the Primary Admin and replies once per step', async () => {
    const run = vi.fn(async (_origin, report) => {
      await report({ kind: 'found', version: '1.0.441', current: '1.0.440' });
      await report({ kind: 'waitingIdle', version: '1.0.441' });
    });
    const { service, sent } = setup({ update: { run, pendingNotice: () => null, clearNotice: async () => undefined } });
    expect(await service.classify(message(), ownMid)).toBe(true);
    expect(await service.handle(message({ text: '  /update ' }), ownMid, binding)).toBe(true);
    await service.settled();
    expect(run).toHaveBeenCalledWith({ accountId: 'account-a', chatId: 'admin-chat' }, expect.any(Function));
    expect(textsOf(sent)).toEqual([linePrompt('zh-TW', 'updateFound', { version: '1.0.441', current: '1.0.440' }), linePrompt('zh-TW', 'updateWaitingIdle')]);
    expect(sent[0]).toMatchObject({ type: 'sendText', chatType: 'direct', chatId: 'admin-chat' });
  });

  it('ignores other senders, other texts, groups and non-Agent accounts', async () => {
    const { service, sent, update } = setup();
    for (const envelope of [message({ senderId: 'other-mid' }), message({ text: '/更新 now' }), message({ text: '/Update' }),
      message({ chatType: 'group' }), message({ ingestion: { source: 'history', cursor: null } })]) {
      expect(await service.handle(envelope, ownMid, binding)).toBe(false);
    }
    expect(await setup({ productRole: 'PRIMARY_ADMIN' }).service.handle(message(), ownMid, binding)).toBe(false);
    expect(update!.run).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it('answers "development build" without an update control', async () => {
    const { service, sent } = setup({ update: null });
    expect(await service.handle(message(), ownMid, binding)).toBe(true);
    await service.settled();
    expect(textsOf(sent)).toEqual([linePrompt('zh-TW', 'updateDev')]);
  });

  it('starts one run per account at a time', async () => {
    let finish!: () => void;
    const run = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const { service } = setup({ update: { run, pendingNotice: () => null, clearNotice: async () => undefined } });
    await service.handle(message(), ownMid, binding);
    await service.handle(message({ messageId: 'message-2' }), ownMid, binding);
    expect(run).toHaveBeenCalledTimes(1);
    finish();
    await service.settled();
  });

  it('puts the stage and the real error code into the failure reply', async () => {
    const run = vi.fn(async (_origin, report) => { await report({ kind: 'failed', stage: 'download', error: Object.assign(new Error('x'), { code: 'ERR_CHECKSUM' }) }); });
    const { service, sent } = setup({ update: { run, pendingNotice: () => null, clearNotice: async () => undefined } });
    await service.handle(message(), ownMid, binding);
    await service.settled();
    expect(textsOf(sent)).toEqual([linePrompt('zh-TW', 'updateFailed', { stage: 'download', code: 'ERR_CHECKSUM' })]);
  });

  it('reads error codes from the error, its cause, a net error name or an HTTP status', () => {
    expect(updateErrorCode(Object.assign(new Error('x'), { code: 'ENOTFOUND' }))).toBe('ENOTFOUND');
    expect(updateErrorCode(new Error('x', { cause: { code: 'ECONNRESET' } }))).toBe('ECONNRESET');
    expect(updateErrorCode(new Error('net::ERR_NAME_NOT_RESOLVED'))).toBe('ERR_NAME_NOT_RESOLVED');
    expect(updateErrorCode(new Error('status 503'))).toBe('HTTP_503');
    expect(updateErrorCode(new Error('boom'))).toBe('UNKNOWN');
  });
});

describe('adminNoticeCoveredByCommand', () => {
  it('skips the admin notice only when the command reply went to the Primary Admin chat', () => {
    expect(adminNoticeCoveredByCommand('admin-chat', 'admin-chat')).toBe(true);
    expect(adminNoticeCoveredByCommand('other-chat', 'admin-chat')).toBe(false);
    expect(adminNoticeCoveredByCommand(null, 'admin-chat')).toBe(false);
  });
});
