import { randomUUID } from 'node:crypto';
import type { AccountRepository, AdminRepository } from '@line-agent/database';
import type {
  ChromeLtsmUnavailableStatus, IpcEvent, IpcResult, LineServerErrorCode, LineTransportKind, LineWorkerCommand, LineWorkerEvent, WorkerBinding,
} from '@line-agent/contracts';
import { CHROME_LTSM_UNAVAILABLE_CODE, diagnosticFailure, resolveLineTransport } from '@line-agent/contracts';
import { PRIMARY_ADMIN_LINE_LOGIN_ENABLED } from '../../../primary-admin-line-login.js';
import type { Locale } from '../../../locale.js';
import type { createCoalescedSnapshotPublisher } from '../../domain-event-publisher.js';
import type { TrackedOperationContext } from '../../tracked-operation.js';
import type { AlbumNotificationDispatcher } from '../../services/album-notification-dispatcher.js';
import type { ChatResourceAccountAdmission } from '../../services/chat-resource-admission.js';
import type { ChatResourceBinding } from '../../services/chat-resources.js';
import type { ConversationService } from '../../services/conversation/conversation-service.js';
import type { DeliveryService } from '../../services/delivery-service.js';
import type { AccountSupervisor, LineService } from '../../services/line-service.js';
import type { ReconnectSequence } from '../../services/reconnect-sequence.js';
import { linePrompt, systemPrefixed } from '../../services/line-prompts.js';
import type { AuditErrorCode, OperationalAudit } from '../../services/operational-audit.js';
import type { RestartControl } from '../../services/restart-command-service.js';
import type { SecretStore } from '../../services/secret-store.js';
import { adminNoticeCoveredByCommand, type UpdateControl } from '../../services/update-command-service.js';

type Bound = WorkerBinding & { mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED' };
type SendResult = Extract<LineWorkerEvent, { type: 'sendResult' }>;
type StoredAccount = Awaited<ReturnType<AccountRepository['getAccount']>> & {};

/** The part of the facade options that the account lifecycle reads. It reads each member at call time. */
type AccountLifecycleOptions = {
  locale?: Locale;
  audit?: OperationalAudit;
  publish?: (event: IpcEvent) => void;
  secretStore?: Pick<SecretStore, 'load' | 'closeLogin' | 'setTransport'>;
  updateControl?: UpdateControl;
  restartControl?: RestartControl;
  workers: {
    start(accountId: string, binding: Bound): Promise<Bound>;
    binding(accountId: string): Promise<Bound | null>;
    stop(accountId: string): Promise<void>;
    stopBinding(binding: WorkerBinding): Promise<void>;
    isCurrentActiveControlBinding(binding: WorkerBinding): boolean;
  };
};

export interface AccountLifecycleDeps {
  options: AccountLifecycleOptions;
  accounts: AccountRepository;
  admins: AdminRepository;
  supervisor: AccountSupervisor;
  chatResourceAdmission: ChatResourceAccountAdmission;
  conversation: Pick<ConversationService, 'bindingRestored'>;
  albumDispatcher: Pick<AlbumNotificationDispatcher, 'recover'>;
  runtime: { isClosing(): boolean };
  recoveryTimers: Set<ReturnType<typeof setTimeout>>;
  loginAttempts: Map<string, string>;
  completedLoginAttempts: Map<string, string>;
  /** Late-bound: the line service is created after the facade state. */
  lineService: () => LineService;
  /** Late-bound: the delivery service is created after the facade state. */
  delivery: () => Pick<DeliveryService, 'recoverPending'>;
  /** Late-bound: the snapshot publisher is created after the facade state. */
  publishSnapshot: () => ReturnType<typeof createCoalescedSnapshotPublisher>;
  /** Late-bound: the root declares the value after it creates this module. */
  bindsOnStart: () => boolean;
  track: <T>(work: () => Promise<T>, context: TrackedOperationContext) => Promise<T>;
  transportOf: (accountId: string) => Promise<LineTransportKind>;
  transportFields: (lineTransport: LineTransportKind | undefined) => { lineTransport?: LineTransportKind };
  auditWorkerStop: (binding: WorkerBinding, stop: () => Promise<void>, initiator?: 'user' | 'system') => Promise<void>;
  auditSecretClear: (accountId: string, initiator: 'user' | 'system', correlation?: { requestId?: string; loginAttemptId?: string },
    lineTransport?: LineTransportKind) => Promise<void>;
  stopAndClearWorkerBinding: (accountId: string, initiator: 'user' | 'system') => Promise<void>;
  stopExternalImportForAccount: (accountId: string) => Promise<void>;
  chromeLtsmBlock: (lineTransport: LineTransportKind | undefined) => Promise<ChromeLtsmUnavailableStatus | null>;
  chromeLtsmUnavailable: (requestId: string, status: ChromeLtsmUnavailableStatus) => IpcResult;
  ChromeLtsmUnavailableError: new (status: ChromeLtsmUnavailableStatus) => Error;
  assertLineWriteAllowed: (accountId: string) => Promise<void>;
  sendLineCommand: (command: LineWorkerCommand, signal?: AbortSignal) => Promise<SendResult>;
  waitModeAckReportingTimeout: (binding: Bound, mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY',
    signal: AbortSignal | undefined, operation: 'line_ingest' | 'delivery') => Promise<boolean>;
  supervisedWorker: (binding: Bound) => Parameters<AccountSupervisor['adoptWithinLifecycle']>[1];
  asChatResourceBinding: (binding: (Bound | null) | undefined) => ChatResourceBinding | null;
  accepted: (requestId: string) => IpcResult;
  failure: (requestId: string, code: string, message: string, retryable?: boolean, serverErrorCode?: LineServerErrorCode) => IpcResult;
  ADMIN_MONITOR_ONLY: string;
  /** The one reconnect sequence of the accounts, shared with the watchdog and the gateway restart policy. */
  reconnectSequence: Pick<ReconnectSequence, 'markAutomaticAttempt' | 'exhausted' | 'stopped' | 'stop'>;
  /** The restart restore cannot continue (no saved token, or all tries failed): stop the watchdog, set degraded, show the notice, send one admin message. */
  onReconnectLimit: (accountId: string) => void;
  /** Asks the gateway to replace the worker of this binding (the restart policy counts the try). False when it cannot. */
  requestRestart: (binding: Bound) => boolean;
  /** The reconnect of an automatic restart was requested: the watchdog waits for the login event of this try. */
  onAutoReconnect: (binding: Bound) => void;
}

export interface AccountLifecycle {
  releaseAccountSession(accountId: string, binding: WorkerBinding | null | undefined, loginAttemptId: string | undefined,
    initiator: 'user' | 'system'): Promise<void>;
  recoverPendingAfterReady(binding: Bound, signal?: AbortSignal): Promise<void>;
  /** Request the saved-token login for a bound worker. Does nothing when no token is saved. */
  restoreTokenForBinding(binding: Bound, signal?: AbortSignal, automatic?: boolean): Promise<boolean>;
  /** Restore the saved-token login of an automatically restarted worker. False: do not adopt the binding. */
  restoreRestartedBinding(binding: Bound, signal: AbortSignal): Promise<boolean>;
  startStoredAccount(account: StoredAccount): Promise<Bound>;
  attemptStartupAutoLogin(account: StoredAccount): Promise<{ retryable: boolean } | undefined>;
  scheduleStartupAutoLoginRetry(account: StoredAccount): void;
  reloginAccountWithQr(accountId: string, requestId: string, requestedTransport?: LineTransportKind): Promise<IpcResult>;
  replaceAgentAccountWithQr(accountId: string, requestId: string, requestedTransport?: LineTransportKind): Promise<IpcResult>;
}

/** Startup auto-login failure tagged with the failing step. Carries only platform discriminants, never token or message data. */
class StartupStageError extends Error {
  readonly code?: unknown;
  constructor(readonly stage: 'admission' | 'spawn' | 'dispatch' | 'response', readonly retryable: boolean, cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Startup failed', { cause });
    this.name = cause instanceof Error && cause.name === 'TimeoutError' ? 'TimeoutError' : 'StartupStageError';
    this.code = cause && typeof cause === 'object' ? (cause as { code?: unknown }).code : undefined;
  }
}
/** Single delayed retry for a failed startup auto-login. */
const STARTUP_AUTOLOGIN_RETRY_DELAY_MS = 5_000;

/** Holds the stored-account start, the startup auto-login with its retry, the QR relogin and replace flows, the restart notices and the session release. */
export function createAccountLifecycle(deps: AccountLifecycleDeps): AccountLifecycle {
  const { options, accounts, admins, supervisor, chatResourceAdmission, conversation, albumDispatcher, runtime, recoveryTimers,
    loginAttempts, completedLoginAttempts, track, transportOf, transportFields, auditWorkerStop, auditSecretClear,
    stopAndClearWorkerBinding, stopExternalImportForAccount, chromeLtsmBlock, chromeLtsmUnavailable, ChromeLtsmUnavailableError,
    assertLineWriteAllowed, sendLineCommand, waitModeAckReportingTimeout, supervisedWorker, asChatResourceBinding, accepted, failure,
    ADMIN_MONITOR_ONLY } = deps;
  const { reconnectSequence, onAutoReconnect, onReconnectLimit, requestRestart } = deps;
  const getLineService = deps.lineService;
  const getDelivery = deps.delivery;
  const getPublishSnapshot = deps.publishSnapshot;
  const getBindsOnStart = deps.bindsOnStart;

  /**
   * Local teardown of an account session that has no server session to end (a pending or failed login), or whose server
   * session is already ended. It stops the worker, releases control and clears the stopped binding. It clears no secrets.
   * Run it inside `supervisor.runLifecycle`.
   */
  const releaseAccountSession = async (accountId: string, binding: WorkerBinding | null | undefined, loginAttemptId: string | undefined,
    initiator: 'user' | 'system'): Promise<void> => {
    chatResourceAdmission.close(accountId, 'LINE logout was confirmed.');
    await stopExternalImportForAccount(accountId);
    if (binding) await auditWorkerStop(binding, () => options.workers.stopBinding(binding), initiator);
    const control = await accounts.getControlState();
    if (control.activeAccountId === accountId) {
      if (binding && supervisor.isCurrent(binding)) supervisor.retireWithinLifecycle(binding);
      else await supervisor.revokeControlAndCancel(control.controlEpoch);
    }
    loginAttempts.delete(accountId);
    completedLoginAttempts.delete(accountId);
    if (binding) getLineService().unbind(binding.workerInstanceId);
    const durableBinding = binding ?? await accounts.getWorkerBinding(accountId);
    if (loginAttemptId && durableBinding) await getLineService().cancelLoginAttempt(accountId, durableBinding.workerInstanceId, loginAttemptId);
    if (durableBinding && !await accounts.clearStoppedWorkerBinding(durableBinding)) {
      throw new Error('Stopped LINE worker binding changed before compare-clear');
    }
  };

  /**
   * True when a token login was requested. False when nothing was requested (no saved token, closing, aborted or a changed binding).
   * `automatic` marks a reconnect that the system starts by itself (worker restart, watchdog). Its login event is then a
   * success of the shared reconnect sequence and not a user login. The tries are counted by the sequence owners
   * (the watchdog and the gateway restart policy), not here. The startup login and user actions are never automatic.
   */
  async function restoreTokenForBinding(binding: Bound, signal?: AbortSignal, automatic = false): Promise<boolean> {
    if (runtime.isClosing() ||signal?.aborted || !(await options.secretStore?.load(binding.accountId, binding.lineTransport))?.token) return false;
    if (runtime.isClosing() ||signal?.aborted) return false;
    const current = await options.workers.binding(binding.accountId);
    if (!current || current.workerInstanceId !== binding.workerInstanceId || current.controlEpoch !== binding.controlEpoch) return false;
    // Check again: the binding read above is an await. Nothing may await between this check and the set below.
    if (runtime.isClosing() || signal?.aborted) return false;
    const loginAttemptId = randomUUID();
    if (automatic) reconnectSequence.markAutomaticAttempt(binding.accountId, loginAttemptId);
    loginAttempts.set(binding.accountId, loginAttemptId);
    try { await getLineService().requestTokenLogin(binding.accountId, binding.workerInstanceId, loginAttemptId); }
    catch (error) {
      if (loginAttempts.get(binding.accountId) === loginAttemptId) loginAttempts.delete(binding.accountId);
      throw error;
    }
    return true;
  }

  /**
   * Clean-up after a failed restore of an automatically restarted worker. It runs as its own lifecycle step, after the
   * restart callback returned, so the stop does not abort the callback that asked for it.
   * It does what a failed startup does: stop the worker and retire its gateway intent, retire the old adopted binding in the
   * supervisor, clear the durable worker binding, and set the connection status to `degraded` (`keepStatus`: leave it, for `reauth_required`).
   * A newer binding of the account (a user action ran in between) is never touched.
   */
  async function abandonRestartedBinding(binding: Bound, keepStatus = false): Promise<void> {
    const current = await options.workers.binding(binding.accountId).catch(() => null);
    if (current && (current.workerInstanceId !== binding.workerInstanceId || current.controlEpoch !== binding.controlEpoch)) return;
    await auditWorkerStop(binding, () => options.workers.stopBinding(binding)).catch(() => undefined);
    getLineService().unbind(binding.workerInstanceId);
    const adopted = supervisor.binding(binding.accountId);
    if (adopted) supervisor.retireWithinLifecycle(adopted);
    try {
      const durable = await accounts.getWorkerBinding(binding.accountId);
      if (durable && durable.workerInstanceId === binding.workerInstanceId) await accounts.clearStoppedWorkerBinding(durable);
    } catch { /* The next bind replaces the durable row. */ }
    if (keepStatus) return;
    await accounts.setConnectionStatus(binding.accountId, 'degraded').catch((statusError: unknown) => {
      options.audit?.failure(diagnosticFailure('database', 'persist', statusError), { accountId: binding.accountId, initiator: 'system' }, 'DATABASE_WRITE_FAILED');
    });
  }

  /**
   * Automatic worker restart: the gateway already spawned the replacement and called `lineService.bind` for it.
   * Run it inside `supervisor.runLifecycle`, before the adopt step. It does the same restore as `startStoredAccount`
   * (saved token login) and writes the `worker_start` audit pair with reason `auto_restart`.
   * The restart itself was counted by the shared reconnect sequence (gateway restart policy), so this reconnect is the same try.
   * `onAutoReconnect` tells the watchdog to wait for the login event of this try.
   * The audit ends `succeeded` only when a login was requested. Without a saved token the restore failed: the audit ends
   * `failed` with category `unavailable`, and the replacement is abandoned (degraded). When the status is `reauth_required`
   * (read here, in the lifecycle lane) no token is sent: the replacement is abandoned and the status stays.
   * Returns false when the caller must not adopt the binding. A failed restore starts `abandonRestartedBinding`.
   */
  async function restoreRestartedBinding(binding: Bound, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || runtime.isClosing()) return false;
    let correlationId: string | undefined;
    try {
      correlationId = options.audit?.request('worker_start', { initiator: 'system', accountId: binding.accountId,
        workerInstanceId: binding.workerInstanceId, reasonCode: 'auto_restart' });
    } catch { /* Audit is diagnostic only. */ }
    const abandon = (keepStatus: boolean, limit = false) => {
      void track(async () => {
        await supervisor.runLifecycle(() => abandonRestartedBinding(binding, keepStatus));
        if (limit) { try { onReconnectLimit(binding.accountId); } catch { /* The notice cannot change the abandoned state. */ } }
      },
        { operation: 'startup', identity: { accountId: binding.accountId, workerInstanceId: binding.workerInstanceId, background: true } })
        .catch(() => undefined);
    };
    const completeFailed = (category: 'unavailable' | 'authentication_required') => {
      try {
        if (correlationId) {
          options.audit?.complete(correlationId, 'failed', { errorCode: 'CREDENTIAL_RESTORE_FAILED',
            diagnostic: { operation: 'startup', stage: 'dispatch', category, recovery: 'relogin', outcome: 'failed' } });
        }
      } catch { /* Audit is diagnostic only. */ }
    };
    try {
      // A rejected credential is never sent again: no token restore, the replacement is abandoned and the status stays reauth_required.
      if (await accounts.getConnectionStatus(binding.accountId) === 'reauth_required') {
        if (signal.aborted || runtime.isClosing()) return false;
        completeFailed('authentication_required');
        abandon(true);
        return false;
      }
      // No saved token: a retry cannot help. Abandon at once (no further restart) and stop the sequence of the account,
      // with the same limit notice as five failed tries (degraded, desktop notice, one admin message).
      if (!(await options.secretStore?.load(binding.accountId, binding.lineTransport))?.token) {
        if (signal.aborted || runtime.isClosing()) return false;
        completeFailed('unavailable');
        reconnectSequence.stop(binding.accountId);
        abandon(false, true);
        return false;
      }
      const requested = await restoreTokenForBinding(binding, signal, true);
      if (!requested) {
        // Closing, aborted or a changed binding: nothing was sent. Abandon is a no-op for a newer binding.
        if (!signal.aborted && !runtime.isClosing()) { completeFailed('unavailable'); abandon(false); }
        return false;
      }
      if (!signal.aborted) { try { onAutoReconnect(binding); } catch { /* The watchdog is an observer. */ } }
      try {
        if (correlationId) options.audit?.complete(correlationId, 'succeeded', { workerInstanceId: binding.workerInstanceId });
      } catch { /* Audit is diagnostic only. */ }
      return !signal.aborted;
    } catch (error) {
      try {
        if (correlationId) {
          options.audit?.complete(correlationId, 'failed', { errorCode: 'CREDENTIAL_RESTORE_FAILED',
            diagnostic: diagnosticFailure('startup', 'dispatch', error) });
        }
      } catch { /* Diagnostics cannot change the degraded outcome. */ }
      if (signal.aborted || runtime.isClosing()) return false;
      // A dispatch failure is one failed try of the sequence. While tries remain, ask for the next restart: the gateway
      // restart policy waits the delay of that try. After the 5th try the replacement is abandoned and the limit handling runs.
      if (!reconnectSequence.exhausted(binding.accountId) && !reconnectSequence.stopped(binding.accountId)
        && requestRestart(binding)) return false;
      reconnectSequence.stop(binding.accountId);
      abandon(false, true);
      return false;
    }
  }

  async function recoverPendingAfterReady(binding: Bound, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || runtime.isClosing() || binding.mode !== 'ACTIVE_CONTROL'
      || !getLineService().isAuthenticatedReady(binding) || !options.workers.isCurrentActiveControlBinding(binding)) return;
    if (!await waitModeAckReportingTimeout(binding, 'ACTIVE_CONTROL', signal, 'delivery')) return;
    if (signal?.aborted) return;
    const current = await options.workers.binding(binding.accountId);
    if (!current || current.mode !== 'ACTIVE_CONTROL' || current.accountId !== binding.accountId
      || current.workerInstanceId !== binding.workerInstanceId || current.controlEpoch !== binding.controlEpoch
      || !getLineService().isAuthenticatedReady(current) || !options.workers.isCurrentActiveControlBinding(current)) return;
    await getDelivery().recoverPending(binding.accountId);
    // The Sessions that waited for a binding judge again. While the restart gate is closed the judge waits for it (ConversationService gate).
    conversation.bindingRestored(binding.accountId);
    if ((await accounts.getAccount(binding.accountId))?.productRole !== 'AGENT') return;
    if (signal?.aborted || runtime.isClosing() || !getLineService().isAuthenticatedReady(current)
      || !options.workers.isCurrentActiveControlBinding(current)) return;
    const commandReplyChatId = await sendUpdatedNotice(current);
    await sendAdminUpdatedNotice(current, commandReplyChatId);
    await sendRestartedNotice(current);
    const archiveBinding = asChatResourceBinding(current);
    if (archiveBinding) albumDispatcher.recover(binding.accountId, archiveBinding);
  }

  /**
   * After a restart that the LINE `/更新` command started: one "updated" reply to the Primary Admin direct chat.
   * The flag is cleared before the send, so a failed send is never retried and two ready events never send twice.
   */
  async function sendUpdatedNotice(binding: Bound): Promise<string | null> {
    const control = options.updateControl;
    const notice = control?.pendingNotice();
    if (!control || !notice || notice.accountId !== binding.accountId || runtime.isClosing()) return null;
    try { await control.clearNotice(); } catch { return null; }
    try {
      if (!await admins.isPrimaryAdministrator(notice.accountId, notice.chatId, notice.chatId)) return null;
      await assertLineWriteAllowed(notice.accountId);
      if (runtime.isClosing() ||!options.workers.isCurrentActiveControlBinding(binding)) return null;
      await sendLineCommand({ type: 'sendText', ...binding, accountId: notice.accountId, requestId: randomUUID(),
        chatType: 'direct', chatId: notice.chatId,
        text: systemPrefixed(options.locale ?? 'en', linePrompt(options.locale ?? 'en', 'updateDone', { version: notice.version })), replyToMessageId: null });
      return notice.chatId;
    } catch { console.warn('[update-command] updated notice send failed'); return null; }
  }

  /**
   * After a restart that the LINE `/restart` command started: one "restarted" reply to the same direct chat.
   * The notice is cleared before the send, so a failed send is never retried and two ready events never send twice.
   */
  async function sendRestartedNotice(binding: Bound): Promise<void> {
    const control = options.restartControl;
    const notice = control?.pendingNotice();
    if (!control || !notice || notice.accountId !== binding.accountId || runtime.isClosing()) return;
    try { await control.clearNotice(); } catch { return; }
    try {
      if (!await admins.isPrimaryAdministrator(notice.accountId, notice.chatId, notice.chatId)) return;
      await assertLineWriteAllowed(notice.accountId);
      if (runtime.isClosing() ||!options.workers.isCurrentActiveControlBinding(binding)) return;
      const result = await sendLineCommand({ type: 'sendText', ...binding, accountId: notice.accountId, requestId: randomUUID(),
        chatType: 'direct', chatId: notice.chatId,
        text: systemPrefixed(options.locale ?? 'en', linePrompt(options.locale ?? 'en', 'restartDone')), replyToMessageId: null });
      // A failed send does not throw; only a sent notice counts as done.
      if (result.status !== 'sent') return;
      try { options.audit?.outcome('restart_command', 'succeeded', { initiator: 'user', accountId: notice.accountId, reasonCode: 'operator_action' }); }
      catch { /* Audit is diagnostic only. */ }
    } catch { console.warn('[restart-command] restarted notice send failed'); }
  }

  /**
   * After a restart that finished any update: one "updated" message to the Primary Admin direct chat of the Agent account.
   * It runs after the worker is authenticated and holds the current ACTIVE_CONTROL binding (the caller checks both).
   * The stored flag is cleared before the send, so a failed send is never retried and two ready events never send twice.
   * `commandReplyChatId` is the chat that the `/更新` reply already went to; a reply to the Primary Admin chat covers this notice.
   */
  async function sendAdminUpdatedNotice(binding: Bound, commandReplyChatId: string | null): Promise<void> {
    const control = options.updateControl;
    const notice = control?.pendingAdminNotice?.();
    if (!control || !notice || runtime.isClosing()) return;
    try { await control.clearAdminNotice?.(); } catch { return; }
    try {
      const primary = await admins.getPrimaryAdministrator(binding.accountId);
      if (!primary || adminNoticeCoveredByCommand(commandReplyChatId, primary.chatId)) return;
      if (!await admins.isPrimaryAdministrator(binding.accountId, primary.chatId, primary.userId)) return;
      await assertLineWriteAllowed(binding.accountId);
      if (runtime.isClosing() ||!options.workers.isCurrentActiveControlBinding(binding)) return;
      await sendLineCommand({ type: 'sendText', ...binding, accountId: binding.accountId, requestId: randomUUID(),
        chatType: 'direct', chatId: primary.chatId,
        text: systemPrefixed(options.locale ?? 'en', linePrompt(options.locale ?? 'en', 'updateDone', { version: notice.version })), replyToMessageId: null });
    } catch (error) { console.warn('[update-notice] admin updated notice send failed', error instanceof Error ? error.message : 'unknown'); }
  }

  async function startStoredAccount(account: StoredAccount): Promise<Bound> {
    await stopExternalImportForAccount(account.accountId);
    if (!account.productRole) throw new Error('LINE account role is unclassified; worker start is blocked');
    const lineTransport = await transportOf(account.accountId);
    const ltsmBlock = await chromeLtsmBlock(lineTransport);
    if (ltsmBlock) throw new StartupStageError('admission', false, new ChromeLtsmUnavailableError(ltsmBlock));
    let control: Awaited<ReturnType<AccountRepository['getControlState']>>;
    let mode: Bound['mode'] = account.mode === 'ACTIVE_CONTROL' ? 'ACTIVE_CONTROL' : 'MONITOR_ONLY';
    try {
      control = await accounts.getControlState();
      if (account.productRole === 'PRIMARY_ADMIN' && control.activeAccountId === account.accountId) {
        throw new StartupStageError('admission', false, new Error('Primary Admin account cannot own Agent control'));
      }
      if (account.productRole === 'AGENT' && control.activeAccountId && control.activeAccountId !== account.accountId) {
        throw new StartupStageError('admission', false, new Error('Agent control is owned by a different account; refusing automatic transfer'));
      }
      if (account.productRole === 'AGENT' && !control.activeAccountId) {
        const activation = await accounts.activateControl(account.accountId, control.controlEpoch);
        control = await accounts.getControlState();
        if (!activation.activated && control.activeAccountId !== account.accountId) {
          throw new StartupStageError('admission', false, new Error('Agent could not obtain vacant control'));
        }
        mode = 'ACTIVE_CONTROL';
      }
    } catch (error) { throw error instanceof StartupStageError ? error : new StartupStageError('admission', true, error); }
    const binding: Bound = { accountId: account.accountId, workerInstanceId: randomUUID(), controlEpoch: control.controlEpoch,
      mode, ...transportFields(lineTransport) };
    try {
      await options.workers.start(account.accountId, binding);
      if (!getBindsOnStart()) await getLineService().bind(binding);
    } catch (error) { throw new StartupStageError('spawn', true, error); }
    try { await restoreTokenForBinding(binding); }
    catch (error) {
      await auditWorkerStop(binding, () => options.workers.stopBinding(binding)).catch(() => undefined);
      getLineService().unbind(binding.workerInstanceId);
      throw new StartupStageError('dispatch', !(error instanceof Error && error.message === 'No saved LINE token for this account'), error);
    }
    if (binding.mode === 'ACTIVE_CONTROL') {
      let adopted = false;
      try { adopted = await supervisor.adoptWithinLifecycle(binding, supervisedWorker(binding)); }
      catch (error) { throw new StartupStageError('response', true, error); }
      if (!adopted) {
        await auditWorkerStop(binding, () => options.workers.stopBinding(binding));
        throw new StartupStageError('response', false, new Error('無法恢復主操作帳號控制權。'));
      }
    }
    return binding;
  }

  async function attemptStartupAutoLogin(account: Parameters<typeof startStoredAccount>[0]): Promise<{ retryable: boolean } | undefined> {
    const correlationId = options.audit?.request('worker_start', { initiator: 'system', accountId: account.accountId, reasonCode: 'startup' });
    try {
      await supervisor.runLifecycle(async () => {
        await accounts.setConnectionStatus(account.accountId, 'disconnected');
        const binding = await startStoredAccount(account);
        if (correlationId) options.audit?.complete(correlationId, 'succeeded', { workerInstanceId: binding.workerInstanceId });
      });
      return undefined;
    } catch (error) {
      const stage = error instanceof StartupStageError ? error.stage : 'unknown';
      const errorCode: AuditErrorCode = stage === 'dispatch' ? 'CREDENTIAL_RESTORE_FAILED' : 'WORKER_OPERATION_FAILED';
      // CHROMEOS without usable ltsm assets. The operator can fix this configuration problem. It is not a temporary fault.
      const ltsmUnavailable = error instanceof StartupStageError && error.code === CHROME_LTSM_UNAVAILABLE_CODE;
      try {
        if (correlationId) {
          options.audit?.complete(correlationId, 'failed', { errorCode, diagnostic: ltsmUnavailable
            ? { ...diagnosticFailure('startup', stage, error), category: 'unavailable', recovery: 'check_configuration' }
            : diagnosticFailure('startup', stage, error) });
        }
      } catch { /* Diagnostics cannot change the degraded outcome. */ }
      await options.workers.stop(account.accountId).catch((stopError: unknown) => {
        options.audit?.failure(diagnosticFailure('startup', 'cleanup', stopError), { accountId: account.accountId, initiator: 'system' }, 'WORKER_STOP_FAILED');
      });
      await accounts.setConnectionStatus(account.accountId, ltsmUnavailable ? 'reauth_required' : 'degraded').catch((statusError: unknown) => {
        options.audit?.failure(diagnosticFailure('database', 'persist', statusError), { accountId: account.accountId, initiator: 'system' }, 'DATABASE_WRITE_FAILED');
      });
      return { retryable: !(error instanceof StartupStageError) || error.retryable };
    }
  }

  /** One non-blocking retry; the timer is tracked in recoveryTimers so shutdown cancels it. A failed retry stays degraded. */
  function scheduleStartupAutoLoginRetry(account: Parameters<typeof startStoredAccount>[0]): void {
    if (runtime.isClosing())return;
    const timer = setTimeout(() => {
      recoveryTimers.delete(timer);
      if (runtime.isClosing())return;
      void track(async () => {
        // No retry once the token is gone (authentication invalidated) or the account was paused/removed.
        const current = await accounts.getAccount(account.accountId);
        const saved = await options.secretStore?.load(account.accountId, await transportOf(account.accountId));
        if (runtime.isClosing() ||!saved?.token || !current || current.mode === 'PAUSED') return;
        await attemptStartupAutoLogin(current);
      }, { operation: 'startup', identity: { accountId: account.accountId, background: true } }).catch(() => undefined);
    }, STARTUP_AUTOLOGIN_RETRY_DELAY_MS);
    recoveryTimers.add(timer);
  }

  async function reloginAccountWithQr(accountId: string, requestId: string, requestedTransport?: LineTransportKind): Promise<IpcResult> {
    return supervisor.runLifecycle(async () => {
      const account = await accounts.getAccount(accountId);
      if (!account) { await stopExternalImportForAccount(accountId); return failure(requestId, 'ACCOUNT_NOT_FOUND', 'LINE account not found.'); }
      // Reject the administrator before anything stops. External monitoring must keep running.
      if (!PRIMARY_ADMIN_LINE_LOGIN_ENABLED && account.productRole === 'PRIMARY_ADMIN') return failure(requestId, ADMIN_MONITOR_ONLY, 'The administrator account uses external monitoring only.');
      await stopExternalImportForAccount(accountId);
      if (!account.productRole) return failure(requestId, 'ACCOUNT_ROLE_UNCLASSIFIED', 'This account has no verified Agent or Primary Admin role.');
      if (account.mode === 'PAUSED') return failure(requestId, 'ACCOUNT_PAUSED', 'This LINE account is paused.');
      // No requested method means the current method of the account. A different method is only stored after the QR login succeeds.
      const lineTransport = resolveLineTransport(requestedTransport ?? await transportOf(accountId));
      const ltsmBlock = await chromeLtsmBlock(lineTransport);
      if (ltsmBlock) return chromeLtsmUnavailable(requestId, ltsmBlock);
      let control = await accounts.getControlState();
      if (account.productRole === 'PRIMARY_ADMIN' && control.activeAccountId === accountId) {
        return failure(requestId, 'ADMIN_CONTROL_FORBIDDEN', 'Primary Admin accounts cannot own Agent control.');
      }
      if (account.productRole === 'AGENT' && control.activeAccountId && control.activeAccountId !== accountId) {
        return failure(requestId, 'AGENT_CONTROL_CONFLICT', 'Another account owns control; Agent relogin is blocked.');
      }
      let accountMode = account.mode;
      if (account.productRole === 'AGENT' && !control.activeAccountId) {
        const activation = await accounts.activateControl(accountId, control.controlEpoch);
        control = await accounts.getControlState();
        if (!activation.activated && control.activeAccountId !== accountId) {
          return failure(requestId, 'AGENT_CONTROL_CONFLICT', 'Agent could not obtain vacant control.');
        }
        accountMode = 'ACTIVE_CONTROL';
      }
      if (account.mode === 'ACTIVE_CONTROL' && control.activeAccountId !== accountId) {
        return failure(requestId, 'ACCOUNT_NOT_ACTIVE', 'Account control state changed; refresh and retry.');
      }
      const previous = await options.workers.binding(accountId) ?? supervisor.binding(accountId);
      if (previous) {
        await auditWorkerStop(previous, () => options.workers.stopBinding(previous));
        getLineService().unbind(previous.workerInstanceId);
        if (previous.mode === 'ACTIVE_CONTROL' && supervisor.isCurrent(previous)
          && !supervisor.retireWithinLifecycle(previous)) throw new Error('Stopped LINE worker no longer owns active control');
      }
      await accounts.setConnectionStatus(accountId, 'disconnected');
      const binding: Bound = { accountId, workerInstanceId: randomUUID(), controlEpoch: control.controlEpoch, mode: accountMode,
        ...transportFields(lineTransport) };
      try {
        await options.workers.start(accountId, binding);
        if (binding.mode === 'ACTIVE_CONTROL' && !await supervisor.adoptWithinLifecycle(binding, supervisedWorker(binding))) {
          throw new Error('Fresh LINE worker could not adopt active control');
        }
      } catch (error) {
        await auditWorkerStop(binding, () => options.workers.stopBinding(binding)).catch(() => undefined);
        getLineService().unbind(binding.workerInstanceId);
        await accounts.setConnectionStatus(accountId, 'degraded');
        throw error;
      }
      if (!getBindsOnStart()) await getLineService().bind(binding);
      const loginAttemptId = randomUUID();
      loginAttempts.set(accountId, loginAttemptId);
      options.publish?.({ type: 'lineLoginState', accountId, loginAttemptId, state: 'connecting', message: null });
      try { await getLineService().requestQrLogin(accountId, binding.workerInstanceId, loginAttemptId); }
      catch (error) {
        if (loginAttempts.get(accountId) === loginAttemptId) loginAttempts.delete(accountId);
        await options.secretStore?.closeLogin(accountId, binding.workerInstanceId, loginAttemptId).catch(() => undefined);
        options.audit?.failure(diagnosticFailure('loginQr', 'dispatch', error), { accountId, loginAttemptId });
        options.publish?.({ type: 'lineLoginState', accountId, loginAttemptId, state: 'degraded',
          message: 'LINE QR login failed to start.' });
        throw error;
      }
      return accepted(requestId);
    });
  }

  async function replaceAgentAccountWithQr(accountId: string, requestId: string, requestedTransport?: LineTransportKind): Promise<IpcResult> {
    return supervisor.runLifecycle(async () => {
      let createdAccountId: string | null = null;
      try {
        chatResourceAdmission.close(accountId, 'Agent account replacement was requested.');
        await stopExternalImportForAccount(accountId);
        const old = await accounts.getAccount(accountId);
        if (!old || old.productRole !== 'AGENT' || !old.ownMid) return failure(requestId, 'AGENT_REPLACEMENT_STALE', 'Agent 帳號已變更，請重新整理後再試。');
        if (loginAttempts.has(accountId)) return failure(requestId, 'AGENT_LOGIN_IN_PROGRESS', '請先取消目前的 LINE 登入，再更換 Agent 帳號。', true);
        // Fail fast. Do this before Main stops or replaces anything.
        const ltsmBlock = await chromeLtsmBlock(requestedTransport);
        if (ltsmBlock) return chromeLtsmUnavailable(requestId, ltsmBlock);
        await stopAndClearWorkerBinding(accountId, 'user');
        let control = await accounts.getControlState();
        if (control.activeAccountId && control.activeAccountId !== accountId) {
          options.audit?.failure({ ...diagnosticFailure('revokeControl', 'admission'), category: 'denied', recovery: 'none' }, { accountId, requestId });
          return failure(requestId, 'AGENT_CONTROL_CONFLICT', '另一個帳號仍持有控制權，Agent 帳號尚未更換。');
        }
        if (control.activeAccountId === accountId) {
          const revoked = await supervisor.revokeControlAndCancel(control.controlEpoch);
          if (!revoked.revoked) return failure(requestId, 'AGENT_CONTROL_CONFLICT', 'Agent 控制狀態已變更，請重新整理後再試。');
          control = await accounts.getControlState();
        }
        await auditSecretClear(accountId, 'user', { requestId });
        await accounts.setConnectionStatus(accountId, 'disconnected');
        const reserved = await accounts.replaceAgentAccount(accountId, control.controlEpoch);
        if (!reserved.ok) {
          const message = reserved.code === 'AGENT_WORKER_ACTIVE' ? 'Agent LINE 工作程序尚未停止，帳號未更換。'
            : reserved.code === 'AGENT_CONTROL_ACTIVE' ? 'Agent 控制權尚未停止，帳號未更換。' : 'Agent 帳號已變更，請重新整理後再試。';
          options.audit?.failure({ ...diagnosticFailure('database', 'persist'), category: 'denied', recovery: 'retry' }, { accountId, requestId });
          return failure(requestId, reserved.code, message, true);
        }
        createdAccountId = reserved.account.accountId;
        // The new account has no marker yet. Store the chosen transport before the worker starts.
        await options.secretStore?.setTransport(createdAccountId, requestedTransport ?? 'DESKTOPWIN');
        const binding = await startStoredAccount(reserved.account);
        const loginAttemptId = randomUUID();
        loginAttempts.set(binding.accountId, loginAttemptId);
        options.publish?.({ type: 'lineLoginState', accountId: binding.accountId, loginAttemptId, state: 'connecting', message: null });
        await getLineService().requestQrLogin(binding.accountId, binding.workerInstanceId, loginAttemptId);
        await getPublishSnapshot()();
        return accepted(requestId);
      } catch (error) {
        options.audit?.failure({ ...(createdAccountId ? diagnosticFailure('loginQr', 'dispatch', error)
          : diagnosticFailure('revokeControl', 'execute', error)), ipcAction: 'lineReplaceAgentQr' }, { accountId, requestId });
        if (!createdAccountId) return failure(requestId, 'AGENT_REPLACEMENT_FAILED', 'Agent 帳號未更換；舊帳號的聊天與附件仍保留。請確認狀態後重試。', true);
        if (createdAccountId) {
          const newId = createdAccountId;
          const attemptId = loginAttempts.get(newId);
          if (attemptId) loginAttempts.delete(newId);
          const binding = await options.workers.binding(newId).catch(() => null);
          if (binding) {
            if (attemptId) await options.secretStore?.closeLogin(newId, binding.workerInstanceId, attemptId).catch(() => undefined);
            await auditWorkerStop(binding, () => options.workers.stopBinding(binding)).catch(() => undefined);
            getLineService().unbind(binding.workerInstanceId);
            if (supervisor.isCurrent(binding)) supervisor.retireWithinLifecycle(binding);
          }
          const control = await accounts.getControlState().catch(() => null);
          if (control?.activeAccountId === newId) await supervisor.revokeControlAndCancel(control.controlEpoch).catch(() => undefined);
          await accounts.setConnectionStatus(newId, 'disconnected').catch(() => undefined);
        }
        return failure(requestId, 'AGENT_REPLACEMENT_QR_START_FAILED', '新 Agent 帳號已保留，但 QR 登入未能啟動；請重試登入。', true);
      }
    });
  }

  return { releaseAccountSession, recoverPendingAfterReady, restoreTokenForBinding, restoreRestartedBinding, startStoredAccount, attemptStartupAutoLogin, scheduleStartupAutoLoginRetry,
    reloginAccountWithQr, replaceAgentAccountWithQr };
}
