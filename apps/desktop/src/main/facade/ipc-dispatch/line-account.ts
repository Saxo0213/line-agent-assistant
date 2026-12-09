import type { AccountRepository, ExternalMonitorRepository, SettingsRepository } from '@line-agent/database';
import { diagnosticFailure } from '@line-agent/contracts';
import type { IpcEvent, IpcRequest, IpcResult, LineTransportKind, LineWorkerCommand, LineWorkerEvent, WorkerBinding } from '@line-agent/contracts';
import { PRIMARY_ADMIN_LINE_LOGIN_ENABLED } from '../../../primary-admin-line-login.js';
import { AdminChangeError } from '../../services/admin-pairing-service.js';
import type { AdminPairingService } from '../../services/admin-pairing-service.js';
import type { OfficialBuildTrustService } from '../../services/official-build-trust.js';
import type { OfficialDownloadBridgeService } from '../../services/official-download-bridge/official-download-bridge-service.js';
import type { AccountSupervisor, LineService } from '../../services/line-service.js';
import { AUDIT_ERROR_CODES } from '../../services/operational-audit.js';
import type { AuditErrorCode, OperationalAudit } from '../../services/operational-audit.js';
import { pickWorkerBinding } from '../../worker-binding-fields.js';
import type { ChromeLtsmUnavailableStatus, LineServerErrorCode } from '@line-agent/contracts';
import { resolveLineTransport, safeErrorCode } from '@line-agent/contracts';
import type { createCoalescedSnapshotPublisher } from '../../domain-event-publisher.js';
import type { ExternalImportPurge } from '../external-monitor/import-purge.js';

const LINE_ACCOUNT_REQUEST_TYPE_LIST = [
  'lineStart', 'refreshLineCatalog', 'externalImportStop', 'externalImportCancel', 'externalImportStart',
  'previewExternalAdminBinding', 'startExternalMonitorAsAdmin', 'officialLineApproveSigner', 'lineLogout',
  'lineSetAutoLogin', 'lineBeginAdminPairing', 'lineBeginAdminChange', 'lineCancelAdminChange',
  'adminDownloadBridgeSetAutoDownload', 'adminDownloadBridgeSetIntervals', 'adminDownloadBridgeSetDownloadEnabled',
  'adminDownloadBridgeStart', 'adminDownloadBridgeRefreshQr', 'adminDownloadBridgeClear', 'switchControl',
] as const;

/** The request types that the line account handler serves. */
export const LINE_ACCOUNT_REQUEST_TYPES: ReadonlySet<string> = new Set<string>(LINE_ACCOUNT_REQUEST_TYPE_LIST);

export type LineAccountRequest = Extract<IpcRequest, { type: typeof LINE_ACCOUNT_REQUEST_TYPE_LIST[number] }>;

export function isLineAccountRequest(request: IpcRequest): request is LineAccountRequest {
  return LINE_ACCOUNT_REQUEST_TYPES.has(request.type);
}

/** Shortest gap between two user-started catalog refreshes of one account. */
const CATALOG_REFRESH_MIN_GAP_MS = 60_000;

type Bound = WorkerBinding & { mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED' };
type SendResult = Extract<LineWorkerEvent, { type: 'sendResult' }>;

/** The values that the line account handler reads. */
export interface LineAccountDispatchDeps {
  /** A getter: the publisher is set after the facade is built. */
  publishSnapshot: () => ReturnType<typeof createCoalescedSnapshotPublisher>;
  /** A getter: the service is set after the facade is built. */
  lineService: () => Pick<LineService, 'requestLogout'>;
  /** A getter: the bridge is set after the facade is built. */
  downloadBridge: () => Pick<OfficialDownloadBridgeService, 'clear' | 'installExtensionFromStore' | 'start' | 'refreshQr'> | undefined;
  /** A getter: other facade code replaces the owner. */
  externalImportOwner: () => { accountId: string } | null;
  supervisor: Pick<AccountSupervisor, 'runLifecycle' | 'binding'>;
  accounts: Pick<AccountRepository, 'getAccount' | 'resolveCapabilities' | 'setConnectionStatus' | 'setAutoLoginOnStartup'>;
  settings: Pick<SettingsRepository, 'setExternalBridgeAutoDownload' | 'setExternalBridgeDownloadIntervals' | 'setExternalBridgeDownloadEnabled'>;
  /** The holder of the runtime settings. Only the writes that the handler uses. */
  runtimeSettings: {
    set(key: 'externalBridgeAutoDownload' | 'externalBridgeDownloadEnabled', value: boolean): void;
    set(key: 'externalBridgeDownloadIntervals', value: Parameters<SettingsRepository['setExternalBridgeDownloadIntervals']>[0]): void;
  };
  externalMonitor: Pick<ExternalMonitorRepository, 'getInitialImportState' | 'beginInitialImportPurge' | 'listPendingImportPurges'>;
  /** The background deletion of the data of a cancelled first import. */
  externalImportPurge: Pick<ExternalImportPurge, 'start' | 'clearProgressLog'>;
  externalImportProgress: { get(accountId: string): { stage: string } | undefined; delete(accountId: string): unknown;
    set(accountId: string, progress: { stage: 'purging'; copiedBytes: null; totalBytes: null; committedRows: string; eligibleRows: null; message: null }): unknown };
  adminPairings: Pick<AdminPairingService, 'begin' | 'beginChange' | 'cancelChange'>;
  loginAttempts: { get(accountId: string): string | undefined };
  completedLoginAttempts: { get(accountId: string): string | undefined };
  catalogRefreshAt: { get(accountId: string): number | undefined; set(accountId: string, at: number): unknown };
  /** The facade options object. Each member is called as a method of this object, as before. */
  options: {
    audit?: Pick<OperationalAudit, 'failure'>;
    publish?: (event: IpcEvent) => void;
    officialBuildTrust?: Pick<OfficialBuildTrustService, 'approveRotation'>;
    workers: {
      binding(accountId: string): Promise<Bound | null>;
      send(command: LineWorkerCommand, signal?: AbortSignal): Promise<SendResult>;
    };
  };
  stopExternalImportForAccount: (accountId: string) => Promise<void>;
  chromeLtsmBlock: (lineTransport: LineTransportKind | undefined) => Promise<ChromeLtsmUnavailableStatus | null>;
  chromeLtsmUnavailable: (requestId: string, status: ChromeLtsmUnavailableStatus) => IpcResult;
  transportOf: (accountId: string) => Promise<LineTransportKind>;
  startStoredAccount: (account: NonNullable<Awaited<ReturnType<AccountRepository['getAccount']>>>) => Promise<Bound>;
  beginExternalImport: (requestId: string, accountId: string) => Promise<IpcResult>;
  previewExternalAdminBinding: (requestId: string) => Promise<IpcResult>;
  startExternalMonitorAsAdmin: (requestId: string, mid: string, importHistory?: boolean) => Promise<IpcResult>;
  releaseAccountSession: (accountId: string, binding: WorkerBinding | null | undefined, loginAttemptId: string | undefined,
    initiator: 'user' | 'system') => Promise<void>;
  auditSecretClear: (accountId: string, initiator: 'user' | 'system', correlation?: { requestId?: string; loginAttemptId?: string },
    lineTransport?: LineTransportKind) => Promise<void>;
  ADMIN_MONITOR_ONLY: string;
  accepted: (requestId: string) => IpcResult;
  failure: (requestId: string, code: string, message: string, retryable?: boolean, serverErrorCode?: LineServerErrorCode) => IpcResult;
}

/** Serve one line account request. An error goes to the caller, which maps it. */
export async function handleLineAccountRequest(request: LineAccountRequest, deps: LineAccountDispatchDeps): Promise<IpcResult> {
  const { publishSnapshot, lineService, downloadBridge, externalImportOwner, supervisor, accounts, settings, runtimeSettings,
    externalMonitor, externalImportPurge, externalImportProgress, adminPairings, loginAttempts, completedLoginAttempts, catalogRefreshAt, options,
    stopExternalImportForAccount, chromeLtsmBlock, chromeLtsmUnavailable, transportOf, startStoredAccount,
    beginExternalImport, previewExternalAdminBinding, startExternalMonitorAsAdmin, releaseAccountSession, auditSecretClear,
    ADMIN_MONITOR_ONLY, accepted, failure } = deps;
  const requestId = request.requestId;
  if (request.type === 'lineStart') {
    return await supervisor.runLifecycle(async () => {
      const account = await accounts.getAccount(request.accountId);
      if (!account) { await stopExternalImportForAccount(request.accountId); return failure(request.requestId, 'ACCOUNT_NOT_FOUND', 'LINE account not found.'); }
      if (!PRIMARY_ADMIN_LINE_LOGIN_ENABLED && account.productRole === 'PRIMARY_ADMIN') return failure(request.requestId, ADMIN_MONITOR_ONLY, 'The administrator account uses external monitoring only.');
      await stopExternalImportForAccount(request.accountId);
      if (!account.productRole) return failure(request.requestId, 'ACCOUNT_ROLE_UNCLASSIFIED', 'This account has no assigned role slot.');
      const ltsmBlock = await chromeLtsmBlock(await transportOf(account.accountId));
      if (ltsmBlock) return chromeLtsmUnavailable(request.requestId, ltsmBlock);
      await startStoredAccount(account);
      return accepted(request.requestId);
    });
  }
  if (request.type === 'refreshLineCatalog') {
    // Friends tab opened by the user: one catalog read for the account, at most one in 60 seconds. No timer sends this request.
    const account = await accounts.getAccount(request.accountId);
    const binding = account?.ownMid ? await options.workers.binding(request.accountId) : null;
    if (!binding || binding.mode === 'PAUSED') return accepted(requestId);
    const now = Date.now();
    const last = catalogRefreshAt.get(request.accountId);
    if (last !== undefined && now - last < CATALOG_REFRESH_MIN_GAP_MS) return accepted(requestId);
    catalogRefreshAt.set(request.accountId, now);
    try { await options.workers.send({ ...pickWorkerBinding(binding), type: 'refreshCatalog' }); }
    catch (error) {
      options.audit?.failure({ ...diagnosticFailure('catalog_refresh', 'execute', error), ipcAction: request.type }, { accountId: request.accountId, requestId, initiator: 'user' });
    }
    return accepted(requestId);
  }
  if (request.type === 'externalImportStop') {
    return await supervisor.runLifecycle(async () => {
      const account = await accounts.getAccount(request.accountId);
      const capability = account?.productRole === 'PRIMARY_ADMIN'
        ? await accounts.resolveCapabilities(request.accountId) : null;
      if (!account?.ownMid || account.productRole !== 'PRIMARY_ADMIN'
        || capability?.selectedSourceType !== 'EXTERNAL_MONITOR' || !capability.selectedSourceId
        || capability.selectedSourceGeneration === null) {
        return failure(request.requestId, 'EXTERNAL_MONITOR_NOT_ACTIVE', '此帳號沒有有效的外部監控檢查點。');
      }
      const state = await externalMonitor.getInitialImportState({ accountId: request.accountId,
        sourceId: capability.selectedSourceId, generation: capability.selectedSourceGeneration });
      if (!state?.initialImportComplete) {
        return failure(request.requestId, 'EXTERNAL_IMPORT_INCOMPLETE', '首次歷史匯入完成前無法關閉外部監控。');
      }
      const owner = externalImportOwner();
      if (owner && owner.accountId !== request.accountId) {
        return failure(request.requestId, 'EXTERNAL_MONITOR_BUSY', '目前由另一個帳號執行外部監控。');
      }
      if (!owner) return accepted(request.requestId);
      const stage = externalImportProgress.get(request.accountId)?.stage;
      if (stage !== 'monitoring' && stage !== 'syncing') {
        return failure(request.requestId, 'EXTERNAL_MONITOR_NOT_ACTIVE', '此帳號目前不在外部監控階段。');
      }
      await stopExternalImportForAccount(request.accountId);
      return accepted(request.requestId);
    });
  }
  if (request.type === 'externalImportCancel') {
    return await supervisor.runLifecycle(async () => {
      const account = await accounts.getAccount(request.accountId);
      if (!account?.ownMid || account.productRole !== 'PRIMARY_ADMIN') {
        return failure(request.requestId, 'EXTERNAL_MONITOR_NOT_ACTIVE', '此帳號沒有有效的外部監控檢查點。');
      }
      const selectedSource = async () => {
        const capability = await accounts.resolveCapabilities(request.accountId);
        return capability?.selectedSourceType === 'EXTERNAL_MONITOR' && capability.selectedSourceId && capability.selectedSourceGeneration !== null
          ? { sourceId: capability.selectedSourceId, generation: capability.selectedSourceGeneration } : null;
      };
      let source = await selectedSource();
      const owner = externalImportOwner();
      if (owner && owner.accountId !== request.accountId) return failure(request.requestId, 'EXTERNAL_MONITOR_BUSY', '目前由另一個帳號執行外部監控。');
      if (source) {
        const state = await externalMonitor.getInitialImportState({ accountId: request.accountId, ...source });
        if (!state) return failure(request.requestId, 'EXTERNAL_MONITOR_NOT_ACTIVE', '此帳號沒有有效的外部監控檢查點。');
        // A finished first import is never deleted by a cancel. Monitoring keeps running.
        if (state.initialImportComplete) return failure(request.requestId, 'EXTERNAL_IMPORT_ALREADY_COMPLETE', '首次歷史匯入已完成，無法取消。');
      } else if (!owner) {
        // An early failure before any source existed leaves only the failed progress entry. The cancel removes it.
        if (externalImportProgress.get(request.accountId)?.stage === 'failed') {
          // A failed deletion keeps its entry. The next start continues it.
          const pendingPurges = await externalMonitor.listPendingImportPurges();
          if (pendingPurges.some((purge) => purge.accountId === request.accountId)) {
            return failure(request.requestId, 'EXTERNAL_IMPORT_PURGING', '正在刪除已取消的匯入資料，請稍後再試。', true);
          }
          externalImportProgress.delete(request.accountId);
          await externalImportPurge.clearProgressLog().catch(() => undefined);
          await publishSnapshot()().catch(() => undefined);
          return accepted(request.requestId);
        }
        return failure(request.requestId, 'EXTERNAL_MONITOR_NOT_ACTIVE', '此帳號沒有有效的外部監控檢查點。');
      }
      // Abort the import task and wait for it. No page commit can follow.
      await stopExternalImportForAccount(request.accountId);
      // The task may have bound its source before it stopped.
      source ??= await selectedSource();
      if (!source) {
        // The import stopped before it wrote any data. Only the progress entry is left.
        externalImportProgress.delete(request.accountId);
        await externalImportPurge.clearProgressLog().catch(() => undefined);
        await publishSnapshot()().catch(() => undefined);
        return accepted(request.requestId);
      }
      try {
        const begin = await externalMonitor.beginInitialImportPurge({ accountId: request.accountId, ...source });
        // The entry exists before the answer, so the renderer never sees a gap. The purge runner updates the same entry.
        externalImportProgress.set(request.accountId, { stage: 'purging', copiedBytes: null, totalBytes: null,
          committedRows: String(begin.remainingMessages), eligibleRows: null, message: null });
        await publishSnapshot()().catch(() => undefined);
      } catch (error) {
        if (error instanceof Error && error.message === 'Completed imports cannot be cancelled') {
          return failure(request.requestId, 'EXTERNAL_IMPORT_ALREADY_COMPLETE', '首次歷史匯入已完成，無法取消。');
        }
        options.audit?.failure({ ...diagnosticFailure('external_monitor', 'persist', error), ipcAction: request.type }, { accountId: request.accountId, requestId });
        return failure(request.requestId, 'EXTERNAL_IMPORT_CANCEL_FAILED', '無法取消首次匯入，請稍後再試。', true);
      }
      // The deletion runs in the background. The progress shows the stage `purging`.
      void externalImportPurge.start({ accountId: request.accountId, ...source, initiator: 'user' });
      return accepted(request.requestId);
    });
  }
  if (request.type === 'externalImportStart') return await beginExternalImport(request.requestId, request.accountId);
  if (request.type === 'previewExternalAdminBinding') return await previewExternalAdminBinding(request.requestId);
  if (request.type === 'startExternalMonitorAsAdmin') return await startExternalMonitorAsAdmin(request.requestId, request.mid, request.importHistory);
  if (request.type === 'officialLineApproveSigner') {
    // Explicit user approval only: pins the signer recorded by the last rotation observation.
    if (!options.officialBuildTrust) return failure(requestId, 'OFFICIAL_SIGNER_UNAVAILABLE', '目前無法確認 LINE 簽署憑證。');
    try { await options.officialBuildTrust.approveRotation(); }
    catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (code === 'official_signer_not_pending') return failure(requestId, 'OFFICIAL_SIGNER_NOT_PENDING', '目前沒有待確認的 LINE 簽署憑證。');
      if (code === 'official_signer_limit') return failure(requestId, 'OFFICIAL_SIGNER_LIMIT', '已信任的 LINE 簽署憑證數量已達上限。');
      throw error;
    }
    await publishSnapshot()().catch(() => undefined);
    return accepted(requestId);
  }
  if (request.type === 'lineLogout') {
    return await supervisor.runLifecycle(async () => {
    const account = await accounts.getAccount(request.accountId);
    if (!account) return failure(request.requestId, 'ACCOUNT_NOT_FOUND', '找不到這個 LINE 帳號。');
    if (!PRIMARY_ADMIN_LINE_LOGIN_ENABLED && account.productRole === 'PRIMARY_ADMIN') return failure(request.requestId, ADMIN_MONITOR_ONLY, 'The administrator account uses external monitoring only.');
    const loginAttemptId = loginAttempts.get(request.accountId);
    if (!account.ownMid && !loginAttemptId) return failure(request.requestId, 'ACCOUNT_NOT_AUTHENTICATED', '這不是已完成登入的 LINE 帳號。');
    const binding = await options.workers.binding(request.accountId) ?? supervisor.binding(request.accountId);
    // A pending login has no server session in the worker, so the worker cannot log out. Cancel it locally.
    const loginPending = !!loginAttemptId && completedLoginAttempts.get(request.accountId) !== loginAttemptId;
    if (account.ownMid && !loginPending) {
      // The real code goes on `code`: the diagnostic reads only that field, never the message.
      if (!binding) throw Object.assign(new Error('LINE_LOGOUT_WORKER_UNAVAILABLE'), { code: 'LINE_LOGOUT_WORKER_UNAVAILABLE' });
      const logout = await lineService().requestLogout(request.accountId, binding.workerInstanceId);
      if (!logout.ok && logout.error !== 'LINE_AUTH_INVALIDATED') throw Object.assign(new Error('LINE_LOGOUT_FAILED'), { code: logout.error ?? 'LINE_LOGOUT_FAILED' });
    }
    await releaseAccountSession(request.accountId, binding, loginAttemptId, 'user');
    // A cancelled login saved no secret, and the old method keeps its own. A real logout removes only the secrets of the
    // method of the session that logged out: the worker's own method when it runs, else the stored marker.
    if (!loginPending) {
      await auditSecretClear(request.accountId, 'user', { requestId: request.requestId },
        binding ? resolveLineTransport(binding.lineTransport) : await transportOf(request.accountId));
    }
    await accounts.setConnectionStatus(request.accountId, 'disconnected');
    options.publish?.({ type: 'lineLoginState', accountId: request.accountId, loginAttemptId: null,
      state: 'disconnected', message: '已登出；聊天紀錄與附件索引均已保留。' });
    options.publish?.({ type: 'controlChanged', control: (await publishSnapshot().read()).control });
    await publishSnapshot()();
    return accepted(request.requestId);
    }).catch((error: unknown) => {
      const realCode = safeErrorCode(error);
      options.audit?.failure({ ...diagnosticFailure('revokeControl', 'execute', error), ipcAction: request.type }, { accountId: request.accountId, requestId: request.requestId },
        realCode !== undefined && realCode !== 'UNKNOWN' && AUDIT_ERROR_CODES.includes(realCode as AuditErrorCode) ? realCode as AuditErrorCode : 'UNKNOWN');
      return failure(request.requestId, 'LINE_LOGOUT_FAILED', 'LINE 登出未能安全完成，請確認帳號狀態後再試。', true);
    });
  }
  if (request.type === 'lineSetAutoLogin') {
    const account = await accounts.getAccount(request.accountId);
    if (!account) return failure(request.requestId, 'ACCOUNT_NOT_FOUND', '找不到這個 LINE 帳號。');
    if (!PRIMARY_ADMIN_LINE_LOGIN_ENABLED && request.enabled && account.productRole === 'PRIMARY_ADMIN') return failure(request.requestId, ADMIN_MONITOR_ONLY, 'The administrator account uses external monitoring only.');
    await accounts.setAutoLoginOnStartup(request.accountId, request.enabled);
    await publishSnapshot()();
    return accepted(request.requestId);
  }
  if (request.type === 'lineBeginAdminPairing') {
    const account = await accounts.getAccount(request.accountId);
    if (!account?.ownMid || account.mode !== 'ACTIVE_CONTROL') return failure(request.requestId, 'ACCOUNT_NOT_ACTIVE', '只有已登入的主操作帳號可以新增主要管理者。');
    try {
      const pairing = await adminPairings.begin(request.accountId);
      return { type: 'lineAdminPairing', requestId, ok: true, ...pairing };
    } catch (error) {
      options.audit?.failure(diagnosticFailure('ipc', 'execute', error), { requestId });
      return failure(request.requestId, 'ADMIN_ALREADY_EXISTS', '無法建立主要管理者驗證。');
    }
  }
  if (request.type === 'lineBeginAdminChange') {
    const account = await accounts.getAccount(request.accountId);
    if (account?.productRole !== 'AGENT' || !account.ownMid || account.mode !== 'ACTIVE_CONTROL') return failure(request.requestId, 'ACCOUNT_NOT_ACTIVE', '只有已登入的主操作帳號可以更換主要管理者。');
    try {
      const change = await adminPairings.beginChange(request.accountId);
      return { type: 'lineBeginAdminChange', requestId, ok: true, ...change };
    } catch (error) {
      if (error instanceof AdminChangeError) return failure(request.requestId, error.code, '尚未設定主要管理者，無法更換。');
      options.audit?.failure(diagnosticFailure('ipc', 'execute', error), { requestId });
      return failure(request.requestId, 'ADMIN_CHANGE_FAILED', '無法開始更換主要管理者。');
    }
  }
  if (request.type === 'lineCancelAdminChange') {
    adminPairings.cancelChange(request.accountId);
    return accepted(request.requestId);
  }
  if (request.type === 'adminDownloadBridgeSetAutoDownload') {
    const account = await accounts.getAccount(request.accountId);
    if (account?.productRole !== 'PRIMARY_ADMIN') return failure(request.requestId, 'ADMIN_NOT_SET', '尚未設定主要管理者。');
    await settings.setExternalBridgeAutoDownload(request.enabled);
    runtimeSettings.set('externalBridgeAutoDownload', request.enabled);
    await publishSnapshot()().catch(() => undefined);
    return accepted(request.requestId);
  }
  if (request.type === 'adminDownloadBridgeSetIntervals') {
    const account = await accounts.getAccount(request.accountId);
    if (account?.productRole !== 'PRIMARY_ADMIN') return failure(request.requestId, 'ADMIN_NOT_SET', '尚未設定主要管理者。');
    await settings.setExternalBridgeDownloadIntervals(request.intervals);
    runtimeSettings.set('externalBridgeDownloadIntervals', request.intervals);
    await publishSnapshot()().catch(() => undefined);
    return accepted(request.requestId);
  }
  if (request.type === 'adminDownloadBridgeSetDownloadEnabled') {
    const account = await accounts.getAccount(request.accountId);
    if (account?.productRole !== 'PRIMARY_ADMIN') return failure(request.requestId, 'ADMIN_NOT_SET', '尚未設定主要管理者。');
    await settings.setExternalBridgeDownloadEnabled(request.enabled);
    runtimeSettings.set('externalBridgeDownloadEnabled', request.enabled);
    await publishSnapshot()().catch(() => undefined);
    return accepted(request.requestId);
  }
  if (request.type === 'adminDownloadBridgeStart' || request.type === 'adminDownloadBridgeRefreshQr' || request.type === 'adminDownloadBridgeClear') {
    const account = await accounts.getAccount(request.accountId);
    if (account?.productRole !== 'PRIMARY_ADMIN') return failure(request.requestId, 'ADMIN_NOT_SET', '尚未設定主要管理者。');
    // One read of the getter: the bridge is set once at construction, so it does not change inside this branch.
    const bridge = downloadBridge();
    if (!bridge) return failure(request.requestId, 'DOWNLOAD_BRIDGE_UNAVAILABLE', '下載登入無法使用。');
    if (request.type === 'adminDownloadBridgeClear') {
      await bridge.clear();
      return accepted(request.requestId);
    }
    if (!account.ownMid) return failure(request.requestId, 'ADMIN_NOT_SET', '尚未設定主要管理者。');
    if (request.type === 'adminDownloadBridgeStart') {
      if (request.installExtension === true) {
        if (!await bridge.installExtensionFromStore({ accountId: account.accountId, adminMid: account.ownMid })) {
          return failure(request.requestId, 'DOWNLOAD_BRIDGE_BUSY', '下載用 Chrome 正在使用中，請先清除下載登入。');
        }
        return accepted(request.requestId);
      }
      await bridge.start({ accountId: account.accountId, adminMid: account.ownMid });
      return accepted(request.requestId);
    }
    if (!await bridge.refreshQr()) return failure(request.requestId, 'QR_REFRESH_UNAVAILABLE', '目前沒有可重新產生的 QR 碼。');
    return accepted(request.requestId);
  }
  if (request.type === 'switchControl') {
    return failure(request.requestId, 'CONTROL_SWITCH_DISABLED', 'Account control is assigned to the fixed Agent role.');
  }
  // The guard makes this line unreachable.
  throw new Error('Unreachable: unknown line account request type');
}
