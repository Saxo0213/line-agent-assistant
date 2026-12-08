import type { AccountRepository } from '@line-agent/database';
import type { IpcEvent, IpcResult, LineServerErrorCode, LineWorkerCommand, LineWorkerEvent, WorkerBinding } from '@line-agent/contracts';
import { diagnosticFailure, isLineServerErrorCode } from '@line-agent/contracts';
import type { OperationalAudit } from '../../services/operational-audit.js';
import { pickWorkerBinding } from '../../worker-binding-fields.js';

type BoundBinding = WorkerBinding & { mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED' };

/** The part of the facade options that the own-avatar refresh reads. The caller reads each member at call time. */
type OwnAvatarOptions = {
  audit?: OperationalAudit;
  publish?: (event: IpcEvent) => void;
  workers: {
    binding(accountId: string): Promise<BoundBinding | null>;
    refreshOwnProfile?(command: Extract<LineWorkerCommand, { type: 'refreshOwnProfile' }>): Promise<Extract<LineWorkerEvent, { type: 'ownProfileResult' }>>;
  };
};

export interface OwnAvatarRefresherDeps {
  accounts: AccountRepository;
  options: OwnAvatarOptions;
  isClosing: () => boolean;
  /** Late-bound: the media service is created after this module. */
  lineMedia: () => { invalidateAvatar(url: string): Promise<void> };
  /** Late-bound: the snapshot publisher is created after this module. */
  publishSnapshot: () => Promise<unknown>;
  failure: (requestId: string, code: string, message: string, retryable?: boolean, serverErrorCode?: LineServerErrorCode) => IpcResult;
}

export interface OwnAvatarRefresher {
  refreshOwnAvatar(accountId: string, requestId: string): Promise<IpcResult>;
}

/** Owns the single-flight map of own-avatar refreshes of the facade. */
export function createOwnAvatarRefresher(deps: OwnAvatarRefresherDeps): OwnAvatarRefresher {
  const { accounts, options, isClosing, failure } = deps;
  const avatarRefreshFlights = new Map<string, Promise<IpcResult>>();
  async function refreshOwnAvatar(accountId: string, requestId: string): Promise<IpcResult> {
    const currentFlight = avatarRefreshFlights.get(accountId);
    if (currentFlight) {
      const result = await currentFlight;
      return { ...result, requestId } as IpcResult;
    }
    const flight = (async (): Promise<IpcResult> => {
      if (isClosing())return failure(requestId, 'SERVICE_CLOSING', 'Service is closing.');
      const account = await accounts.getAccount(accountId);
      const capability = await accounts.resolveCapabilities(accountId);
      const binding = await options.workers.binding(accountId);
      if (!account?.ownMid || !account.productRole || !['AGENT', 'PRIMARY_ADMIN'].includes(account.productRole)
        || account.mode === 'PAUSED' || !binding
        || capability?.connectionMode !== 'SYSTEM_LOGIN' || capability.selectedSourceType === 'EXTERNAL_MONITOR'
        || capability.sourceState === 'FENCED' || capability.sourceState === 'RETIRED'
        || binding.mode === 'PAUSED' || !options.workers.refreshOwnProfile
        || !await accounts.canRefreshWorkerAvatar(binding, account.ownMid)) {
        return failure(requestId, 'LINE_PROFILE_REFRESH_UNAVAILABLE', 'A connected signed-in LINE account is required.', true);
      }
      const capturedBinding = { ...binding };
      try {
        const profile = await options.workers.refreshOwnProfile({ ...pickWorkerBinding(capturedBinding), type: 'refreshOwnProfile', requestId, timeoutMs: 15_000 });
        if (!profile.ok || profile.ownMid !== account.ownMid) return failure(requestId,
          'LINE_PROFILE_REFRESH_FAILED', profile.error === 'PROFILE_MISMATCH' ? 'The LINE account identity changed. Refresh was discarded.' : 'LINE profile could not be refreshed.', true,
          isLineServerErrorCode(profile.error) ? profile.error : undefined);
        const [current, currentCapabilities, currentBinding] = await Promise.all([
          accounts.getAccount(accountId), accounts.resolveCapabilities(accountId), options.workers.binding(accountId),
        ]);
        if (!current?.ownMid || current.ownMid !== account.ownMid || current.productRole !== account.productRole || current.mode === 'PAUSED'
          || currentBinding?.workerInstanceId !== capturedBinding.workerInstanceId
          || currentBinding.controlEpoch !== capturedBinding.controlEpoch || currentCapabilities?.connectionMode !== 'SYSTEM_LOGIN'
          || currentCapabilities.selectedSourceType === 'EXTERNAL_MONITOR'
          || currentCapabilities.sourceState !== capability.sourceState
          || currentCapabilities.selectedSourceId !== capability.selectedSourceId
          || currentCapabilities.selectedSourceGeneration !== capability.selectedSourceGeneration
          || !await accounts.canRefreshWorkerAvatar(capturedBinding, current.ownMid)) {
          return failure(requestId, 'LINE_PROFILE_REFRESH_STALE', 'The account connection changed during refresh. Try again.', true);
        }
        if (typeof profile.picturePath === 'string' && profile.picturePath.length > 0) await deps.lineMedia().invalidateAvatar(profile.picturePath);
        if (!await accounts.refreshWorkerAvatar(capturedBinding, profile.ownMid, profile.displayName, profile.picturePath)) {
          return failure(requestId, 'LINE_PROFILE_REFRESH_STALE', 'The account connection changed during refresh. Try again.', true);
        }
        await deps.publishSnapshot();
        options.publish?.({ type: 'lineAvatarRefreshed', accountId, ownMid: profile.ownMid });
        return { type: 'accepted', requestId, ok: true, ownMid: profile.ownMid };
      } catch (error) {
        options.audit?.failure(diagnosticFailure('refreshOwnProfile', 'execute', error),
          { accountId, requestId, initiator: 'user' }, 'PROFILE_REFRESH_FAILED');
        return failure(requestId, 'LINE_PROFILE_REFRESH_FAILED', 'LINE profile could not be refreshed.', true);
      }
    })();
    const tracked = flight.finally(() => { if (avatarRefreshFlights.get(accountId) === tracked) avatarRefreshFlights.delete(accountId); });
    avatarRefreshFlights.set(accountId, tracked);
    return tracked;
  }
  return { refreshOwnAvatar };
}
