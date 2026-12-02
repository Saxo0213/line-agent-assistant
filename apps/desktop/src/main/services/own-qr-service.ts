import { createHash, randomUUID } from 'node:crypto';
import { toBuffer } from 'qrcode';
import type { InboundEnvelope, LineWorkerCommand, LineWorkerEvent, WorkerBinding } from '@line-agent/contracts';
import type { AccountRepository, AdminRepository } from '@line-agent/database';
import { AUDIT_ERROR_CODES, type AuditErrorCode, type OperationalAudit } from './operational-audit.js';
import type { Locale } from '../../locale.js';
import { linePrompt, systemPrefixed } from './line-prompts.js';
import { stageManualMedia } from './manual-media-staging.js';

type ActiveBinding = WorkerBinding & { mode: 'ACTIVE_CONTROL' };
type AnyBinding = WorkerBinding & { mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED' };
type SendResult = Extract<LineWorkerEvent, { type: 'sendResult' }>;
type MediaRequest = Pick<Extract<LineWorkerCommand, { type: 'sendMedia' }>,
  'accountId' | 'workerInstanceId' | 'controlEpoch' | 'chatType' | 'chatId' | 'requestId' | 'kind' | 'filePath' | 'fileName' | 'sizeBytes' | 'sha256'>;
type OwnQrWorker = {
  binding(accountId: string): Promise<AnyBinding | null>;
  isCurrentActiveControlBinding(binding: WorkerBinding): boolean;
  send(command: LineWorkerCommand): Promise<SendResult>;
  generateOwnTicket?(command: Extract<LineWorkerCommand, { type: 'generateOwnTicket' }>): Promise<Extract<LineWorkerEvent, { type: 'ownTicketResult' }>>;
  sendMedia?(command: MediaRequest): Promise<SendResult>;
};

const TICKET_URL_PREFIX = 'https://line.me/ti/p/';
const ERROR_CODE = /^[A-Z0-9_]{1,64}$/;

function complete(binding: AnyBinding | null): binding is ActiveBinding {
  return !!binding && binding.mode === 'ACTIVE_CONTROL' && typeof binding.transportOwnerId === 'string'
    && typeof binding.transportGeneration === 'number' && typeof binding.writeGrantVersion === 'number';
}

function workerFields(binding: ActiveBinding): WorkerBinding {
  return { accountId: binding.accountId, workerInstanceId: binding.workerInstanceId,
    controlEpoch: binding.controlEpoch, transportOwnerId: binding.transportOwnerId,
    transportGeneration: binding.transportGeneration, writeGrantVersion: binding.writeGrantVersion };
}

function matchesResult(result: { accountId: string; workerInstanceId: string; controlEpoch: number;
  transportOwnerId?: string | undefined; transportGeneration?: number | undefined; writeGrantVersion?: number | undefined }, binding: ActiveBinding): boolean {
  return result.accountId === binding.accountId && result.workerInstanceId === binding.workerInstanceId
    && result.controlEpoch === binding.controlEpoch && result.transportOwnerId === binding.transportOwnerId
    && result.transportGeneration === binding.transportGeneration && result.writeGrantVersion === binding.writeGrantVersion;
}

type QrMode = 'reuse' | 'renew';

function ownQrMode(envelope: InboundEnvelope, ownMid: string | null): QrMode | null {
  if (envelope.kind !== 'text' || envelope.text === null || envelope.ingestion.source !== 'live'
    || envelope.chatType !== 'direct' || envelope.senderId === ownMid) return null;
  const text = envelope.text.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');
  if (text === '/qr') return 'reuse';
  if (text === '/qr 更新') return 'renew';
  return null;
}

function safeCode(code: string | null | undefined): string {
  return typeof code === 'string' && ERROR_CODE.test(code) ? code : 'UNKNOWN';
}

function auditCode(code: string): AuditErrorCode {
  return (AUDIT_ERROR_CODES as readonly string[]).includes(code) ? code as AuditErrorCode : 'UNKNOWN';
}

/**
 * `/qr` in the Primary Admin's 1:1 chat with an AGENT account: send the QR image and the link of the add-friend ticket.
 * REUSE (`/qr`): use the ticket stored for the account.
 * It makes no server call. When no stored ticket exists, it makes a new ticket like RENEW.
 * RENEW (`/qr 更新`): always make a new ticket and store it. The earlier ticket stops working.
 * The ticket id and the link go only into the LINE messages to the Primary Admin and into the ticket store.
 * They never go into audit or diagnostics.
 */
export class OwnQrService {
  private readonly running = new Set<string>();

  constructor(private readonly deps: {
    admins: Pick<AdminRepository, 'isPrimaryAdministrator'>;
    accounts: Pick<AccountRepository, 'getAccount' | 'getControlState' | 'resolveCapabilities'>;
    workers: OwnQrWorker;
    audit?: OperationalAudit | undefined;
    locale?: Locale | string;
    /** Test seam: where the PNG is staged. Defaults to the shared manual media staging. */
    stage?: typeof stageManualMedia;
    /** Test seam: the PNG renderer. Defaults to the `qrcode` package. */
    renderQr?: (url: string) => Promise<Buffer>;
    /** Where the ticket of each account is kept for reuse. */
    ticketStore?: {
      get(accountId: string): Promise<string | null>;
      set(accountId: string, ticketId: string): Promise<void>;
    } | undefined;
  }) {}

  private async eligible(envelope: InboundEnvelope, ownMid: string | null): Promise<boolean> {
    if (ownQrMode(envelope, ownMid) === null) return false;
    if (!await this.deps.admins.isPrimaryAdministrator(envelope.accountId, envelope.chatId, envelope.senderId)) return false;
    return (await this.deps.accounts.getAccount(envelope.accountId))?.productRole === 'AGENT';
  }

  async classify(envelope: InboundEnvelope, ownMid: string | null = null): Promise<boolean> {
    try { return await this.eligible(envelope, ownMid); } catch { return false; }
  }

  async handle(envelope: InboundEnvelope, ownMid: string | null = null, capturedBinding?: AnyBinding): Promise<boolean> {
    try { if (!await this.eligible(envelope, ownMid)) return false; } catch { return false; }
    const accountId = envelope.accountId;
    // A second command while a run is active is ignored. The run in progress answers the Primary Admin.
    if (this.running.has(accountId)) return true;
    this.running.add(accountId);
    try { await this.run(envelope, ownMid, ownQrMode(envelope, ownMid) ?? 'reuse', capturedBinding); }
    catch { /* The run reports its own failures. */ }
    finally { this.running.delete(accountId); }
    return true;
  }

  private async canWriteLine(accountId: string): Promise<boolean> {
    return (await this.deps.accounts.resolveCapabilities(accountId))?.canWriteLine === true;
  }

  private async bindingCurrent(binding: ActiveBinding): Promise<boolean> {
    const control = await this.deps.accounts.getControlState();
    return control.activeAccountId === binding.accountId && control.controlEpoch === binding.controlEpoch
      && this.deps.workers.isCurrentActiveControlBinding(binding);
  }

  private async currentControlBinding(accountId: string): Promise<ActiveBinding | null> {
    const [control, binding] = await Promise.all([this.deps.accounts.getControlState(), this.deps.workers.binding(accountId)]);
    if (!complete(binding) || control.activeAccountId !== accountId || control.controlEpoch !== binding.controlEpoch
      || !this.deps.workers.isCurrentActiveControlBinding(binding)) return null;
    return binding;
  }

  /** True while the Primary Admin, the write permission and the binding still hold. */
  private async admitted(envelope: InboundEnvelope, binding: ActiveBinding): Promise<boolean> {
    return await this.canWriteLine(binding.accountId)
      && await this.deps.admins.isPrimaryAdministrator(envelope.accountId, envelope.chatId, envelope.senderId)
      && await this.bindingCurrent(binding);
  }

  /** The stored ticket id of the account, or null. A store failure means no stored ticket. */
  private async storedTicket(accountId: string): Promise<string | null> {
    if (!this.deps.ticketStore) return null;
    try { return await this.deps.ticketStore.get(accountId); }
    catch { return null; }
  }

  private async run(envelope: InboundEnvelope, ownMid: string | null, mode: QrMode, capturedBinding?: AnyBinding): Promise<void> {
    const accountId = envelope.accountId;
    if (!await this.canWriteLine(accountId)) return;
    const binding = capturedBinding === undefined ? await this.currentControlBinding(accountId)
      : complete(capturedBinding) && await this.bindingCurrent(capturedBinding) ? capturedBinding : null;
    if (!binding) return;
    const locale = this.deps.locale ?? 'en';

    const storedId = mode === 'reuse' ? await this.storedTicket(accountId) : null;
    if (storedId !== null) {
      // No server call and no audit row: the stored ticket is sent again.
      const imageSent = await this.sendImage(envelope, binding, `${TICKET_URL_PREFIX}${storedId}`);
      await this.sendText(envelope, binding, linePrompt(locale, imageSent ? 'ownQrCurrent' : 'ownQrCurrentNoImage', { text: `${TICKET_URL_PREFIX}${storedId}` }));
      return;
    }

    let correlationId: string | undefined;
    try { correlationId = this.deps.audit?.request('friend_add_attempt', { initiator: 'user', accountId, reasonCode: 'operator_action' }); }
    catch { correlationId = undefined; }
    // On failure the audit row keeps the mapped error code and the real code in the diagnostic detail. The code passed `safeCode`.
    const finish = (phase: 'succeeded' | 'failed', realCode?: string) => {
      try {
        if (!correlationId) return;
        this.deps.audit?.complete(correlationId, phase, realCode === undefined ? {} : { errorCode: auditCode(realCode),
          diagnostic: { operation: 'addFriendByMid', stage: 'response', category: 'unknown', recovery: 'none', detail: `code:${realCode}` } });
      } catch { /* Audit is diagnostic only. */ }
    };

    const generated = await this.generate(envelope, binding);
    if (generated.status !== 'ok') {
      finish('failed', generated.code);
      await this.sendText(envelope, binding, linePrompt(locale, 'ownQrFailed', { code: generated.code }));
      return;
    }
    if (this.deps.ticketStore) {
      try { await this.deps.ticketStore.set(accountId, generated.ticketId); }
      catch { /* The reply does not depend on the store. */ }
    }
    const url = `${TICKET_URL_PREFIX}${generated.ticketId}`;
    const imageSent = await this.sendImage(envelope, binding, url);
    finish('succeeded');
    await this.sendText(envelope, binding, linePrompt(locale, imageSent ? 'ownQrSuccess' : 'ownQrSuccessNoImage', { text: url }));
  }

  private async generate(envelope: InboundEnvelope, binding: ActiveBinding):
    Promise<{ status: 'ok'; ticketId: string } | { status: 'failed'; code: string }> {
    const generate = this.deps.workers.generateOwnTicket;
    if (!generate) return { status: 'failed', code: 'UNKNOWN' };
    try {
      if (!await this.admitted(envelope, binding)) return { status: 'failed', code: 'ENROLLMENT_BINDING_CHANGED' };
      const requestId = randomUUID();
      const result = await generate.call(this.deps.workers, { type: 'generateOwnTicket', ...workerFields(binding), requestId });
      if (!matchesResult(result, binding) || result.requestId !== requestId) return { status: 'failed', code: 'UNKNOWN' };
      if (result.status === 'ok' && typeof result.ticketId === 'string') return { status: 'ok', ticketId: result.ticketId };
      return { status: 'failed', code: safeCode(result.error) };
    } catch { return { status: 'failed', code: 'UNKNOWN' }; }
  }

  /** Renders, stages and sends the PNG. Returns false on any failure; the staged file is always removed. */
  private async sendImage(envelope: InboundEnvelope, binding: ActiveBinding, url: string): Promise<boolean> {
    const sendMedia = this.deps.workers.sendMedia;
    if (!sendMedia) return false;
    let staged: Awaited<ReturnType<typeof stageManualMedia>> | undefined;
    try {
      const png = await (this.deps.renderQr
        ? this.deps.renderQr(url)
        : toBuffer(url, { type: 'png', width: 512, margin: 2, errorCorrectionLevel: 'M' }));
      staged = await (this.deps.stage ?? stageManualMedia)([{ name: 'line-qr.png', bytes: new Uint8Array(png) }]);
      const item = staged.items[0];
      if (!item || item.kind !== 'image' || item.sha256 !== createHash('sha256').update(png).digest('hex')) return false;
      if (!await this.admitted(envelope, binding)) return false;
      const requestId = randomUUID();
      const result = await sendMedia.call(this.deps.workers, { accountId: binding.accountId, workerInstanceId: binding.workerInstanceId,
        controlEpoch: binding.controlEpoch, chatType: 'direct', chatId: envelope.chatId, requestId, kind: 'image',
        filePath: item.filePath, fileName: item.fileName, sizeBytes: item.sizeBytes, sha256: item.sha256 });
      return matchesResult(result, binding) && result.requestId === requestId && result.status === 'sent';
    } catch { return false; }
    finally { await staged?.cleanup().catch(() => undefined); }
  }

  private async sendText(envelope: InboundEnvelope, binding: ActiveBinding, text: string): Promise<void> {
    try {
      if (!await this.admitted(envelope, binding)) return;
      await this.deps.workers.send({ type: 'sendText', ...workerFields(binding), chatType: 'direct', chatId: envelope.chatId,
        requestId: randomUUID(), text: systemPrefixed(this.deps.locale ?? 'en', text), replyToMessageId: null });
    } catch { /* The reply is best effort. */ }
  }
}
