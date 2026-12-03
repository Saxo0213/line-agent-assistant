import { randomUUID } from 'node:crypto';
import type { InboundEnvelope, LineWorkerCommand, LineWorkerEvent, WorkerBinding } from '@line-agent/contracts';
import type { AccountRepository, AdminRepository } from '@line-agent/database';
import type { Locale } from '../../locale.js';
import { linePrompt, systemPrefixed } from './line-prompts.js';
import type { UpdateCommandOrigin, UpdateCommandStep, UpdateLineNotice } from './update-check-service.js';

type ActiveBinding = WorkerBinding & { mode: 'ACTIVE_CONTROL' };
type AnyBinding = WorkerBinding & { mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED' };
type SendResult = Extract<LineWorkerEvent, { type: 'sendResult' }>;
type UpdateWorker = {
  binding(accountId: string): Promise<AnyBinding | null>;
  isCurrentActiveControlBinding(binding: WorkerBinding): boolean;
  send(command: LineWorkerCommand): Promise<SendResult>;
};

/** The slice of the update service that the `/更新` command uses. Main provides it; tests and development builds may leave it out. */
export type UpdateControl = {
  /** Runs check, download and install. Each step goes to `report`. Resolves when the flow ends or waits for idle. */
  run(origin: UpdateCommandOrigin, report: (step: UpdateCommandStep) => Promise<void>): Promise<void>;
  /** The "updated" reply that the command still owes after a restart, or null. */
  pendingNotice(): UpdateLineNotice | null;
  clearNotice(): Promise<void>;
  /** The finished update that the Primary Admin has not been told about, or null. */
  pendingAdminNotice?(): { version: string } | null;
  clearAdminNotice?(): Promise<void>;
};

/** True when the `/更新` "updated" reply already went to the Primary Admin chat, so the admin notice would repeat it. */
export function adminNoticeCoveredByCommand(commandReplyChatId: string | null, adminChatId: string): boolean {
  return commandReplyChatId !== null && commandReplyChatId === adminChatId;
}

const ERROR_CODE =/^[A-Z0-9_]{1,64}$/;

function complete(binding: AnyBinding | null): binding is ActiveBinding {
  return !!binding && binding.mode === 'ACTIVE_CONTROL' && typeof binding.transportOwnerId === 'string'
    && typeof binding.transportGeneration === 'number' && typeof binding.writeGrantVersion === 'number';
}

function workerFields(binding: ActiveBinding): WorkerBinding {
  return { accountId: binding.accountId, workerInstanceId: binding.workerInstanceId,
    controlEpoch: binding.controlEpoch, transportOwnerId: binding.transportOwnerId,
    transportGeneration: binding.transportGeneration, writeGrantVersion: binding.writeGrantVersion };
}

/** True for the exact command text `/更新` or `/update` (outer spaces ignored) in a live direct message from another person. */
function isUpdateCommand(envelope: InboundEnvelope, ownMid: string | null): boolean {
  if (envelope.kind !== 'text' || envelope.text === null || envelope.ingestion.source !== 'live'
    || envelope.chatType !== 'direct' || envelope.senderId === ownMid) return false;
  const text = envelope.text.trim();
  return text === '/更新' || text === '/update';
}

/**
 * The real error code of an update failure. The order is: `code` of the error, `code` of its cause,
 * the `net::ERR_*` name in the message, an HTTP status in the message, then UNKNOWN.
 */
export function updateErrorCode(error: unknown): string {
  const read = (value: unknown): string | null => {
    if (typeof value !== 'object' || value === null) return null;
    const { code, cause, message } = value as { code?: unknown; cause?: unknown; message?: unknown };
    if (typeof code === 'string' && ERROR_CODE.test(code)) return code;
    const fromCause = read(cause);
    if (fromCause) return fromCause;
    if (typeof message === 'string') {
      const net = /net::(ERR_[A-Z0-9_]{1,56})/.exec(message);
      if (net) return net[1]!;
      const status = /^status (\d{3})$/.exec(message);
      if (status) return `HTTP_${status[1]}`;
    }
    return null;
  };
  return read(error) ?? 'UNKNOWN';
}

/**
 * `/更新` in the Primary Admin's 1:1 chat with an AGENT account: check for a new version, download and install it.
 * The update service does the work; this class checks who sent the command and turns each step into one reply.
 * The flow runs detached because a download takes minutes and must not block message ingest.
 */
export class UpdateCommandService {
  private readonly running = new Set<string>();
  /** Test seam: the runs that are still active. */
  private readonly runs = new Set<Promise<void>>();

  constructor(private readonly deps: {
    admins: Pick<AdminRepository, 'isPrimaryAdministrator'>;
    accounts: Pick<AccountRepository, 'getAccount' | 'getControlState' | 'resolveCapabilities'>;
    workers: UpdateWorker;
    /** Absent in tests and development builds: the command answers "development build". */
    update?: UpdateControl | undefined;
    locale?: Locale | string;
  }) {}

  private async eligible(envelope: InboundEnvelope, ownMid: string | null): Promise<boolean> {
    if (!isUpdateCommand(envelope, ownMid)) return false;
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
    if (capturedBinding !== undefined && !(complete(capturedBinding) && await this.bindingCurrent(capturedBinding))) return true;
    this.running.add(accountId);
    const run = this.run(envelope).catch(() => undefined).finally(() => { this.running.delete(accountId); this.runs.delete(run); });
    this.runs.add(run);
    return true;
  }

  /** Test seam: resolves when every active run has ended. */
  async settled(): Promise<void> { while (this.runs.size > 0) await Promise.all([...this.runs]); }

  private async canWriteLine(accountId: string): Promise<boolean> {
    return (await this.deps.accounts.resolveCapabilities(accountId))?.canWriteLine === true;
  }

  private async bindingCurrent(binding: ActiveBinding): Promise<boolean> {
    const control = await this.deps.accounts.getControlState();
    return control.activeAccountId === binding.accountId && control.controlEpoch === binding.controlEpoch
      && this.deps.workers.isCurrentActiveControlBinding(binding);
  }

  /** The binding that holds now. A step can come minutes after the command, so each reply looks it up again. */
  private async currentControlBinding(accountId: string): Promise<ActiveBinding | null> {
    const [control, binding] = await Promise.all([this.deps.accounts.getControlState(), this.deps.workers.binding(accountId)]);
    if (!complete(binding) || control.activeAccountId !== accountId || control.controlEpoch !== binding.controlEpoch
      || !this.deps.workers.isCurrentActiveControlBinding(binding)) return null;
    return binding;
  }

  private text(step: UpdateCommandStep): string {
    const locale = this.deps.locale ?? 'en';
    switch (step.kind) {
      case 'dev': return linePrompt(locale, 'updateDev');
      case 'upToDate': return linePrompt(locale, 'updateUpToDate', { current: step.current });
      case 'checking': return linePrompt(locale, 'updateChecking');
      case 'downloading': return linePrompt(locale, 'updateDownloading', { version: step.version ?? '', percent: String(step.percent) });
      case 'waitingInstall': return linePrompt(locale, 'updateWaitingInstall', { version: step.version ?? '' });
      case 'installRunning': return linePrompt(locale, 'updateInstallRunning', { version: step.version ?? '' });
      case 'found': return linePrompt(locale, 'updateFound', { version: step.version, current: step.current });
      case 'installing': return linePrompt(locale, 'updateInstalling', { version: step.version });
      case 'waitingIdle': return linePrompt(locale, 'updateWaitingIdle');
      case 'failed': return linePrompt(locale, 'updateFailed', { stage: step.stage, code: updateErrorCode(step.error) });
    }
  }

  private async run(envelope: InboundEnvelope): Promise<void> {
    const accountId = envelope.accountId;
    if (!await this.canWriteLine(accountId)) return;
    const report = async (step: UpdateCommandStep): Promise<void> => {
      await this.sendText(envelope, this.text(step));
    };
    const update = this.deps.update;
    if (!update) { await report({ kind: 'dev' }); return; }
    await update.run({ accountId, chatId: envelope.chatId }, report);
  }

  private async sendText(envelope: InboundEnvelope, text: string): Promise<void> {
    try {
      const binding = await this.currentControlBinding(envelope.accountId);
      if (!binding) return;
      if (!await this.canWriteLine(binding.accountId)
        || !await this.deps.admins.isPrimaryAdministrator(envelope.accountId, envelope.chatId, envelope.senderId)
        || !await this.bindingCurrent(binding)) return;
      await this.deps.workers.send({ type: 'sendText', ...workerFields(binding), chatType: 'direct', chatId: envelope.chatId,
        requestId: randomUUID(), text: systemPrefixed(this.deps.locale ?? 'en', text), replyToMessageId: null });
    } catch { /* The reply is best effort. */ }
  }
}
