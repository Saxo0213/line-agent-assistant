import { randomUUID } from 'node:crypto';
import type { AccountRepository, SettingsRepository } from '@line-agent/database';
import { CHROME_EXTENSION_STORE_URL, diagnosticFailure, isLocalAgentRoom } from '@line-agent/contracts';
import type { AgentCliProvider, AgentProvider, ChromeLtsmUnavailableStatus, IpcEvent, IpcRequest, IpcResult, LineTransportKind, LineWorkerCommand, LineWorkerEvent, WorkerBinding } from '@line-agent/contracts';
import { CHROME_EXTENSION_VERSION } from '@line-agent/line-chrome';
import { PRIMARY_ADMIN_LINE_LOGIN_ENABLED } from '../../../primary-admin-line-login.js';
import { AccountSourceServiceError } from '../../services/account-source-service.js';
import type { AccountSourceService } from '../../services/account-source-service.js';
import type { ChromeLtsmControl } from '../../services/chrome-ltsm-service.js';
import type { HealthService } from '../../services/health-service.js';
import { applyAgyInstallStatus } from '../../agy-status.js';
import type { AccountSupervisor, LineService } from '../../services/line-service.js';
import type { AuditAction, OperationalAudit } from '../../services/operational-audit.js';
import type { SecretStore } from '../../services/secret-store.js';
import type { WorkspaceAuthority } from '../../services/workspace-authority.js';
import type { createCoalescedSnapshotPublisher } from '../../domain-event-publisher.js';

const LINE_LOGIN_REQUEST_TYPE_LIST = [
  'setConversationAgent', 'setDefaultAgent', 'setWorkspace', 'agentRefreshStatus', 'agentSourceSetAutoFailover',
  'agentSourceAdd', 'agentSourceRename', 'agentSourceRemove', 'agentSourceSetDefault', 'agentSourceMove',
  'agentSourceSetFallback', 'agentSourceLogin', 'agentSourceLogout', 'agentSourceRefresh', 'agentSourceUsage',
  'agentLogin', 'agentLogout', 'getChromeLoginAvailability', 'detectChromeLtsm', 'chooseChromeLtsmFolder',
  'openChromeExtensionStore', 'lineLoginQr', 'lineReplaceAgentQr', 'lineAddAccountQr', 'lineSyncHistory',
] as const;

/** The request types that the line login handler serves. */
export const LINE_LOGIN_REQUEST_TYPES: ReadonlySet<string> = new Set<string>(LINE_LOGIN_REQUEST_TYPE_LIST);

export type LineLoginRequest = Extract<IpcRequest, { type: typeof LINE_LOGIN_REQUEST_TYPE_LIST[number] }>;

export function isLineLoginRequest(request: IpcRequest): request is LineLoginRequest {
  return LINE_LOGIN_REQUEST_TYPES.has(request.type);
}

type Bound = WorkerBinding & { mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED' };
type SendResult = Extract<LineWorkerEvent, { type: 'sendResult' }>;
type AuthStatus = { status: 'authenticated' | 'logged_out' | 'not_installed' | 'error'; detail?: string };
type AgentAccount = { id: string; kind: 'system' | 'managed' };

/** The values that the line login handler reads. */
export interface LineLoginDispatchDeps {
  /** A getter: the publisher is set after the facade is built. */
  publishSnapshot: () => ReturnType<typeof createCoalescedSnapshotPublisher>;
  /** A getter: the service is set after the facade is built. */
  lineService: () => Pick<LineService, 'requestQrLogin' | 'unbind'>;
  /** A getter: the service is set after the facade is built. */
  accountSourceService: () => AccountSourceService | null;
  supervisor: Pick<AccountSupervisor, 'runLifecycle' | 'isCurrent' | 'retireWithinLifecycle' | 'revokeControlAndCancel'>;
  accounts: Pick<AccountRepository, 'listAuthenticatedAccounts' | 'reserveAccountSlot' | 'getControlState' | 'setConnectionStatus'>;
  settings: Pick<SettingsRepository, 'setConversationAgent' | 'setAppSetting' | 'setAgentAutoFailoverEnabled'>;
  workspace: Pick<WorkspaceAuthority, 'configure'>;
  health: HealthService;
  loginAttempts: Map<string, string>;
  /** The facade options object. Each member is called as a method of this object, as before. */
  options: {
    audit?: Pick<OperationalAudit, 'failure' | 'request' | 'complete'>;
    refreshProcessEnvironment?: () => Promise<void>;
    publish?: (event: IpcEvent) => void;
    secretStore?: Pick<SecretStore, 'setTransport' | 'closeLogin'>;
    chromeLogin?: { ltsm: ChromeLtsmControl; chooseFolder(): Promise<string | null>; openStore(url: string): Promise<void> };
    agent: {
      agentRefreshStatus(provider: AgentProvider, account?: AgentAccount): Promise<AuthStatus>;
      getAuthStatus(provider: AgentProvider, account?: AgentAccount): Promise<AuthStatus>;
      health?(provider: AgentProvider): Promise<{ installed: boolean }>;
      openLogin(provider: AgentProvider, account?: AgentAccount): Promise<{ ok: boolean; detail?: string }>;
      logout(provider: AgentProvider, account?: AgentAccount): Promise<{ ok: boolean; detail?: string }>;
    };
    workers: {
      binding(accountId: string): Promise<Bound | null>;
      send(command: LineWorkerCommand, signal?: AbortSignal): Promise<SendResult>;
      stopBinding(binding: WorkerBinding): Promise<void>;
    };
  };
  quotaAccount: (provider: AgentCliProvider, sourceId?: string | null) => Promise<AgentAccount>;
  applyProviderAuthStatus: (health: HealthService, auth: AuthStatus & { provider: AgentProvider }) => void;
  reloginAccountWithQr: (accountId: string, requestId: string, requestedTransport?: LineTransportKind) => Promise<IpcResult>;
  replaceAgentAccountWithQr: (accountId: string, requestId: string, requestedTransport?: LineTransportKind) => Promise<IpcResult>;
  chromeLtsmBlock: (lineTransport: LineTransportKind | undefined) => Promise<ChromeLtsmUnavailableStatus | null>;
  chromeLtsmUnavailable: (requestId: string, status: ChromeLtsmUnavailableStatus) => IpcResult;
  transportOf: (accountId: string) => Promise<LineTransportKind>;
  stopAndClearWorkerBinding: (accountId: string, initiator: 'user' | 'system') => Promise<void>;
  startStoredAccount: (account: NonNullable<Awaited<ReturnType<AccountRepository['getAccount']>>>) => Promise<Bound>;
  auditWorkerStop: (binding: WorkerBinding, stop: () => Promise<void>, initiator?: 'user' | 'system') => Promise<void>;
  ADMIN_MONITOR_ONLY: string;
  accepted: (requestId: string) => IpcResult;
  failure: (requestId: string, code: string, message: string, retryable?: boolean) => IpcResult;
}

/** Serve one line login request. An error goes to the caller, which maps it. */
export async function handleLineLoginRequest(request: LineLoginRequest, deps: LineLoginDispatchDeps): Promise<IpcResult> {
  const { publishSnapshot, lineService, accountSourceService, supervisor, accounts, settings, workspace, health, loginAttempts, options,
    quotaAccount, applyProviderAuthStatus, reloginAccountWithQr, replaceAgentAccountWithQr, chromeLtsmBlock, chromeLtsmUnavailable,
    transportOf, stopAndClearWorkerBinding, startStoredAccount, auditWorkerStop, ADMIN_MONITOR_ONLY, accepted, failure } = deps;
  const requestId = request.requestId;
  if (request.type === 'setConversationAgent') {
    if (request.chatType !== 'direct' && request.enabled) return failure(requestId, 'ROOM_REQUIRES_CONFIRMATION', 'Group and room Agent access requires a primary-admin confirmation in that room.');
    await settings.setConversationAgent(request); await publishSnapshot()(); return accepted(request.requestId);
  }
  if (request.type === 'setDefaultAgent') { await settings.setAppSetting('default_provider', request.provider); await publishSnapshot()(); return accepted(request.requestId); }
  if (request.type === 'setWorkspace') { await workspace.configure(request.workspacePath); return accepted(request.requestId); }
  if (request.type === 'agentRefreshStatus') {
    await options.refreshProcessEnvironment?.().catch(() => undefined);
    if (request.provider === 'agy') {
      // AGY has no account source and no login probe: the status is the install state only.
      await applyAgyInstallStatus(health, options.agent);
      await publishSnapshot()();
      return accepted(request.requestId);
    }
    const auth = await options.agent.agentRefreshStatus(request.provider, await quotaAccount(request.provider));
    if (auth.status === 'error') options.audit?.failure({ ...diagnosticFailure('provider_auth', 'authenticate'), provider: request.provider });
    applyProviderAuthStatus(health, {provider:request.provider,...auth});
    await publishSnapshot()();
    return accepted(request.requestId);
  }
  if (request.type === 'agentSourceSetAutoFailover') {
    await settings.setAgentAutoFailoverEnabled(request.enabled);
    await publishSnapshot()();
    return { type: request.type, requestId, ok: true, enabled: request.enabled };
  }
  if (request.type === 'agentSourceAdd' || request.type === 'agentSourceRename' || request.type === 'agentSourceRemove'
    || request.type === 'agentSourceSetDefault' || request.type === 'agentSourceMove' || request.type === 'agentSourceSetFallback'
    || request.type === 'agentSourceLogin' || request.type === 'agentSourceLogout' || request.type === 'agentSourceRefresh'
    || request.type === 'agentSourceUsage') {
    const sourceService = accountSourceService();
    if (!sourceService) return failure(requestId, 'SERVICE_UNAVAILABLE', 'CLI 帳號功能目前無法使用。', true);
    // Audit: login and logout reuse the provider login and logout actions. The other changes use the provider status action.
    // The audit has no field for the account id or the label, so it holds the request id only.
    const providerOf = async (id: string) => (await sourceService.list()).find((row) => row.id === id)?.provider;
    const action: AuditAction | null = request.type === 'agentSourceLogin'
      ? (await providerOf(request.id)) === 'codex' ? 'agent_codex_login' : 'agent_claude_login'
      : request.type === 'agentSourceLogout'
        ? (await providerOf(request.id)) === 'codex' ? 'agent_codex_logout' : 'agent_claude_logout'
        : request.type === 'agentSourceRefresh' || request.type === 'agentSourceUsage' ? null : 'agent_provider_status';
    const correlationId = action ? options.audit?.request(action, { initiator: 'user', requestId: request.requestId, reasonCode: 'operator_action' }) : undefined;
    try {
      let result: IpcResult;
      let ok = true;
      if (request.type === 'agentSourceAdd') result = { type: request.type, requestId, ok: true, sources: await sourceService.add({ provider: request.provider, label: request.label }) };
      else if (request.type === 'agentSourceRename') result = { type: request.type, requestId, ok: true, sources: await sourceService.rename(request.id, request.label) };
      else if (request.type === 'agentSourceRemove') result = { type: request.type, requestId, ok: true, sources: await sourceService.remove(request.id) };
      else if (request.type === 'agentSourceSetDefault') result = { type: request.type, requestId, ok: true, sources: await sourceService.setDefault(request.provider, request.id) };
      else if (request.type === 'agentSourceMove') result = { type: request.type, requestId, ok: true, sources: await sourceService.move(request.id, request.direction) };
      else if (request.type === 'agentSourceSetFallback') result = { type: request.type, requestId, ok: true, sources: await sourceService.setFallbackEnabled(request.id, request.enabled) };
      else if (request.type === 'agentSourceLogin' || request.type === 'agentSourceLogout') {
        const done = request.type === 'agentSourceLogin' ? await sourceService.login(request.id) : await sourceService.logout(request.id);
        ok = done.result.ok;
        result = ok ? { type: request.type, requestId, ok: true, sources: done.sources }
          : failure(requestId, 'AGENT_AUTH_FAILED', done.result.detail ?? 'Agent 登入操作失敗。');
      } else if (request.type === 'agentSourceRefresh') {
        await options.refreshProcessEnvironment?.().catch(() => undefined);
        await sourceService.refresh(request.id);
        result = { type: request.type, requestId, ok: true, sources: await sourceService.list() };
      } else {
        const usage = await sourceService.usage(request.id, request.force);
        result = { type: 'agentSourceUsage', requestId, ok: true, sources: await sourceService.list(), usage };
      }
      if (correlationId) options.audit?.complete(correlationId, ok ? 'succeeded' : 'failed', ok
        ? { resultCode: 'agent_auth_action_completed' } : { errorCode: 'AGENT_AUTH_FAILED' });
      // The provider status follows the effective default source, which an action may have changed.
      if (request.type !== 'agentSourceUsage') {
        for (const provider of ['claude', 'codex'] as const) {
          const status = sourceService.cachedStatus((await quotaAccount(provider)).id);
          if (status) applyProviderAuthStatus(health, { provider, ...status });
        }
        await publishSnapshot()();
      }
      return result;
    } catch (error) {
      if (correlationId) options.audit?.complete(correlationId, 'failed', { errorCode: error instanceof AccountSourceServiceError ? 'UNKNOWN' : 'AGENT_AUTH_FAILED' });
      if (error instanceof AccountSourceServiceError) return failure(requestId, error.code, error.message);
      throw error;
    }
  }
  if (request.type === 'agentLogin' || request.type === 'agentLogout') {
    const action = request.type === 'agentLogin'
      ? request.provider === 'codex' ? 'agent_codex_login' : 'agent_claude_login'
      : request.provider === 'codex' ? 'agent_codex_logout' : 'agent_claude_logout';
    const correlationId = options.audit?.request(action, { initiator: 'user', requestId: request.requestId,
      reasonCode: 'operator_action' });
    let result: { ok: boolean; detail?: string };
    try {
      const account = await quotaAccount(request.provider);
      result = request.type === 'agentLogin' ? await options.agent.openLogin(request.provider, account) : await options.agent.logout(request.provider, account);
      if (correlationId) options.audit?.complete(correlationId, result.ok ? 'succeeded' : 'failed', result.ok
        ? { resultCode: 'agent_auth_action_completed' } : { errorCode: 'AGENT_AUTH_FAILED',
          diagnostic: { ...diagnosticFailure('provider_auth', 'authenticate'), provider: request.provider } });
    } catch (error) {
      if (correlationId) options.audit?.complete(correlationId, 'failed', { errorCode: 'AGENT_AUTH_FAILED',
        diagnostic: { ...diagnosticFailure('provider_auth', 'authenticate', error), provider: request.provider } });
      throw error;
    }
    const auth = await options.agent.getAuthStatus(request.provider, await quotaAccount(request.provider));
    applyProviderAuthStatus(health, { provider: request.provider, ...auth });
    await publishSnapshot()();
    return result.ok ? accepted(request.requestId) : failure(request.requestId, 'AGENT_AUTH_FAILED', result.detail ?? 'Agent 登入操作失敗。');
  }
  if (request.type === 'getChromeLoginAvailability') {
    const status = await options.chromeLogin?.ltsm.status().catch(() => null)
      ?? { kind: 'missing' as const, required: CHROME_EXTENSION_VERSION };
    return { type: 'getChromeLoginAvailability', requestId, ok: true, status };
  }
  if (request.type === 'detectChromeLtsm' || request.type === 'chooseChromeLtsmFolder') {
    if (!options.chromeLogin) return failure(requestId, 'CHROME_LOGIN_UNAVAILABLE', 'Chrome 登入在此環境不可用。');
    try {
      if (request.type === 'detectChromeLtsm') {
        return { type: 'detectChromeLtsm', requestId, ok: true, result: await options.chromeLogin.ltsm.detectAndInstall() };
      }
      const folder = await options.chromeLogin.chooseFolder();
      if (folder === null) return { type: 'chooseChromeLtsmFolder', requestId, ok: true, result: { kind: 'cancelled' } };
      return { type: 'chooseChromeLtsmFolder', requestId, ok: true, result: await options.chromeLogin.ltsm.installFromFolder(folder) };
    } catch (error) {
      options.audit?.failure({ ...diagnosticFailure('ipc', 'execute', error), ipcAction: request.type }, { requestId });
      return failure(requestId, 'CHROME_LTSM_INSTALL_FAILED', '無法讀取或複製 LINE Chrome 安全模組檔案。', true);
    }
  }
  if (request.type === 'openChromeExtensionStore') {
    if (!options.chromeLogin) return failure(requestId, 'CHROME_LOGIN_UNAVAILABLE', 'Chrome 登入在此環境不可用。');
    try { await options.chromeLogin.openStore(CHROME_EXTENSION_STORE_URL); }
    catch (error) {
      options.audit?.failure({ ...diagnosticFailure('ipc', 'execute', error), ipcAction: request.type }, { requestId });
      return failure(requestId, 'SERVICE_UNAVAILABLE', '無法開啟外部瀏覽器。', true);
    }
    return { type: 'openChromeExtensionStore', requestId, ok: true };
  }
  if (request.type === 'lineLoginQr') {
    try { return await reloginAccountWithQr(request.accountId, request.requestId, request.lineTransport); }
    catch (error) {
      options.audit?.failure({ ...diagnosticFailure('loginQr', 'dispatch', error), ipcAction: request.type }, { accountId: request.accountId, requestId: request.requestId });
      return failure(request.requestId, 'LINE_LOGIN_QR_START_FAILED', 'LINE QR 登入未能啟動，請重試。', true);
    }
  }
  if (request.type === 'lineReplaceAgentQr') {
    return await replaceAgentAccountWithQr(request.accountId, request.requestId, request.lineTransport);
  }
  if (request.type === 'lineAddAccountQr') {
    try { return await supervisor.runLifecycle(async () => {
    // Check the chosen login method before Main reserves a slot. A refused CHROMEOS login leaves no slot and no worker.
    const requestedBlock = await chromeLtsmBlock(request.lineTransport);
    if (requestedBlock) return chromeLtsmUnavailable(request.requestId, requestedBlock);
    // With a logged-in Agent, the only free slot is the Primary Admin slot. That slot uses external monitoring only.
    if (!PRIMARY_ADMIN_LINE_LOGIN_ENABLED && (await accounts.listAuthenticatedAccounts()).some((item) => item.productRole === 'AGENT')) {
      return failure(request.requestId, ADMIN_MONITOR_ONLY, 'The administrator account uses external monitoring only.');
    }
    const reserved = await accounts.reserveAccountSlot();
    if (!PRIMARY_ADMIN_LINE_LOGIN_ENABLED && reserved.productRole === 'PRIMARY_ADMIN') return failure(request.requestId, ADMIN_MONITOR_ONLY, 'The administrator account uses external monitoring only.');
    if (request.lineTransport && await transportOf(reserved.accountId) !== request.lineTransport) {
      // Stop a worker that remains from the previous login method. Then store the chosen method.
      const leftover = await options.workers.binding(reserved.accountId);
      if (leftover) await stopAndClearWorkerBinding(reserved.accountId, 'user');
      await options.secretStore?.setTransport(reserved.accountId, request.lineTransport);
    }
    const slotBlock = await chromeLtsmBlock(await transportOf(reserved.accountId));
    if (slotBlock) return chromeLtsmUnavailable(request.requestId, slotBlock);
    const account = reserved;
    const binding = await options.workers.binding(account.accountId) ?? await startStoredAccount(account);
    await publishSnapshot()();
    const loginAttemptId = randomUUID();
    loginAttempts.set(binding.accountId, loginAttemptId);
    options.publish?.({ type: 'lineLoginState', accountId: binding.accountId, loginAttemptId,
      state: 'connecting', message: null });
    try { await lineService().requestQrLogin(binding.accountId, binding.workerInstanceId, loginAttemptId); }
    catch (error) {
      if (loginAttempts.get(binding.accountId) === loginAttemptId) loginAttempts.delete(binding.accountId);
      await options.secretStore?.closeLogin(binding.accountId, binding.workerInstanceId, loginAttemptId).catch(() => undefined);
      options.audit?.failure(diagnosticFailure('loginQr', 'dispatch', error), { accountId: binding.accountId, loginAttemptId });
      options.publish?.({ type: 'lineLoginState', accountId: binding.accountId, loginAttemptId,
        state: 'degraded', message: 'LINE QR 登入啟動失敗' });
      await auditWorkerStop(binding, () => options.workers.stopBinding(binding)).catch(() => undefined);
      lineService().unbind(binding.workerInstanceId);
      if (supervisor.isCurrent(binding)) supervisor.retireWithinLifecycle(binding);
      const control = await accounts.getControlState().catch(() => null);
      if (control?.activeAccountId === binding.accountId) await supervisor.revokeControlAndCancel(control.controlEpoch).catch(() => undefined);
      await accounts.setConnectionStatus(binding.accountId, 'disconnected').catch(() => undefined);
      throw error;
    }
    return accepted(request.requestId);
    }); } catch (error) {
      options.audit?.failure({ ...diagnosticFailure('loginQr', 'dispatch', error), ipcAction: request.type }, { requestId: request.requestId });
      return failure(request.requestId, 'LINE_LOGIN_QR_START_FAILED', 'LINE QR 登入未能啟動，請重試。', true);
    }
  }
  if (request.type === 'lineSyncHistory') {
    if (isLocalAgentRoom(request)) return failure(request.requestId, 'LOCAL_ONLY', 'Agent 室沒有 LINE 歷史訊息。');
    const binding = await options.workers.binding(request.accountId);
    if (!binding) return failure(request.requestId, 'WORKER_UNAVAILABLE', 'LINE Worker 尚未啟動。', true);
    if (binding.mode === 'PAUSED') return failure(request.requestId, 'WORKER_PAUSED', 'LINE Worker 已暫停。', true);
    const { mode: _mode, ...lease } = binding;
    await options.workers.send({ type: 'history', ...lease, requestId: request.requestId,
      chatType: request.chatType, chatId: request.chatId, cursor: request.cursor, limit: request.limit });
    return accepted(request.requestId);
  }
  // The guard makes this line unreachable.
  throw new Error('Unreachable: unknown line login request type');
}
