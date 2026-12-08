import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { AccountRepository, AdminRepository, SettingsRepository } from '@line-agent/database';
import type { IpcEvent, LineWorkerCommand, LineWorkerEvent, WorkerBinding } from '@line-agent/contracts';
import { diagnosticFailure } from '@line-agent/contracts';
import type { Locale } from '../../../locale.js';
import type { TrackedOperationContext } from '../../tracked-operation.js';
import { AdminPairingService, type AdminChangeOutcome } from '../../services/admin-pairing-service.js';
import { linePrompt, systemPrefixed } from '../../services/line-prompts.js';
import type { OperationalAudit } from '../../services/operational-audit.js';
import type { AccountSupervisor } from '../../services/line-service.js';

type Bound = WorkerBinding & { mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED' };
type SendResult = Extract<LineWorkerEvent, { type: 'sendResult' }>;

/** The part of the facade options that the admin pairing flow reads. It reads each member at call time. */
type AdminPairingFlowOptions = {
  locale?: Locale;
  audit?: OperationalAudit;
  publish?: (event: IpcEvent) => void;
  pool: Pick<Pool, 'query'>;
  workers: {
    binding(accountId: string): Promise<Bound | null>;
    isCurrentActiveControlBinding(binding: WorkerBinding): boolean;
  };
};

export interface AdminPairingFlowDeps {
  options: AdminPairingFlowOptions;
  admins: Pick<AdminRepository, 'hasPrimary' | 'getPrimaryAdministrator' | 'getPrimaryAdministratorVersion' | 'isPrimaryAdministrator'>;
  accounts: Pick<AccountRepository, 'bindPrimaryAdministrator' | 'getAccount' | 'changePrimaryAdministrator'>;
  settings: Pick<SettingsRepository, 'setExternalBridgeAutoDownload' | 'setExternalBridgeDownloadEnabled'>;
  runtimeSettings: { set(key: 'externalBridgeAutoDownload' | 'externalBridgeDownloadEnabled', value: false): void };
  bridgeVerification: { clearCache(): void };
  runtime: { isClosing(): boolean };
  /** Late-bound: the root declares the supervisor after it creates this module. */
  supervisor: () => Pick<AccountSupervisor, 'runLifecycle'>;
  /** Late-bound: the root assigns the download bridge after it creates this module. */
  downloadBridge: () => { clear(): Promise<unknown> } | undefined;
  /** Late-bound: the snapshot publisher is created after the facade state. */
  publishSnapshot: () => () => Promise<unknown>;
  track: <T>(work: () => Promise<T>, context: TrackedOperationContext) => Promise<T>;
  stopExternalImportForAccount: (accountId: string) => Promise<void>;
  assertLineWriteAllowed: (accountId: string) => Promise<void>;
  sendLineCommand: (command: LineWorkerCommand, signal?: AbortSignal) => Promise<SendResult>;
}

export interface AdminPairingFlow {
  adminPairings: AdminPairingService;
  scheduleAdminWelcome: (accountId: string, chatId: string) => void;
  runAdminChange: (agentAccountId: string, apply: () => Promise<AdminChangeOutcome>) => void;
}

/** Owns the administrator pairing service, the one-time administrator welcome, and the administrator change run. */
export function createAdminPairingFlow(deps: AdminPairingFlowDeps): AdminPairingFlow {
  const {
    options, admins, accounts, settings, runtimeSettings, bridgeVerification, runtime, track,
    stopExternalImportForAccount, assertLineWriteAllowed, sendLineCommand,
  } = deps;
  const adminPairings = new AdminPairingService({
    hasPrimary: (accountId) => admins.hasPrimary(accountId),
    bindPrimary: (accountId, chatId, userId) => accounts.bindPrimaryAdministrator(accountId, chatId, userId),
  }, undefined, undefined, {
    store: {
      getPrimary: (accountId) => admins.getPrimaryAdministrator(accountId),
      getVersion: (accountId) => admins.getPrimaryAdministratorVersion(accountId),
      isPrimaryAdministrator: (accountId, chatId, userId) => admins.isPrimaryAdministrator(accountId, chatId, userId),
      ownMid: async (accountId) => (await accounts.getAccount(accountId))?.ownMid ?? null,
      change: (input) => accounts.changePrimaryAdministrator(input),
    },
    // Code 2 is shown by the renderer only. The Agent sends no LINE message at this stage.
    onProgress: (event) => {
      if (runtime.isClosing())return;
      if (event.type === 'await_new') options.publish?.({ type: 'adminChangeProgress', accountId: event.accountId, stage: 'await_new',
        token: event.token, expiresAt: event.expiresAt });
      else if (event.type === 'expired') options.publish?.({ type: 'adminChangeProgress', accountId: event.accountId, stage: 'expired' });
      else options.publish?.({ type: 'adminChangeProgress', accountId: event.accountId, stage: 'failed', code: event.code });
    },
    // The old administrator account stops reading before its role moves; the caller holds the lifecycle lock.
    prepare: async () => {
      const holder = await options.pool.query<{ account_id: string }>("SELECT account_id FROM line_accounts WHERE product_role='PRIMARY_ADMIN'");
      for (const row of holder.rows) await stopExternalImportForAccount(row.account_id);
    },
  });
  /** One-time administrator welcome in the direct chat of the new administrator. Same no-retry rules as the first pairing. */
  const scheduleAdminWelcome = (accountId: string, chatId: string): void => {
    if (runtime.isClosing())return;
    void track(async () => {
      if (runtime.isClosing())return;
      const binding = await options.workers.binding(accountId);
      if (!binding || binding.mode !== 'ACTIVE_CONTROL'
        || !options.workers.isCurrentActiveControlBinding(binding)) {
        console.warn('[admin-pairing] welcome send skipped: binding unavailable');
        return;
      }
      if (runtime.isClosing() ||!options.workers.isCurrentActiveControlBinding(binding)) return;
      try {
        await assertLineWriteAllowed(accountId);
        if (runtime.isClosing() ||!options.workers.isCurrentActiveControlBinding(binding)) return;
        const result = await sendLineCommand({ type: 'sendText', ...binding, accountId,
          requestId: randomUUID(), chatType: 'direct', chatId,
          text: systemPrefixed(options.locale ?? 'en', linePrompt(options.locale ?? 'en', 'adminWelcome')), replyToMessageId: null });
        if (result.status !== 'sent') console.warn('[admin-pairing] welcome send did not report sent');
      } catch (error) {
        options.audit?.failure(diagnosticFailure('sendText', 'execute', error),
          { accountId, initiator: 'system', background: true }, 'MESSAGE_SEND_FAILED');
        console.warn('[admin-pairing] welcome send failed');
      }
    }, { operation: 'line_ingest', identity: { accountId, background: true } })
      .catch(() => console.warn('[admin-pairing] welcome send failed'));
  };
  /** Runs the claimed administrator change outside the ingest path, under the lifecycle lock. Real error codes reach the renderer. */
  const runAdminChange = (agentAccountId: string, apply: () => Promise<AdminChangeOutcome>): void => {
    if (runtime.isClosing())return;
    void track(async () => {
      let outcome: AdminChangeOutcome;
      try { outcome = await deps.supervisor().runLifecycle(apply); }
      catch (error) {
        options.audit?.failure(diagnosticFailure('database', 'persist', error), { accountId: agentAccountId, initiator: 'system', background: true });
        const code = error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.message) ? error.message : 'ADMIN_CHANGE_FAILED';
        options.publish?.({ type: 'adminChangeProgress', accountId: agentAccountId, stage: 'failed', code });
        return;
      }
      if (!outcome.ok) {
        options.publish?.({ type: 'adminChangeProgress', accountId: agentAccountId, stage: 'failed', code: outcome.code });
        return;
      }
      // The download login belongs to the former administrator. Close Chrome and delete its profile.
      await deps.downloadBridge()?.clear().catch(() => console.warn('[admin-change] download bridge clear failed'));
      // The automatic download toggle belongs to the former administrator setup. It goes back to off.
      runtimeSettings.set('externalBridgeAutoDownload', false);
      await settings.setExternalBridgeAutoDownload(false).catch(() => console.warn('[admin-change] auto download reset failed'));
      // The download switch and the verification counts belong to the former administrator too.
      runtimeSettings.set('externalBridgeDownloadEnabled', false);
      bridgeVerification.clearCache();
      await settings.setExternalBridgeDownloadEnabled(false).catch(() => console.warn('[admin-change] download switch reset failed'));
      await deps.publishSnapshot()().catch(() => console.warn('[admin-change] snapshot publish failed'));
      options.publish?.({ type: 'adminChangeProgress', accountId: agentAccountId, stage: 'completed',
        newAdminName: outcome.displayName });
      scheduleAdminWelcome(agentAccountId, outcome.newUserId);
    }, { operation: 'line_ingest', identity: { accountId: agentAccountId, background: true } })
      .catch(() => console.warn('[admin-change] change failed'));
  };
  return { adminPairings, scheduleAdminWelcome, runAdminChange };
}
