import type { AccountRepository } from '@line-agent/database';
import type { IpcEvent, LineTransportKind, LineWorkerEvent, WorkerBinding } from '@line-agent/contracts';
import { CHROME_LTSM_UNAVAILABLE_CODE, diagnosticFailure, resolveLineTransport } from '@line-agent/contracts';
import { toDataURL } from 'qrcode';
import type { createCoalescedSnapshotPublisher } from '../../domain-event-publisher.js';
import { AUDIT_ERROR_CODES, type OperationalAudit } from '../../services/operational-audit.js';
import type { SecretStore } from '../../services/secret-store.js';
import type { AttachmentService } from '../../services/attachment-service.js';
import type { ChatResourceAccountAdmission } from '../../services/chat-resource-admission.js';
import type { HealthService } from '../../services/health-service.js';
import { isTokenLoginRejection, type AccountSupervisor, type LineService } from '../../services/line-service.js';
import type { TodoJudgeService } from '../../services/todo-judge-service.js';

/** The part of the facade options that the worker event handler reads. The handler reads each member at call time. */
type WorkerEventOptions = {
  audit?: OperationalAudit;
  publish?: (event: IpcEvent) => void;
  secretStore?: Pick<SecretStore, 'closeLogin'>;
  workers: {
    binding(accountId: string): Promise<(WorkerBinding & { mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED' }) | null>;
    stopBinding(binding: WorkerBinding): Promise<void>;
  };
};

export interface WorkerEventRouterDeps {
  options: WorkerEventOptions;
  accounts: AccountRepository;
  supervisor: AccountSupervisor;
  chatResourceAdmission: ChatResourceAccountAdmission;
  health: HealthService;
  todoJudge: TodoJudgeService;
  phoneRegisteredByAccount: Map<string, boolean | null>;
  loginAttempts: Map<string, string>;
  completedLoginAttempts: Map<string, string>;
  /** Late-bound: the line service is created after the facade state. */
  lineService: () => LineService;
  /** Late-bound: the snapshot publisher is created after the facade state. */
  publishSnapshot: () => ReturnType<typeof createCoalescedSnapshotPublisher>;
  /** Late-bound: the attachment service is created after the facade state. */
  attachmentService: () => AttachmentService;
  transportOf: (accountId: string) => Promise<LineTransportKind>;
  auditWorkerStop: (binding: WorkerBinding, stop: () => Promise<void>, initiator?: 'user' | 'system') => Promise<void>;
  auditSecretClear: (accountId: string, initiator: 'user' | 'system', correlation?: { requestId?: string; loginAttemptId?: string },
    lineTransport?: LineTransportKind) => Promise<void>;
  releaseAccountSession: (accountId: string, binding: WorkerBinding | null | undefined, loginAttemptId: string | undefined,
    initiator: 'user' | 'system') => Promise<void>;
  updateChatResourceReadiness: (instance: string, event: Extract<LineWorkerEvent, { type: 'login' | 'status' }>) => Promise<void>;
  noteOwnAvatarAccountConnected: (accountId: string) => Promise<void>;
  recordWorkerDiagnostic: (options: { audit?: OperationalAudit },
    event: Extract<LineWorkerEvent, { type: 'error' | 'catalogRefreshStatus' }>) => void;
  recordKnownServerResult: (options: { audit?: OperationalAudit },
    event: Extract<LineWorkerEvent, { type: 'ownProfileResult' | 'sendResult' | 'unsendResult' | 'addFriendResult' }>) => void;
}

export interface WorkerEventRouter {
  handleWorkerEvent(instance: string, event: LineWorkerEvent): Promise<void>;
}

/** Holds the handler body of the worker event subscription of the facade. */
export function createWorkerEventRouter(deps: WorkerEventRouterDeps): WorkerEventRouter {
  const { options, accounts, supervisor, chatResourceAdmission, health, todoJudge, phoneRegisteredByAccount, loginAttempts,
    completedLoginAttempts, transportOf, auditWorkerStop, auditSecretClear, releaseAccountSession, updateChatResourceReadiness,
    noteOwnAvatarAccountConnected, recordWorkerDiagnostic, recordKnownServerResult } = deps;
  const getLineService = deps.lineService;
  const getPublishSnapshot = deps.publishSnapshot;
  const getAttachmentService = deps.attachmentService;

  async function handleWorkerEvent(instance: string, event: LineWorkerEvent): Promise<void> {
    if (!getLineService().isCurrentWorkerEvent(instance, event)) return;
    if (event.type === 'accountSettings') {
      phoneRegisteredByAccount.set(event.accountId, event.phoneRegistered);
      await getPublishSnapshot()();
      return;
    }
    if (event.type === 'authInvalidated') {
      phoneRegisteredByAccount.delete(event.accountId);
      try {
        options.audit?.observed('line_auth_invalidated', { initiator: 'worker', accountId: event.accountId,
          workerInstanceId: event.workerInstanceId, reasonCode: 'auth_invalidated',
          ...(event.code !== undefined && AUDIT_ERROR_CODES.includes(event.code) ? { errorCode: event.code } : {}) });
      } catch { /* The audit never changes the invalidation teardown. */ }
      // Settle a pending user logout from this exact binding before teardown unbinds it.
      await getLineService().handleWorkerEvent(instance, event);
      // Fence archived resource IO before lifecycle/database teardown can yield.
      chatResourceAdmission.close(event.accountId, 'LINE authentication was invalidated.');
      const binding: WorkerBinding = event;
      // Use the method of the worker that lost its login. During a method switch it differs from the stored marker.
      const invalidatedWorker = await options.workers.binding(event.accountId);
      const invalidatedTransport = invalidatedWorker?.workerInstanceId === instance
        ? resolveLineTransport(invalidatedWorker.lineTransport) : await transportOf(event.accountId);
      const loginAttemptId = loginAttempts.get(event.accountId) ?? null;
      await supervisor.runLifecycle(async () => {
        if (!await accounts.invalidateWorkerBinding(binding)) return;
        if (loginAttemptId && loginAttempts.get(event.accountId) === loginAttemptId) {
          loginAttempts.delete(event.accountId);
          await options.secretStore?.closeLogin(event.accountId, instance, loginAttemptId);
        }
        if (supervisor.isCurrent(binding)) supervisor.retireWithinLifecycle(binding);
        await auditWorkerStop(binding, () => options.workers.stopBinding(binding));
        getLineService().unbind(instance);
        await auditSecretClear(event.accountId, 'system', loginAttemptId ? { loginAttemptId } : undefined, invalidatedTransport);
        if (loginAttemptId) options.publish?.({ type: 'lineLoginState', accountId: event.accountId, loginAttemptId,
          state: 'reauth_required', message: 'LINE credentials were rejected. Sign in again with QR.' });
        await getPublishSnapshot()();
      });
      return;
    }
    if (event.type === 'error' && event.code === CHROME_LTSM_UNAVAILABLE_CODE) {
      // The worker could not load its ltsm assets. They were removed or changed after the preflight.
      // Do the same teardown as for an authentication failure, but keep the stored session.
      // The account needs the assets again, not a new login. The diagnostic has no path.
      recordWorkerDiagnostic(options, event);
      chatResourceAdmission.close(event.accountId, 'LINE Chrome assets became unavailable.');
      const binding: WorkerBinding = event;
      const loginAttemptId = loginAttempts.get(event.accountId) ?? null;
      await supervisor.runLifecycle(async () => {
        if (!await accounts.invalidateWorkerBinding(binding)) return;
        if (loginAttemptId && loginAttempts.get(event.accountId) === loginAttemptId) {
          loginAttempts.delete(event.accountId);
          await options.secretStore?.closeLogin(event.accountId, instance, loginAttemptId);
        }
        if (supervisor.isCurrent(binding)) supervisor.retireWithinLifecycle(binding);
        await auditWorkerStop(binding, () => options.workers.stopBinding(binding));
        getLineService().unbind(instance);
        options.publish?.({ type: 'lineLoginState', accountId: event.accountId, loginAttemptId,
          state: 'reauth_required', message: 'LINE Chrome 安全模組檔案無法使用；請先在登入設定中偵測或重新選擇檔案。' });
        await getPublishSnapshot()();
      });
      return;
    }
    if (event.type === 'loginFailure') {
      if (loginAttempts.get(event.accountId) !== event.loginAttemptId) return;
      options.audit?.failure({ operation: 'loginQr', stage: 'authenticate', reason: event.code,
        category: event.code === 'LOGIN_TIMEOUT' ? 'timeout' : event.code === 'LOGIN_ATTEMPT_REPLACED' ? 'cancelled' : 'authentication_required',
        recovery: event.code === 'LOGIN_ATTEMPT_REPLACED' ? 'none' : 'relogin',
        ...('detail' in event && event.detail !== undefined ? { detail: event.detail } : {}) },
        { accountId: event.accountId, workerInstanceId: event.workerInstanceId, loginAttemptId: event.loginAttemptId });
      loginAttempts.delete(event.accountId);
      // A failed QR login ends logged out. A token login (startup or resume) and a replaced or busy attempt keep the old state.
      const endsLoggedOut = (event.code === 'LOGIN_FAILED' || event.code === 'LOGIN_TIMEOUT')
        && getLineService().loginAttemptKind(event.accountId, instance, event.loginAttemptId) === 'qr';
      const sessionRejected = event.code === 'LOGIN_FAILED'
        && getLineService().loginAttemptKind(event.accountId, instance, event.loginAttemptId) === 'token' && isTokenLoginRejection(event);
      await getLineService().handleWorkerEvent(instance, event);
      if (!getLineService().isCurrentWorkerEvent(instance, event)) return;
      if (sessionRejected) {
        // LINE rejected the stored session with HTTP 4xx. A restart would reuse it, so the account needs a new login. Secrets stay.
        await supervisor.runLifecycle(async () => {
          const running = await options.workers.binding(event.accountId) ?? supervisor.binding(event.accountId);
          if (running && running.workerInstanceId !== instance) return;
          await accounts.setConnectionStatus(event.accountId, 'reauth_required');
          options.publish?.({ type: 'lineLoginState', accountId: event.accountId, loginAttemptId: event.loginAttemptId,
            state: 'reauth_required', message: event.message });
        });
        await getPublishSnapshot()();
        return;
      }
      if (endsLoggedOut) {
        await supervisor.runLifecycle(async () => {
          const running = await options.workers.binding(event.accountId) ?? supervisor.binding(event.accountId);
          // Another worker owns the account now: leave it alone.
          if (running && running.workerInstanceId !== instance) return;
          // The login saved no secret. The attempt is already closed, so no attempt id is passed.
          await releaseAccountSession(event.accountId, running, undefined, 'system');
          await accounts.setConnectionStatus(event.accountId, 'disconnected');
          options.publish?.({ type: 'lineLoginState', accountId: event.accountId, loginAttemptId: event.loginAttemptId,
            state: 'disconnected', message: event.message });
          options.publish?.({ type: 'controlChanged', control: (await getPublishSnapshot().read()).control });
        });
        await getPublishSnapshot()();
        return;
      }
      options.publish?.({ type: 'lineLoginState', accountId: event.accountId, loginAttemptId: event.loginAttemptId,
        state: 'degraded', message: event.message });
      await getPublishSnapshot()();
      return;
    }
    if ((event.type === 'qr' || event.type === 'pin' || event.type === 'login')
      && loginAttempts.get(event.accountId) !== event.loginAttemptId) return;
    if ((event.type === 'batch' || event.type === 'historyResult')
      && (await accounts.resolveCapabilities(event.accountId))?.connectionMode === 'EXTERNAL_MONITOR') return;
    const insertedMessageIds = await getLineService().handleWorkerEvent(instance, event);
    if (event.type === 'login' && !getLineService().isCurrentWorkerEvent(instance, event)) {
      const rejected = await options.workers.binding(event.accountId);
      if (rejected?.workerInstanceId === instance && rejected.controlEpoch === event.controlEpoch) {
        await supervisor.runLifecycle(async () => {
          if (supervisor.isCurrent(rejected)) supervisor.retireWithinLifecycle(rejected);
          loginAttempts.delete(event.accountId);
          await auditWorkerStop(rejected, () => options.workers.stopBinding(rejected));
          getLineService().unbind(instance);
          // An Agent cannot be its own admin: say so when the login MID equals the Primary Admin slot's official identity.
          const rejectedAccount = await accounts.getAccount(event.accountId);
          const slotAccount = (await accounts.listAuthenticatedAccounts()).find((item) => item.productRole === 'PRIMARY_ADMIN');
          const sameAsAdmin = rejectedAccount?.productRole === 'AGENT' && !!slotAccount?.ownMid && slotAccount.ownMid === event.ownMid;
          const identityMismatch = rejectedAccount?.productRole === 'AGENT' && !!rejectedAccount.ownMid && rejectedAccount.ownMid !== event.ownMid;
          if (identityMismatch) {
            options.audit?.failure({ ...diagnosticFailure('loginQr', 'authenticate'), reason: 'AGENT_IDENTITY_MISMATCH',
              category: 'denied', recovery: 'relogin' }, { accountId: event.accountId, workerInstanceId: instance, loginAttemptId: event.loginAttemptId });
            await accounts.setConnectionStatus(event.accountId, 'disconnected');
            const snapshot = await getPublishSnapshot().read();
            const oldDisplayName = (snapshot.accounts.find((item) => item.accountId === event.accountId)?.displayName ?? 'Agent')
              .replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 256);
            const scannedDisplayName = event.displayName?.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, 256) || null;
            options.publish?.({ type: 'lineLoginState', accountId: event.accountId, loginAttemptId: event.loginAttemptId,
              state: 'disconnected', message: 'A different LINE account was scanned; the Agent account was not changed.' });
            options.publish?.({ type: 'agentIdentityMismatch', accountId: event.accountId, loginAttemptId: event.loginAttemptId,
              oldDisplayName, scannedDisplayName });
          } else options.publish?.({ type: 'lineLoginState', accountId: event.accountId, loginAttemptId: event.loginAttemptId,
            state: 'degraded', message: sameAsAdmin
              ? '這個 LINE 帳號已被設為主要管理者，Agent 不能與主要管理者是同一個帳號，請改用另一個 LINE 帳號登入 Agent。'
              : 'LINE MID does not match the reserved account role or verified Primary Admin binding.' });
          await getPublishSnapshot()();
        });
      }
      return;
    }
    if (!getLineService().isCurrentWorkerEvent(instance, event)) return;
    if (event.type === 'qr') {
      if (event.code.length > 2048) throw new Error('QR payload exceeds the local rendering limit');
      const imageDataUrl = await toDataURL(event.code, { type: 'image/png', width: 320, margin: 2, errorCorrectionLevel: 'M' });
      if (!getLineService().isCurrentWorkerEvent(instance, event)) return;
      if (imageDataUrl.length > 256_000 || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(imageDataUrl)) {
        throw new Error('QR payload could not be encoded safely');
      }
      options.publish?.({ type: 'lineQr', accountId: event.accountId, loginAttemptId: event.loginAttemptId, imageDataUrl });
    }
    if (event.type === 'pin') options.publish?.({ type: 'linePin', accountId: event.accountId, loginAttemptId: event.loginAttemptId, pin: event.pin });
    if (event.type === 'login') {
      if (!getLineService().isCurrentWorkerEvent(instance, event)) return;
      completedLoginAttempts.set(event.accountId, event.loginAttemptId);
      phoneRegisteredByAccount.delete(event.accountId);
      await updateChatResourceReadiness(instance, event);
      await noteOwnAvatarAccountConnected(event.accountId);
      options.publish?.({ type: 'lineLoginState', accountId: event.accountId, loginAttemptId: event.loginAttemptId, state: 'connected', message: null });
      await getPublishSnapshot()();
    }
    if (event.type === 'status') {
      if (event.state === 'ready') {
        await updateChatResourceReadiness(instance, event);
        await noteOwnAvatarAccountConnected(event.accountId);
      }
      if (event.state === 'ready') await getAttachmentService().recover(event.accountId);
      options.publish?.({ type: 'lineLoginState', accountId: event.accountId,
        loginAttemptId: loginAttempts.get(event.accountId) ?? null,
        state: event.state === 'ready' ? 'connected' : event.state === 'degraded' || event.state === 'PROTOCOL_UNVERIFIED' ? 'degraded' : event.state === 'connecting' ? 'connecting' : 'disconnected', message: event.message });
      await getPublishSnapshot()();
    }
    if (event.type === 'error') {
      recordWorkerDiagnostic(options, event);
      return;
    }
    if (event.type === 'sendResult' || event.type === 'unsendResult' || event.type === 'addFriendResult'
      || event.type === 'ownProfileResult') recordKnownServerResult(options, event);
    if (event.type === 'conversationCatalog') await getPublishSnapshot()();
    if (event.type === 'catalogRefreshStatus') {
      recordWorkerDiagnostic(options, event);
      await getPublishSnapshot()();
    }
    if (event.type === 'syncConfirmed') {
      await getPublishSnapshot()().catch(() => undefined);
      return;
    }
    if (event.type === 'historyResult') {
      options.publish?.({ type: 'lineHistorySynced', requestId: event.requestId,
        accountId: event.accountId, chatType: event.chatType, chatId: event.chatId, nextCursor: event.nextCursor });
      for (const messageId of insertedMessageIds ?? []) {
        const key = { accountId: event.accountId, chatType: event.chatType, chatId: event.chatId } as const;
        const conversation = await health.conversation(key);
        if (conversation) options.publish?.({ type: 'messageStored', key, messageId, conversation });
      }
      await getPublishSnapshot()();
    }
    if (event.type === 'batch' || event.type === 'squareBatch') {
      const inserted = new Set(insertedMessageIds ?? []);
      const latestByConversation = new Map<string, typeof event.envelopes[number]>();
      for (const envelope of event.envelopes) if (inserted.has(envelope.messageId)) {
        latestByConversation.set(JSON.stringify([envelope.accountId, envelope.chatType, envelope.chatId]), envelope);
      }
      for (const envelope of latestByConversation.values()) {
        const key = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId } as const;
        const conversation = await health.conversation(key);
        if (conversation) options.publish?.({ type: 'messageStored', key, messageId: envelope.messageId, conversation });
      }
      todoJudge.kick();
    }
  }

  return { handleWorkerEvent };
}
