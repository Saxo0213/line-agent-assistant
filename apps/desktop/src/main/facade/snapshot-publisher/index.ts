import type { AccountRepository, BridgeVerificationCounts, SettingsRepository } from '@line-agent/database';
import type { AppSnapshot, DownloadBridgeIntervals, LineAccountSummary, LineTransportKind, WorkerBinding } from '@line-agent/contracts';
import type { HealthService } from '../../services/health-service.js';
import type { OfficialBuildTrustService } from '../../services/official-build-trust.js';
import type { OfficialDownloadBridgeService } from '../../services/official-download-bridge/official-download-bridge-service.js';
import type { AccountSourceService } from '../../services/account-source-service.js';

type ExternalImportProgress = NonNullable<LineAccountSummary['externalImportProgress']>;
type BridgeVerificationKindSummary = BridgeVerificationCounts['image'] & { threshold: number; open: boolean };

/** The part of the facade options that the snapshot builder reads. */
type SnapshotBuilderOptions = {
  officialBuildTrust?: Pick<OfficialBuildTrustService, 'state'>;
  createOfficialSnapshotImporter?: unknown;
  workers: {
    binding(accountId: string): Promise<(WorkerBinding & { mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED' }) | null>;
    isCurrentManualSendBinding(binding: WorkerBinding): boolean;
  };
};

export interface SnapshotBuilderDeps {
  health: Pick<HealthService, 'snapshot'>;
  options: SnapshotBuilderOptions;
  accounts: Pick<AccountRepository, 'getAccount' | 'listAuthenticatedAccounts' | 'resolveCapabilities'>;
  settings: Pick<SettingsRepository, 'getAgentAutoFailoverEnabled'>;
  /** A hoisted function declaration of the facade. */
  externalAdminAuthorized: (agent: { accountId: string } | undefined, ownMid: string) => Promise<boolean>;
  /** A hoisted function declaration of the facade. */
  transportOf: (accountId: string) => Promise<LineTransportKind>;
  externalImportProgress: Map<string, ExternalImportProgress>;
  /** Reads the checkpoint of a source. True when the first import is complete, false when it is not, null when there is no checkpoint. */
  initialImportComplete: (accountId: string, sourceId: string, generation: number) => Promise<boolean | null>;
  phoneRegisteredByAccount: Map<string, boolean | null>;
  bridgeVerificationSummary: (accountId: string) => Promise<{ image: BridgeVerificationKindSummary; file: BridgeVerificationKindSummary; video: BridgeVerificationKindSummary }>;
  runtimeSettings: {
    get(key: 'externalBridgeAutoDownload' | 'externalBridgeDownloadEnabled' | 'addFriendBasisEnabled'): boolean;
    get(key: 'externalBridgeDownloadIntervals'): DownloadBridgeIntervals;
  };
  /** Late-bound: the importer is replaced when a start creates it again. */
  officialImporter: () => { readOfficialSnapshot?: unknown; readOfficialMonitor?: unknown } | undefined;
  /** Late-bound: the owner of the running external import changes while the facade runs. */
  externalImportOwner: () => unknown;
  /** Late-bound: the LINE service is created after the snapshot publisher. */
  lineService: () => { isAuthenticatedReady(binding: WorkerBinding): boolean };
  /** Late-bound: the download bridge is created only when a bridge root exists. */
  downloadBridge: () => Pick<OfficialDownloadBridgeService, 'status'> | undefined;
  /** Late-bound: the account source service is created only when an accounts directory exists. */
  accountSourceService: () => Pick<AccountSourceService, 'list'> | null;
}

/** Returns the async builder of the app snapshot. The builder runs on every publish and reads the late-bound values at call time. */
export function createSnapshotBuilder(deps: SnapshotBuilderDeps): () => Promise<AppSnapshot> {
  const { health, options, accounts, settings, externalAdminAuthorized, transportOf, externalImportProgress, initialImportComplete, phoneRegisteredByAccount,
    bridgeVerificationSummary, runtimeSettings, officialImporter, externalImportOwner, lineService, downloadBridge, accountSourceService } = deps;
  return async () => {
    const snapshot = await health.snapshot();
    const buildTrustState = options.officialBuildTrust ? await options.officialBuildTrust.state().catch(() => null) : null;
    const officialBuildFor = (account: { productRole?: string | null | undefined }) => account.productRole === 'PRIMARY_ADMIN' && buildTrustState?.lastObserved
      ? { officialLineBuild: { version: buildTrustState.lastObserved.version, status: buildTrustState.lastObserved.verdict } } : {};
    /** Only the Primary Admin account has the field. One plain checkpoint read per snapshot. Any other case, or a failed read, leaves the field out. */
    const firstImportFor = async (account: { accountId: string; productRole?: string | null | undefined }): Promise<{ firstImportComplete?: boolean }> => {
      if (account.productRole !== 'PRIMARY_ADMIN') return {};
      try {
        const capability = await accounts.resolveCapabilities(account.accountId);
        if (capability?.selectedSourceType !== 'EXTERNAL_MONITOR' || capability.sourceState !== 'ACTIVE'
          || !capability.selectedSourceId || capability.selectedSourceGeneration === null) return {};
        const complete = await initialImportComplete(account.accountId, capability.selectedSourceId, capability.selectedSourceGeneration);
        return complete === null ? {} : { firstImportComplete: complete };
      } catch { return {}; }
    };
    const accountsWithManualSend = await Promise.all(snapshot.accounts.map(async (account) => {
      const firstImport = await firstImportFor(account);
      if (account.status !== 'connected') {
        const [stored, agentAccount] = await Promise.all([accounts.getAccount(account.accountId),
          account.productRole === 'PRIMARY_ADMIN' ? accounts.listAuthenticatedAccounts() : Promise.resolve([])]);
        const agent = agentAccount.find((item) => item.productRole === 'AGENT');
        const verifiedBinding = !!stored?.ownMid && await externalAdminAuthorized(agent, stored.ownMid);
        const capability = await accounts.resolveCapabilities(account.accountId);
        // A missing importer with a factory counts as available: the start tries to create it again.
        const importer = officialImporter();
        const canStartExternalImport = (importer ? !!importer.readOfficialSnapshot && !!importer.readOfficialMonitor
          : options.createOfficialSnapshotImporter !== undefined) && account.productRole === 'PRIMARY_ADMIN'
          && verifiedBinding && account.status === 'disconnected' && !externalImportOwner();
        return { ...account, canSendManually: false, canStartExternalImport, hasVerifiedLineIdentity: !!stored?.ownMid,
          externalImportProgress: externalImportProgress.get(account.accountId) ?? null, ...officialBuildFor(account), ...firstImport };
      }
      const [stored, capabilities, binding] = await Promise.all([
        accounts.getAccount(account.accountId), accounts.resolveCapabilities(account.accountId), options.workers.binding(account.accountId),
      ]);
      const canSendManually = !!stored?.ownMid && (stored.productRole === 'AGENT' || stored.productRole === 'PRIMARY_ADMIN')
        && stored.mode !== 'PAUSED' && capabilities?.canWriteLine === true && !!binding
        && binding.mode !== 'PAUSED' && lineService().isAuthenticatedReady(binding)
        && options.workers.isCurrentManualSendBinding(binding);
      return { ...account, canSendManually, canStartExternalImport: false, hasVerifiedLineIdentity: !!stored?.ownMid,
        externalImportProgress: externalImportProgress.get(account.accountId) ?? null, ...officialBuildFor(account), ...firstImport };
    }));
    // Every device other than the default DESKTOPWIN shows its device value; DESKTOPWIN leaves the field absent.
    const accountsWithTransport = await Promise.all(accountsWithManualSend.map(async (account) => {
      const kind = await transportOf(account.accountId);
      const phone = account.status === 'connected' ? phoneRegisteredByAccount.get(account.accountId) : undefined;
      const withPhone = phone === undefined ? account : { ...account, phoneRegistered: phone };
      return kind === 'DESKTOPWIN' ? withPhone : { ...withPhone, lineTransport: kind };
    }));
    const bridgeStatus = downloadBridge()?.status();
    const accountsWithBridge = await Promise.all(accountsWithTransport.map(async (account) => account.productRole === 'PRIMARY_ADMIN' && downloadBridge()
      ? { ...account, downloadBridge: bridgeStatus?.accountId === account.accountId
        ? { state: bridgeStatus.state, ...(bridgeStatus.code ? { code: bridgeStatus.code } : {}),
          ...(bridgeStatus.detail ? { detail: bridgeStatus.detail } : {}),
          ...(bridgeStatus.qrExpiresAt !== undefined ? { qrExpiresAt: bridgeStatus.qrExpiresAt } : {}),
          ...(bridgeStatus.identity ? { identity: bridgeStatus.identity } : {}), autoDownload: runtimeSettings.get('externalBridgeAutoDownload'),
          downloadEnabled: runtimeSettings.get('externalBridgeDownloadEnabled'), intervals: runtimeSettings.get('externalBridgeDownloadIntervals'), verification: await bridgeVerificationSummary(account.accountId) }
        : { state: 'not_configured' as const, autoDownload: runtimeSettings.get('externalBridgeAutoDownload'),
          downloadEnabled: runtimeSettings.get('externalBridgeDownloadEnabled'), intervals: runtimeSettings.get('externalBridgeDownloadIntervals'), verification: await bridgeVerificationSummary(account.accountId) } }
      : account));
    const sourceService = accountSourceService();
    const agentAccountSources = sourceService ? await sourceService.list().catch(() => null) : null;
    const agentAutoFailoverEnabled = agentAccountSources ? await settings.getAgentAutoFailoverEnabled().catch(() => null) : null;
    return { ...snapshot, accounts: accountsWithBridge, ...(agentAccountSources ? { agentAccountSources } : {}), ...(agentAutoFailoverEnabled !== null ? { agentAutoFailoverEnabled } : {}),
      addFriendBasisEnabled: runtimeSettings.get('addFriendBasisEnabled') };
  };
}
