import { createHash, randomUUID } from 'node:crypto';
import { safeErrorCode } from '@line-agent/contracts';
import type { InboundEnvelope, LineWorkerCommand, LineWorkerEvent, WorkerBinding } from '@line-agent/contracts';
import type { AccountRepository, AdminRepository } from '@line-agent/database';
import type { SystemErrorRow } from '../../desktop-protocol.js';
import type { Locale } from '../../locale.js';
import { buildLogExport, parseLogCommand, type LogCommand } from './log-export.js';
import { linePrompt, systemPrefixed } from './line-prompts.js';
import { stageManualMedia } from './manual-media-staging.js';
import { ManualSendNotStartedError } from './manual-send-errors.js';
import { gatewayFaultCode } from './send-failure.js';
import { AUDIT_ERROR_CODES, type AuditErrorCode, type OperationalAudit } from './operational-audit.js';
import type { SystemActivityRow } from './system-records.js';

type ActiveBinding = WorkerBinding & { mode: 'ACTIVE_CONTROL' };
type AnyBinding = WorkerBinding & { mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED' };
type SendResult = Extract<LineWorkerEvent, { type: 'sendResult' }>;
type MediaRequest = Pick<Extract<LineWorkerCommand, { type: 'sendMedia' }>,
  'accountId' | 'workerInstanceId' | 'controlEpoch' | 'chatType' | 'chatId' | 'requestId' | 'kind' | 'filePath' | 'fileName' | 'sizeBytes' | 'sha256'>;
type LogWorker = {
  binding(accountId: string): Promise<AnyBinding | null>;
  isCurrentActiveControlBinding(binding: WorkerBinding): boolean;
  send(command: LineWorkerCommand): Promise<SendResult>;
  sendMedia?(command: MediaRequest): Promise<SendResult>;
};

/** The rows of the two Settings > Records tabs (the same data as `listSystemActivity` and `listSystemErrors`). */
export type LogSource = { activity: readonly SystemActivityRow[]; errors: readonly SystemErrorRow[]; partial: boolean };

/** The place where an export failed. It goes into the reply and, mapped to a diagnostic stage, into the audit row. */
type LogStage = 'admission' | 'collect' | 'build' | 'stage' | 'send';
const DIAGNOSTIC_STAGE = { admission: 'admission', collect: 'read', build: 'prepare', stage: 'write', send: 'dispatch' } as const;
/** The audit diagnostic operation follows the stage: collecting and building read the database; the others belong to the media send. */
const DIAGNOSTIC_OPERATION = { admission: 'sendMedia', collect: 'database', build: 'database', stage: 'sendMedia', send: 'sendMedia' } as const;

const ERROR_CODE = /^[A-Z0-9_]{1,64}$/;

class LogExportFailure extends Error {
  constructor(readonly stage: LogStage, readonly code: string, readonly detail?: string) { super(code); }
}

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

/** The real code of a failure: the `code` of the error, or a message that is itself a code such as SYSTEM_ACTIVITY_UNAVAILABLE. */
function realCode(error: unknown): string {
  if (error instanceof LogExportFailure) return error.code;
  const code = safeErrorCode(error);
  if (code) return code;
  const message = typeof error === 'object' && error !== null ? (error as { message?: unknown }).message : undefined;
  return typeof message === 'string' && ERROR_CODE.test(message) ? message : 'UNKNOWN';
}

function auditCode(code: string): AuditErrorCode {
  return (AUDIT_ERROR_CODES as readonly string[]).includes(code) ? code as AuditErrorCode : 'UNKNOWN';
}

function failureOf(stage: LogStage, error: unknown): LogExportFailure {
  return error instanceof LogExportFailure ? error : new LogExportFailure(stage, realCode(error));
}

/**
 * The real code of a failed media send. A code in the error or message wins. A gateway rejection (ManualSendNotStartedError, for
 * example "Worker send queue is full (QUEUE_FULL)") keeps its reason through the gateway mapping of send-failure.ts.
 */
function sendErrorCode(error: unknown): string {
  if (error instanceof LogExportFailure) return error.code;
  const known = realCode(error);
  if (known !== 'UNKNOWN') return known;
  const fault = gatewayFaultCode(error);
  if (fault === 'queue_full' || fault === 'media_queue_full') return 'QUEUE_FULL';
  if (fault !== 'gateway_error') return fault.toUpperCase();
  return error instanceof ManualSendNotStartedError ? 'LINE_SEND_NOT_STARTED' : 'UNKNOWN';
}

/**
 * `/log N` in the Primary Admin's 1:1 chat with an AGENT account: send a text file with the rows of the last N minutes of the
 * two Settings > Records tabs (system errors and system activity), then one summary line.
 * The command goes to no Agent. The file goes only to the chat of the Primary Admin.
 */
export class LogCommandService {
  private readonly running = new Set<string>();
  /** Test seam: the runs that are still active. */
  private readonly runs = new Set<Promise<void>>();

  constructor(private readonly deps: {
    admins: Pick<AdminRepository, 'isPrimaryAdministrator'>;
    accounts: Pick<AccountRepository, 'getAccount' | 'getControlState' | 'resolveCapabilities'>;
    workers: LogWorker;
    /** Reads every row of the two tabs at or after `since`. It does not use the tab snapshot and has no 100-row limit. */
    collect: (since: Date) => Promise<LogSource>;
    appVersion: string;
    packaged: boolean;
    audit?: OperationalAudit | undefined;
    locale?: Locale | string;
    /** Test seam: where the file is staged. Defaults to the shared manual media staging. */
    stage?: typeof stageManualMedia;
    /** Test seam: the clock. */
    now?: () => Date;
  }) {}

  private command(envelope: InboundEnvelope, ownMid: string | null): LogCommand | null {
    if (envelope.kind !== 'text' || envelope.text === null || envelope.ingestion.source !== 'live'
      || envelope.chatType !== 'direct' || envelope.senderId === ownMid) return null;
    return parseLogCommand(envelope.text);
  }

  private async eligible(envelope: InboundEnvelope, ownMid: string | null): Promise<LogCommand | null> {
    const command = this.command(envelope, ownMid);
    if (command === null) return null;
    if (!await this.deps.admins.isPrimaryAdministrator(envelope.accountId, envelope.chatId, envelope.senderId)) return null;
    return (await this.deps.accounts.getAccount(envelope.accountId))?.productRole === 'AGENT' ? command : null;
  }

  async classify(envelope: InboundEnvelope, ownMid: string | null = null): Promise<boolean> {
    try { return await this.eligible(envelope, ownMid) !== null; } catch { return false; }
  }

  async handle(envelope: InboundEnvelope, ownMid: string | null = null, capturedBinding?: AnyBinding): Promise<boolean> {
    let command: LogCommand | null;
    try { command = await this.eligible(envelope, ownMid); } catch { return false; }
    if (command === null) return false;
    const accountId = envelope.accountId;
    // A second command while a run is active is ignored. The run in progress answers the Primary Admin.
    if (this.running.has(accountId)) return true;
    // The account is marked before the first await, so two commands that arrive together start one run.
    this.running.add(accountId);
    let binding: ActiveBinding | null = null;
    try { binding = await this.startBinding(accountId, capturedBinding); } catch { binding = null; }
    if (!binding) { this.running.delete(accountId); return true; }
    // The run is detached: it reads data and sends a file, so it must not hold the inbound queue of the account.
    const started = binding;
    const run: Promise<void> = this.run(envelope, command, started).catch(() => undefined)
      .finally(() => { this.running.delete(accountId); this.runs.delete(run); });
    this.runs.add(run);
    return true;
  }

  /** Test seam: resolves when every active run has ended. */
  async settled(): Promise<void> { while (this.runs.size > 0) await Promise.all([...this.runs]); }

  /** The binding that holds at the start, or null when the command must not run (no write permission or no current ACTIVE_CONTROL binding). */
  private async startBinding(accountId: string, capturedBinding?: AnyBinding): Promise<ActiveBinding | null> {
    if (!await this.canWriteLine(accountId)) return null;
    if (capturedBinding === undefined) return this.currentControlBinding(accountId);
    return complete(capturedBinding) && await this.bindingCurrent(capturedBinding) ? capturedBinding : null;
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

  /** The cause that failed while the write permission, the Primary Admin and the binding are checked, or null when all still hold. */
  private async admissionFailure(envelope: InboundEnvelope, binding: ActiveBinding): Promise<string | null> {
    if (!await this.canWriteLine(binding.accountId)) return 'WRITE_NOT_ALLOWED';
    if (!await this.deps.admins.isPrimaryAdministrator(envelope.accountId, envelope.chatId, envelope.senderId)) return 'NOT_PRIMARY_ADMIN';
    if (!await this.bindingCurrent(binding)) return 'ENROLLMENT_BINDING_CHANGED';
    return null;
  }

  /** True while the Primary Admin, the write permission and the binding still hold. */
  private async admitted(envelope: InboundEnvelope, binding: ActiveBinding): Promise<boolean> {
    return await this.admissionFailure(envelope, binding) === null;
  }

  private async run(envelope: InboundEnvelope, command: LogCommand, binding: ActiveBinding): Promise<void> {
    const accountId = envelope.accountId;
    const locale = this.deps.locale ?? 'en';
    if (command.kind === 'usage') {
      await this.sendText(envelope, binding, linePrompt(locale, 'logUsage'));
      return;
    }

    let correlationId: string | undefined;
    try { correlationId = this.deps.audit?.request('log_export', { initiator: 'user', accountId, reasonCode: 'operator_action' }); }
    catch { correlationId = undefined; }
    const finish = (phase: 'succeeded' | 'failed', failure?: LogExportFailure) => {
      try {
        if (!correlationId) return;
        this.deps.audit?.complete(correlationId, phase, failure === undefined ? {} : { errorCode: auditCode(failure.code),
          diagnostic: { operation: DIAGNOSTIC_OPERATION[failure.stage], stage: DIAGNOSTIC_STAGE[failure.stage], category: 'unknown', recovery: 'none',
            detail: `code:${failure.code}${failure.detail ? `:${failure.detail}` : ''}`.slice(0, 160) } });
      } catch { /* Audit is diagnostic only. */ }
    };

    try {
      const built = await this.build(command.minutes);
      await this.sendFile(envelope, binding, built.fileName, built.text);
      finish('succeeded');
      await this.sendText(envelope, binding, linePrompt(locale, 'logDone', { minutes: String(command.minutes),
        errors: String(built.errorRows), activity: String(built.activityRows), truncated: built.truncated ? '1' : '' }));
    } catch (error) {
      const failure = failureOf('send', error);
      finish('failed', failure);
      await this.sendText(envelope, binding, linePrompt(locale, 'logFailed', { stage: failure.stage, code: failure.code }));
    }
  }

  private async build(minutes: number): Promise<ReturnType<typeof buildLogExport>> {
    const now = (this.deps.now ?? (() => new Date()))();
    let source: LogSource;
    try { source = await this.deps.collect(new Date(now.getTime() - minutes * 60_000)); }
    catch (error) { throw failureOf('collect', error); }
    try {
      return buildLogExport({ errors: source.errors, activity: source.activity, partial: source.partial,
        now, minutes, appVersion: this.deps.appVersion, packaged: this.deps.packaged });
    } catch (error) { throw failureOf('build', error); }
  }

  /** Stages and sends the file. The staged file is always removed. */
  private async sendFile(envelope: InboundEnvelope, binding: ActiveBinding, fileName: string, text: string): Promise<void> {
    const sendMedia = this.deps.workers.sendMedia;
    if (!sendMedia) throw new LogExportFailure('send', 'SEND_MEDIA_UNAVAILABLE');
    let staged: Awaited<ReturnType<typeof stageManualMedia>> | undefined;
    try {
      const bytes = new Uint8Array(Buffer.from(text, 'utf8'));
      try { staged = await (this.deps.stage ?? stageManualMedia)([{ name: fileName, bytes }]); }
      catch (error) { throw failureOf('stage', error); }
      const item = staged.items[0];
      if (!item || item.kind !== 'file' || item.sha256 !== createHash('sha256').update(bytes).digest('hex')) {
        throw new LogExportFailure('stage', 'MANUAL_MEDIA_INVALID');
      }
      const denied = await this.admissionFailure(envelope, binding);
      if (denied !== null) throw new LogExportFailure('admission', denied);
      const requestId = randomUUID();
      let result: SendResult;
      try {
        result = await sendMedia.call(this.deps.workers, { accountId: binding.accountId, workerInstanceId: binding.workerInstanceId,
          controlEpoch: binding.controlEpoch, chatType: 'direct', chatId: envelope.chatId, requestId, kind: 'file',
          filePath: item.filePath, fileName: item.fileName, sizeBytes: item.sizeBytes, sha256: item.sha256 });
      } catch (error) { throw new LogExportFailure('send', sendErrorCode(error)); }
      if (!matchesResult(result, binding) || result.requestId !== requestId) throw new LogExportFailure('send', 'UNKNOWN');
      if (result.status !== 'sent') {
        // `detail` of the sendResult contract (worker-v2) is a bounded string slug (SendDetailSchema), never an object.
        const code = typeof result.error === 'string' && ERROR_CODE.test(result.error) ? result.error
          : result.status === 'unknown' ? 'TRANSPORT_OUTCOME_UNKNOWN' : 'UNKNOWN';
        throw new LogExportFailure('send', code, typeof result.detail === 'string' ? result.detail : undefined);
      }
    } finally { await staged?.cleanup().catch(() => undefined); }
  }

  private async sendText(envelope: InboundEnvelope, binding: ActiveBinding, text: string): Promise<void> {
    try {
      if (!await this.admitted(envelope, binding)) return;
      await this.deps.workers.send({ type: 'sendText', ...workerFields(binding), chatType: 'direct', chatId: envelope.chatId,
        requestId: randomUUID(), text: systemPrefixed(this.deps.locale ?? 'en', text), replyToMessageId: null });
    } catch { /* The reply is best effort. */ }
  }
}
