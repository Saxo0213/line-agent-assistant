import { randomUUID } from 'node:crypto';
import { diagnosticFailure } from '@line-agent/contracts';
import type { InboundEnvelope, LineWorkerCommand, LineWorkerEvent, WorkerBinding } from '@line-agent/contracts';
import type { AccountRepository, AdminRepository } from '@line-agent/database';
import type { Locale } from '../../locale.js';
import { linePrompt, systemPrefixed, type LinePromptKey } from './line-prompts.js';
import type { OperationalAudit } from './operational-audit.js';
import { PENDING_TTL_MS, isConfirmation } from './permission-command.js';

type ActiveBinding = WorkerBinding & { mode: 'ACTIVE_CONTROL' };
type AnyBinding = WorkerBinding & { mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED' };
type SendResult = Extract<LineWorkerEvent, { type: 'sendResult' }>;
type RestartWorker = {
  binding(accountId: string): Promise<AnyBinding | null>;
  isCurrentActiveControlBinding(binding: WorkerBinding): boolean;
  send(command: LineWorkerCommand): Promise<SendResult>;
};

/** The chat that is owed the "restarted" reply after the restart. */
export type RestartNotice = { accountId: string; chatId: string };

/** The slice of the desktop that the `/restart` command uses. Main provides it; tests and builds without it leave it out. */
export type RestartControl = {
  /** True when no Agent job is queued or running and no LINE send is pending. */
  isIdle(): Promise<boolean>;
  /** Asks the desktop lifecycle for a restart that waits for idle (`request('restart', { whenIdle: true })`). */
  request(): Promise<void>;
  /** The notice that the previous process saved and this process read at start, or null. A notice saved in this process is never returned. */
  pendingNotice(): RestartNotice | null;
  /** Saves the notice for the next start. The command calls it before `request`. */
  saveNotice(notice: RestartNotice): Promise<void>;
  /** Clears the notice that `pendingNotice` returned. It keeps a notice saved in this process. */
  clearNotice(): Promise<void>;
  /** Removes the notice saved in this process (the restart request failed). */
  discardNotice(): Promise<void>;
};

function complete(binding: AnyBinding | null): binding is ActiveBinding {
  return !!binding && binding.mode === 'ACTIVE_CONTROL' && typeof binding.transportOwnerId === 'string'
    && typeof binding.transportGeneration === 'number' && typeof binding.writeGrantVersion === 'number';
}

function workerFields(binding: ActiveBinding): WorkerBinding {
  return { accountId: binding.accountId, workerInstanceId: binding.workerInstanceId,
    controlEpoch: binding.controlEpoch, transportOwnerId: binding.transportOwnerId,
    transportGeneration: binding.transportGeneration, writeGrantVersion: binding.writeGrantVersion };
}

/**
 * `command`: the command text. `reply`: the first next text of a question (the service claims it).
 * `cancel`: the first next text starts with `/`; the question ends, but the other command runs as usual.
 * `none`: not for this service.
 */
type Role = 'command' | 'reply' | 'cancel' | 'none';
const ROLE_LIMIT = 512;
/** An open question. `ask` creates it after the question is sent. `classify` may set `reservedBy` (the message id of the first next text). */
type Pending = { id: number; expiresAt: number; commandAt: number; reservedBy?: string; reservedAt?: number };
/** A reservation by one message blocks the other texts for this long. */
const RESERVATION_TTL_MS = 30_000;

/** True for the exact text `/restart` or `/重啟` (outer spaces ignored). */
function isRestartCommandText(text: string): boolean {
  const value = text.trim();
  return value === '/restart' || value === '/重啟';
}

/**
 * `/restart` in the Primary Admin's 1:1 chat with an AGENT account: ask for a confirmation, then restart the app
 * through the desktop lifecycle (the wait for idle, the shutdown and the relaunch belong to the lifecycle).
 * The next text of the same sender in the same chat answers the question; this class claims it, so it never reaches the Agent.
 */
export class RestartCommandService {
  /** Open questions that wait for their first next text: key is account, chat and sender. Only `ask` creates an entry. */
  private readonly pending = new Map<string, Pending>();
  private nextPendingId = 1;
  /**
   * The role of each message. `classify` decides it and overwrites the entry on each call; `handle` only reads and removes it.
   * `classify` changes no question except the reservation. Entries are pruned by age and count.
   */
  private readonly roles = new Map<string, { role: Role; at: number; pendingId?: number }>();
  /** Accounts whose restart is confirmed and not done yet. */
  private readonly waiting = new Set<string>();

  constructor(private readonly deps: {
    admins: Pick<AdminRepository, 'isPrimaryAdministrator'>;
    accounts: Pick<AccountRepository, 'getAccount' | 'getControlState' | 'resolveCapabilities'>;
    workers: RestartWorker;
    /** Absent in tests: the command is then not handled. */
    restart?: RestartControl | undefined;
    audit?: OperationalAudit | undefined;
    locale?: Locale | string;
    now?: () => number;
  }) {}

  private now(): number { return (this.deps.now ?? Date.now)(); }

  private keyOf(envelope: InboundEnvelope): string { return `${envelope.accountId}\0${envelope.chatId}\0${envelope.senderId}`; }

  private roleKey(envelope: InboundEnvelope): string { return `${envelope.accountId}\0${envelope.messageId}`; }

  /**
   * The role of the message, decided from the current state. Each call overwrites the cached role of the message.
   * It changes no question except the reservation of the first next text.
   */
  private async roleOf(envelope: InboundEnvelope, ownMid: string | null): Promise<Role> {
    const { role, pendingId } = await this.decide(envelope, ownMid);
    const now = this.now();
    const roleKey = this.roleKey(envelope);
    this.roles.delete(roleKey);
    for (const [key, entry] of this.roles) if (now - entry.at > PENDING_TTL_MS) this.roles.delete(key);
    while (this.roles.size >= ROLE_LIMIT) this.roles.delete(this.roles.keys().next().value!);
    this.roles.set(roleKey, pendingId === undefined ? { role, at: now } : { role, at: now, pendingId });
    return role;
  }

  private async decide(envelope: InboundEnvelope, ownMid: string | null): Promise<{ role: Role; pendingId?: number }> {
    if (!this.deps.restart) return { role: 'none' };
    if (envelope.kind !== 'text' || envelope.text === null || envelope.ingestion.source !== 'live'
      || envelope.chatType !== 'direct' || envelope.senderId === ownMid) return { role: 'none' };
    if (!await this.deps.admins.isPrimaryAdministrator(envelope.accountId, envelope.chatId, envelope.senderId)) return { role: 'none' };
    if ((await this.deps.accounts.getAccount(envelope.accountId))?.productRole !== 'AGENT') return { role: 'none' };
    if (isRestartCommandText(envelope.text)) return { role: 'command' };
    const entry = this.pending.get(this.keyOf(envelope));
    if (!entry || entry.expiresAt <= this.now()) return { role: 'none' };
    // A reply must be later than the command. An old text that LINE delivers again is not a reply.
    const at = Date.parse(envelope.occurredAt);
    if (Number.isNaN(at) || at <= entry.commandAt) return { role: 'none' };
    // A reservation by another message blocks only for `RESERVATION_TTL_MS`: a text that is never admitted must not block the question.
    if (entry.reservedBy !== undefined && entry.reservedBy !== envelope.messageId
      && entry.reservedAt !== undefined && this.now() - entry.reservedAt <= RESERVATION_TTL_MS) return { role: 'none' };
    // The same message keeps its `reservedAt`: a duplicate does not extend the limit.
    if (entry.reservedBy !== envelope.messageId) { entry.reservedBy = envelope.messageId; entry.reservedAt = this.now(); }
    if (envelope.text.trim().startsWith('/')) return { role: 'cancel', pendingId: entry.id };
    return { role: 'reply', pendingId: entry.id };
  }

  async classify(envelope: InboundEnvelope, ownMid: string | null = null): Promise<boolean> {
    try { const role = await this.roleOf(envelope, ownMid); return role === 'command' || role === 'reply'; } catch { return false; }
  }

  /** Runs only for an admitted message. It reads the role that `classify` cached and never decides again. */
  async handle(envelope: InboundEnvelope, _ownMid: string | null = null, capturedBinding?: AnyBinding): Promise<boolean> {
    const roleKey = this.roleKey(envelope);
    const cached = this.roles.get(roleKey);
    this.roles.delete(roleKey);
    const role: Role = cached?.role ?? 'none';
    if (role === 'none') return false;
    // `cancel` is never claimed: the other command runs as usual.
    const claimed = role !== 'cancel';
    try {
      if (role !== 'command') {
        // The question must still be the one that `classify` saw. The question ends here.
        const key = this.keyOf(envelope);
        const entry = this.pending.get(key);
        if (!entry || entry.id !== cached?.pendingId || entry.expiresAt <= this.now()) return claimed;
        this.pending.delete(key);
      }
      if (capturedBinding !== undefined && !(complete(capturedBinding) && await this.bindingCurrent(capturedBinding))) return claimed;
      if (role === 'command') await this.ask(envelope);
      else if (role === 'cancel') await this.sendText(envelope, 'restartCancelled');
      else await this.answer(envelope);
    } catch { /* The reply is best effort. */ }
    return claimed;
  }

  private async idle(): Promise<boolean> {
    try { return await this.deps.restart!.isIdle(); } catch { return true; }
  }

  private async ask(envelope: InboundEnvelope): Promise<void> {
    const accountId = envelope.accountId;
    const key = this.keyOf(envelope);
    const commandAt = Date.parse(envelope.occurredAt);
    if (Number.isNaN(commandAt)) return;
    // The question exists only after its reply is sent. A repeat command replaces an open question.
    if (!await this.canWriteLine(accountId)) return;
    if (this.waiting.has(accountId)) { await this.sendText(envelope, 'restartAlready'); return; }
    const busy = !await this.idle();
    const sent = await this.sendText(envelope, 'restartAsk', busy ? 'restartBusyLine' : undefined);
    if (sent) this.pending.set(key, { id: this.nextPendingId++, expiresAt: this.now() + PENDING_TTL_MS, commandAt });
  }

  private async answer(envelope: InboundEnvelope): Promise<void> {
    const control = this.deps.restart!;
    const accountId = envelope.accountId;
    if (!isConfirmation((envelope.text ?? '').trim())) { await this.sendText(envelope, 'restartCancelled'); return; }
    if (this.waiting.has(accountId)) { await this.sendText(envelope, 'restartAlready'); return; }
    this.waiting.add(accountId);
    try { this.deps.audit?.request('restart_command', { initiator: 'user', accountId, reasonCode: 'operator_action' }); }
    catch { /* Audit is diagnostic only. */ }
    const busy = !await this.idle();
    await this.sendText(envelope, busy ? 'restartConfirmedBusy' : 'restartConfirmed');
    // The notice is saved before the restart is requested.
    // A failed save does not block the restart. It writes one audit failure.
    try { await control.saveNotice({ accountId, chatId: envelope.chatId }); }
    catch (error) {
      try { this.deps.audit?.failure(diagnosticFailure('shutdown', 'persist', error), { initiator: 'user', accountId, reasonCode: 'operator_action' }, 'UNKNOWN', 'restart_command'); }
      catch { /* Audit is diagnostic only. */ }
    }
    // main.ts makes `request` never settle when the relaunch is scheduled or the exit has started.
    // If `request` settles, the restart did not happen.
    void Promise.resolve().then(() => control.request()).then(() => undefined, () => undefined).then(async () => {
      this.waiting.delete(accountId);
      try { await control.discardNotice(); } catch { /* Nothing more to do. */ }
      try { this.deps.audit?.failure(diagnosticFailure('shutdown', 'execute'), { initiator: 'user', accountId, reasonCode: 'operator_action' }, 'UNKNOWN', 'restart_command'); }
      catch { /* Audit is diagnostic only. */ }
    });
  }

  private async canWriteLine(accountId: string): Promise<boolean> {
    return (await this.deps.accounts.resolveCapabilities(accountId))?.canWriteLine === true;
  }

  private async bindingCurrent(binding: ActiveBinding): Promise<boolean> {
    const control = await this.deps.accounts.getControlState();
    return control.activeAccountId === binding.accountId && control.controlEpoch === binding.controlEpoch
      && this.deps.workers.isCurrentActiveControlBinding(binding);
  }

  /** The binding that holds now. The reply can come after waits, so it looks the binding up again. */
  private async currentControlBinding(accountId: string): Promise<ActiveBinding | null> {
    const [control, binding] = await Promise.all([this.deps.accounts.getControlState(), this.deps.workers.binding(accountId)]);
    if (!complete(binding) || control.activeAccountId !== accountId || control.controlEpoch !== binding.controlEpoch
      || !this.deps.workers.isCurrentActiveControlBinding(binding)) return null;
    return binding;
  }

  /** Sends one reply. Returns true only when the worker reports the reply as sent. */
  private async sendText(envelope: InboundEnvelope, key: LinePromptKey, extraKey?: LinePromptKey): Promise<boolean> {
    try {
      const binding = await this.currentControlBinding(envelope.accountId);
      if (!binding) return false;
      if (!await this.canWriteLine(binding.accountId)
        || !await this.deps.admins.isPrimaryAdministrator(envelope.accountId, envelope.chatId, envelope.senderId)
        || !await this.bindingCurrent(binding)) return false;
      const locale = this.deps.locale ?? 'en';
      const body = extraKey ? `${linePrompt(locale, key)}\n${linePrompt(locale, extraKey)}` : linePrompt(locale, key);
      const result = await this.deps.workers.send({ type: 'sendText', ...workerFields(binding), chatType: 'direct', chatId: envelope.chatId,
        requestId: randomUUID(), text: systemPrefixed(locale, body), replyToMessageId: null });
      return result.status === 'sent';
    } catch { return false; /* The reply is best effort. */ }
  }
}
