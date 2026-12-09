import type { Pool } from 'pg';
import type { AccountRepository, ExternalMonitorRepository } from '@line-agent/database';
import type { IpcResult } from '@line-agent/contracts';
import { diagnosticFailure, safeErrorCode } from '@line-agent/contracts';
import type { OperationalAudit } from '../../services/operational-audit.js';
import type { TrackedOperationContext } from '../../tracked-operation.js';
import { createFirstImportProgressLog } from '../../services/first-import-progress-log.js';
import {
  classifyExternalMonitorFailure, ExternalMonitorDiagnosticFailure, externalMonitorDatabaseFailure, externalMonitorFailureDetail,
  externalMonitorProgressMessage, type ExternalMonitorDiagnosticProducer, type recordExternalMonitorDiagnostic as persistExternalMonitorDiagnostic,
} from '../../services/external-monitor-diagnostics.js';
import { importCursor, sameJsonValue, toExternalObservation } from './observation.js';
import type { DirectMonitorRunInput, ExternalImportProgress, ExternalMonitorImporter } from './dispatch-loop.js';

type ExternalImportOwner = { accountId: string; abort: AbortController; task?: Promise<unknown> } | null;

export interface ExternalImportDeps {
  options: {
    pool: Pool; audit?: OperationalAudit; externalMonitorDiagnosticPath?: string; externalImportProgressPath?: string;
    workers: { binding(accountId: string): Promise<unknown> };
  };
  runtime: { isClosing(): boolean };
  accounts: AccountRepository;
  externalMonitor: ExternalMonitorRepository;
  supervisor: { runLifecycle<T>(operation: () => Promise<T>): Promise<T> };
  loginAttempts: { has(accountId: string): boolean };
  /** The progress map stays in the facade, which also reads it for the account snapshot. */
  externalImportProgress: Map<string, ExternalImportProgress>;
  failure: (requestId: string, code: string, message: string, retryable?: boolean) => IpcResult;
  accepted: (requestId: string) => IpcResult;
  track: <T>(work: () => Promise<T>, context: TrackedOperationContext) => Promise<T>;
  /** A function declaration of the facade. It reads the importer state when it is called. */
  ensureOfficialSnapshotImporter: () => Promise<ExternalMonitorImporter | undefined>;
  /** A function declaration of the facade. */
  externalAdminAuthorized: (agent: { accountId: string } | undefined, ownMid: string) => Promise<boolean>;
  /** Function declarations of the facade. The retry timer state stays in the facade. */
  clearMonitorRetry: () => void;
  scheduleMonitorRetry: (code: string | null | undefined) => void;
  /** The facade wrapper: the first argument is the safe error code for the audit row. */
  recordExternalMonitorDiagnostic: (errorCode: string | undefined,
    ...args: Parameters<typeof persistExternalMonitorDiagnostic>) => Promise<void>;
  runDirectMonitor: (input: DirectMonitorRunInput) => Promise<void>;
  /** Late-bound: the official importer changes when the importer is created again. */
  officialImporter: () => ExternalMonitorImporter | undefined;
  /** Late-bound: the snapshot publisher is created after the facade starts. */
  publishSnapshot: () => Promise<unknown>;
  /** The owner of the running external import stays in the facade, which also reads and writes it. */
  externalImportOwner: () => ExternalImportOwner;
  setExternalImportOwner: (owner: ExternalImportOwner) => void;
}

export interface ExternalImport {
  beginExternalImport(requestId: string, accountId: string): Promise<IpcResult>;
  resumeExternalMonitorOnStartup(producer?: ExternalMonitorDiagnosticProducer): Promise<void>;
}

/** Owns the start of the external history import and the resume of external monitoring at startup. */
export function createExternalImport(deps: ExternalImportDeps): ExternalImport {
  const { options, runtime, accounts, externalMonitor, supervisor, loginAttempts, externalImportProgress, failure, accepted, track,
    ensureOfficialSnapshotImporter, externalAdminAuthorized, clearMonitorRetry, scheduleMonitorRetry, recordExternalMonitorDiagnostic,
    runDirectMonitor } = deps;
  const publishSnapshot = (): Promise<unknown> => deps.publishSnapshot();

  async function beginExternalImport(requestId: string, accountId: string): Promise<IpcResult> {
    if (runtime.isClosing())return failure(requestId, 'SERVICE_CLOSING', 'Service is closing.');
    if (!await ensureOfficialSnapshotImporter()) return failure(requestId, 'EXTERNAL_IMPORT_UNAVAILABLE', 'LINE history import is not available in this build.');
    return supervisor.runLifecycle(async () => {
      if (deps.externalImportOwner()) return failure(requestId, 'EXTERNAL_IMPORT_BUSY', 'An official LINE import is already running.', true);
      // A cancel is deleting the data of an earlier first import. A new import waits until the deletion has finished.
      const purging = await options.pool.query('SELECT 1 FROM line_account_sources WHERE account_id=$1 AND state=\'PURGING\' LIMIT 1', [accountId]);
      if (purging.rowCount) return failure(requestId, 'EXTERNAL_IMPORT_PURGING', '正在刪除已取消的匯入資料，請稍後再試。', true);
      const account = await accounts.getAccount(accountId);
      const stored = await options.pool.query<{ status: string }>('SELECT status FROM line_accounts WHERE account_id=$1', [accountId]);
      const agent = (await accounts.listAuthenticatedAccounts()).find((item) => item.productRole === 'AGENT');
      const control = await accounts.getControlState();
      if (!account || account.productRole !== 'PRIMARY_ADMIN' || !account.ownMid || account.mode === 'ACTIVE_CONTROL'
        || stored.rows[0]?.status !== 'disconnected' || control.activeAccountId === accountId
        || !await externalAdminAuthorized(agent, account.ownMid)
        || loginAttempts.has(accountId) || await options.workers.binding(accountId)) {
        return failure(requestId, 'EXTERNAL_IMPORT_NOT_ALLOWED', 'External history import requires a verified, logged-out Primary Admin account.', false);
      }
      const capability = await accounts.resolveCapabilities(accountId);
      let previousState: Awaited<ReturnType<ExternalMonitorRepository['getInitialImportState']>> = null;
      let expectedSource: { sourceId: string; generation: number } | null = null;
      if (capability?.selectedSourceType === 'EXTERNAL_MONITOR' && capability.selectedSourceId
        && capability.selectedSourceGeneration !== null) {
        expectedSource = { sourceId: capability.selectedSourceId, generation: capability.selectedSourceGeneration };
        previousState = await externalMonitor.getInitialImportState({ accountId, ...expectedSource });
      }
      if (runtime.isClosing())return failure(requestId, 'SERVICE_CLOSING', 'Service is closing.');
      const abort = new AbortController();
      deps.setExternalImportOwner({ accountId, abort });
      clearMonitorRetry();
      const progressLog = !previousState?.initialImportComplete && options.externalImportProgressPath
        ? createFirstImportProgressLog(options.externalImportProgressPath, {
          onError: (error) => options.audit?.failure(diagnosticFailure('external_monitor', 'write', error)),
        }) : null;
      let progressLogReady = false;
      let latestCompletedPage: number | null = null;
      let lastSnapshotCopyProgress: { copiedBytes: string | null; totalBytes: string | null } | null = null;
      const setProgress = (progress: ExternalImportProgress) => {
        externalImportProgress.set(accountId, progress);
        if (progressLogReady) progressLog?.record({ stage: progress.stage, completedPage: latestCompletedPage,
          committedRows: progress.committedRows, updatedAt: new Date().toISOString() });
        void publishSnapshot().catch(() => undefined);
      };
      setProgress({ stage: 'checking_source', copiedBytes: null, totalBytes: null, committedRows: previousState?.committedCount ?? '0',
        eligibleRows: previousState?.eligibleCount ?? null, message: null });
      const task = track(async () => {
        try {
          let bound: { sourceId: string; generation: number; modeRevision: number } | null = null;
          let checkpoint: Record<string, unknown> | null = previousState?.cursor ?? null;
          let state = previousState;
          let startingCommittedCount = previousState?.committedCount ?? '0';
          let readyCursor: { createdTime: string; id: string } | null = null;
          let activeSnapshotDigest: string | null = null;
          let activeSourceIdentityDigest: string | null = null;
          if (previousState?.initialImportComplete && expectedSource) {
            let fence: Awaited<ReturnType<ExternalMonitorRepository['readBatchFence']>>;
            try {
              fence = await externalMonitor.readBatchFence({ accountId, sourceId: expectedSource.sourceId,
                generation: expectedSource.generation, signal: abort.signal });
            } catch (error) {
              throw externalMonitorDatabaseFailure(error, 'startup');
            }
            await runDirectMonitor({ accountId, ownMid: account.ownMid!, sourceId: expectedSource.sourceId,
              generation: expectedSource.generation, modeRevision: fence.expectedModeRevision,
              sourceIdentityDigest: previousState.sourceIdentityDigest, checkpoint: fence.expectedCheckpoint ?? {},
              signal: abort.signal, setProgress });
            return;
          }
          const completion = await deps.officialImporter()!.readOfficialSnapshot({
            expectedMid: account.ownMid!, signal: abort.signal,
            onProgress(progress) {
              progressLogReady = true;
              if (progress.phase === 'snapshot_copy') {
                lastSnapshotCopyProgress = { copiedBytes: progress.bytesCopied, totalBytes: progress.totalBytes };
              }
              const byteProgress = ['snapshot_hash', 'snapshot_reread'].includes(progress.phase)
                ? lastSnapshotCopyProgress ?? { copiedBytes: null, totalBytes: null }
                : { copiedBytes: progress.bytesCopied, totalBytes: progress.totalBytes };
              const stage = ['snapshot_copy', 'snapshot_hash', 'snapshot_reread'].includes(progress.phase) ? 'copying_snapshot'
                : progress.phase === 'close_line_window' ? 'closing_line_window'
                : progress.phase === 'count' ? 'counting_rows'
                  : progress.phase === 'page_read' ? 'importing_history' : 'checking_source';
              setProgress({ stage, ...byteProgress,
                committedRows: externalImportProgress.get(accountId)?.committedRows ?? state?.committedCount ?? '0',
                eligibleRows: progress.eligibleCount ?? state?.eligibleCount ?? null, message: null });
            },
            async onReady(metadata) {
              progressLogReady = true;
              if (abort.signal.aborted) throw new Error('External import cancelled.');
              activeSnapshotDigest = metadata.snapshotDigest;
              activeSourceIdentityDigest = metadata.sourceIdentityDigest;
              bound = await externalMonitor.bindVerifiedExternalSource({ accountId, ownMid: account.ownMid!,
                sourceIdentityDigest: metadata.sourceIdentityDigest, initialImport: { snapshotDigest: metadata.snapshotDigest,
                  schemaVersion: metadata.schemaVersion, highWater: metadata.highWatermark, eligibleCount: metadata.eligibleCount }, signal: abort.signal });
              state = await externalMonitor.getInitialImportState({ accountId, sourceId: bound.sourceId, generation: bound.generation, signal: abort.signal });
              if (!state || state.sourceIdentityDigest !== metadata.sourceIdentityDigest) throw new Error('Imported LINE source checkpoint could not be verified.');
              if (expectedSource && (expectedSource.sourceId !== bound.sourceId || expectedSource.generation !== bound.generation)) {
                throw new Error('LINE source identity changed. Start the import again to use its new checkpoint.');
              }
              if (state.initialImportComplete) throw new Error('Initial history import is already complete.');
              let restartFromBeginning = false;
              if (state.snapshotDigest !== metadata.snapshotDigest || state.schemaVersion !== metadata.schemaVersion
                || !sameJsonValue(state.highWater, metadata.highWatermark)
                || state.eligibleCount !== metadata.eligibleCount) {
                await externalMonitor.resetUnfinishedInitialImport({ accountId, sourceId: bound.sourceId, generation: bound.generation,
                  expectedModeRevision: bound.modeRevision, expectedCheckpoint: state.cursor, sourceIdentityDigest: metadata.sourceIdentityDigest,
                  snapshotDigest: metadata.snapshotDigest, schemaVersion: metadata.schemaVersion, highWater: metadata.highWatermark,
                  eligibleCount: metadata.eligibleCount, signal: abort.signal });
                checkpoint = {};
                restartFromBeginning = true;
                state = await externalMonitor.getInitialImportState({ accountId, sourceId: bound.sourceId, generation: bound.generation, signal: abort.signal });
                if (state?.committedCount !== '0') throw new Error('The saved snapshot changed; its unfinished rows were cleared. Start again to import the new snapshot.');
              } else checkpoint = state.cursor;
              const fence = await externalMonitor.readBatchFence({ accountId, sourceId: bound.sourceId, generation: bound.generation, signal: abort.signal });
              checkpoint = fence.expectedCheckpoint;
              if (fence.expectedModeRevision !== bound.modeRevision) throw new Error('External import account authority changed.');
              if (!sameJsonValue(checkpoint, state.cursor)) throw new Error('External import checkpoint changed before reading.');
              startingCommittedCount = state.committedCount;
              readyCursor = restartFromBeginning ? null : importCursor(checkpoint ?? {});
              if (abort.signal.aborted) throw new Error('External import cancelled.');
              setProgress({ stage: 'importing_history', copiedBytes: externalImportProgress.get(accountId)?.copiedBytes ?? null,
                totalBytes: externalImportProgress.get(accountId)?.totalBytes ?? null, committedRows: state.committedCount,
                eligibleRows: state.eligibleCount, message: null });
              return readyCursor;
            },
            async onCatalogPage(page, callbackSignal) {
              progressLogReady = true;
              if (abort.signal.aborted || callbackSignal?.aborted) throw new Error('External import cancelled.');
              if (!bound || !state || !checkpoint || !activeSnapshotDigest || !Number.isSafeInteger(page.pageNumber) || page.pageNumber < 1 ||
                !/^[0-9a-f]{64}$/.test(page.batchDigest) || page.rows.length > 1000 || (page.rows.length === 0 && page.hasMore)) {
                throw new Error('External import catalog page is malformed or arrived before source verification.');
              }
              const fence = await externalMonitor.readBatchFence({ accountId, sourceId: bound.sourceId,
                generation: bound.generation, signal: callbackSignal ?? abort.signal });
              if (!sameJsonValue(fence.expectedCheckpoint, checkpoint)) throw new Error('External import checkpoint changed during catalog commit.');
              if (fence.expectedModeRevision !== bound.modeRevision || state.sourceIdentityDigest !== activeSourceIdentityDigest ||
                state.snapshotDigest !== activeSnapshotDigest) {
                throw new Error('External import account authority changed.');
              }
              await externalMonitor.storeNativeCatalogPage({ accountId, sourceId: bound.sourceId, generation: bound.generation,
                expectedModeRevision: bound.modeRevision, expectedCheckpoint: checkpoint ?? {}, snapshotDigest: activeSnapshotDigest,
                batchId: `catalog:${page.requestId}:${page.pageNumber}:${page.batchDigest}`, records: page.rows,
                signal: callbackSignal ?? abort.signal });
            },
            async onDirectoryPage(page, callbackSignal) {
              progressLogReady = true;
              if (abort.signal.aborted || callbackSignal?.aborted) throw new Error('External import cancelled.');
              if (!bound || !state || !activeSnapshotDigest) throw new Error('External import directory page arrived before source verification.');
              const fence = await externalMonitor.readBatchFence({ accountId, sourceId: bound.sourceId,
                generation: bound.generation, signal: callbackSignal ?? abort.signal });
              if (fence.expectedModeRevision !== bound.modeRevision || state.sourceIdentityDigest !== activeSourceIdentityDigest) {
                throw new Error('External import account authority changed.');
              }
              await externalMonitor.storeNativeDirectoryPage({ accountId, sourceId: bound.sourceId, generation: bound.generation,
                expectedModeRevision: bound.modeRevision, rows: page.rows, signal: callbackSignal ?? abort.signal });
            },
            async onPage(page) {
              progressLogReady = true;
              if (abort.signal.aborted) throw new Error('External import cancelled.');
              if (!bound || !state || !checkpoint) throw new Error('External import page arrived before source verification.');
              if (page.rows.length > 2000 || (page.rows.length > 0 && page.lastCursor === null) || (page.rows.length === 0 && page.hasMore)) {
                throw new Error('External import page is malformed.');
              }
              if (page.rows.length === 0 && page.lastCursor === null && !page.hasMore) {
                // The native reader emits this terminal page when the durable
                // resume cursor already reaches the snapshot high water mark.
                // It carries no new checkpoint; keep the committed cursor and
                // count intact (which is `{}` only for a genuinely empty import).
                return;
              }
              const fence = await externalMonitor.readBatchFence({ accountId, sourceId: bound.sourceId, generation: bound.generation, signal: abort.signal });
              if (!sameJsonValue(fence.expectedCheckpoint, checkpoint)) throw new Error('External import checkpoint changed during page commit.');
              if (abort.signal.aborted) throw new Error('External import cancelled.');
              const observations = page.rows.map(toExternalObservation);
              await externalMonitor.stageAndProjectBatch({ accountId, sourceId: bound.sourceId, generation: bound.generation,
                expectedModeRevision: bound.modeRevision, expectedCheckpoint: checkpoint, batchId: `initial-${page.pageNumber}-${page.batchDigest}`,
                cursor: page.lastCursor ?? {}, initialImport: true, signal: abort.signal, observations });
              if (abort.signal.aborted) throw new Error('External import cancelled.');
              checkpoint = page.lastCursor ?? {};
              state = await externalMonitor.getInitialImportState({ accountId, sourceId: bound.sourceId, generation: bound.generation, signal: abort.signal });
              if (!state) throw new Error('External import checkpoint disappeared after commit.');
              latestCompletedPage = page.pageNumber;
              setProgress({ stage: 'importing_history', copiedBytes: externalImportProgress.get(accountId)?.copiedBytes ?? null,
                totalBytes: externalImportProgress.get(accountId)?.totalBytes ?? null, committedRows: state.committedCount,
                eligibleRows: state.eligibleCount, message: null });
            },
          });
          if (abort.signal.aborted) throw new Error('External import cancelled.');
          const suffixCountIsValid = Number.isSafeInteger(completion.rowCount) && completion.rowCount >= 0;
          const durableTotal = suffixCountIsValid
            ? (BigInt(startingCommittedCount) + BigInt(completion.rowCount)).toString() : null;
          if (!bound || !state || completion.sourceIdentityDigest !== state.sourceIdentityDigest
            || completion.snapshotDigest !== state.snapshotDigest || durableTotal !== state.committedCount
            || (state.eligibleCount !== null && state.committedCount !== state.eligibleCount)) {
            throw new Error('External import completion did not match its verified source and row count.');
          }
          const completedBinding = bound as { sourceId: string; generation: number; modeRevision: number };
          const finalCursor = completion.highWatermark ?? {};
          const fence = await externalMonitor.readBatchFence({ accountId, sourceId: completedBinding.sourceId, generation: completedBinding.generation, signal: abort.signal });
          if (!sameJsonValue(fence.expectedCheckpoint, finalCursor)) throw new Error('External import did not reach the verified high water mark.');
          if (abort.signal.aborted) throw new Error('External import cancelled.');
          await externalMonitor.completeInitialImport({ accountId, sourceId: completedBinding.sourceId, generation: completedBinding.generation,
            expectedModeRevision: completedBinding.modeRevision, expectedCheckpoint: fence.expectedCheckpoint!, finalCursor,
            highWater: completion.highWatermark, signal: abort.signal });
          if (progressLog) {
            progressLog.record({ stage: 'complete', completedPage: latestCompletedPage,
              committedRows: state.committedCount, updatedAt: new Date().toISOString() });
            await progressLog.close({ remove: true });
          }
          await runDirectMonitor({ accountId, ownMid: account.ownMid!, sourceId: completedBinding.sourceId,
            generation: completedBinding.generation, modeRevision: completedBinding.modeRevision,
            sourceIdentityDigest: state.sourceIdentityDigest, checkpoint: finalCursor, signal: abort.signal, setProgress });
        } catch (error) {
          if (abort.signal.aborted) {
            setProgress({ stage: 'complete', copiedBytes: externalImportProgress.get(accountId)?.copiedBytes ?? null,
              totalBytes: externalImportProgress.get(accountId)?.totalBytes ?? null,
              committedRows: externalImportProgress.get(accountId)?.committedRows ?? previousState?.committedCount ?? '0',
              eligibleRows: externalImportProgress.get(accountId)?.eligibleRows ?? previousState?.eligibleCount ?? null,
              message: 'External monitoring paused.' });
          } else {
            const monitorFailure = error instanceof ExternalMonitorDiagnosticFailure ? error : null;
            const safeCode = monitorFailure?.code ?? null;
            if (monitorFailure) await recordExternalMonitorDiagnostic(monitorFailure.errorCode, options.externalMonitorDiagnosticPath, monitorFailure.stage, monitorFailure.code,
              monitorFailure.detail, monitorFailure.phase, 'manual_start');
            // Every ExternalMonitorDiagnosticFailure comes from the monitor phase or from a database call. Only transient codes retry.
            scheduleMonitorRetry(safeCode);
            setProgress({ stage: 'failed', copiedBytes: externalImportProgress.get(accountId)?.copiedBytes ?? null,
              totalBytes: externalImportProgress.get(accountId)?.totalBytes ?? null,
              committedRows: externalImportProgress.get(accountId)?.committedRows ?? previousState?.committedCount ?? '0',
              eligibleRows: externalImportProgress.get(accountId)?.eligibleRows ?? previousState?.eligibleCount ?? null,
              message: monitorFailure ? externalMonitorProgressMessage(monitorFailure.code, monitorFailure.detail)
                : externalMonitorFailureDetail(error) ?? 'LINE import failed.' });
          }
        } finally {
          if (progressLog) await progressLog.close({ remove: false });
          if (deps.externalImportOwner()?.abort === abort) deps.setExternalImportOwner(null);
          await publishSnapshot().catch(() => undefined);
        }
      }, { operation: 'external_monitor', identity: { accountId, requestId } });
      deps.externalImportOwner()!.task = task;
      void task.catch(() => undefined);
      return accepted(requestId);
    });
  }

  /**
   * After a restart the progress map is empty. A first import that did not finish then shows the failed stage with the code
   * `EXTERNAL_IMPORT_INTERRUPTED`, so the user can start it again or cancel it. An existing progress entry is never replaced.
   */
  async function markInterruptedFirstImport(): Promise<void> {
    if (runtime.isClosing() || deps.externalImportOwner()) return;
    const incomplete = await options.pool.query<{ account_id: string; source_id: string; generation: string }>(
      `SELECT a.account_id,s.source_id,s.generation
      FROM line_accounts a JOIN line_account_sources s ON s.account_id=a.account_id
        AND s.source_id=a.selected_source_id AND s.generation=a.selected_source_generation
      JOIN external_source_checkpoints c ON c.account_id=a.account_id AND c.source_id=s.source_id AND c.generation=s.generation
      WHERE a.product_role='PRIMARY_ADMIN' AND s.source_type='EXTERNAL_MONITOR' AND s.state='ACTIVE'
        AND c.initial_import_complete=false ORDER BY a.account_id LIMIT 2`);
    if (incomplete.rowCount !== 1) return;
    const row = incomplete.rows[0]!;
    const generation = Number(row.generation);
    if (!Number.isSafeInteger(generation) || generation < 1 || externalImportProgress.has(row.account_id)) return;
    const state = await externalMonitor.getInitialImportState({ accountId: row.account_id, sourceId: row.source_id, generation });
    if (!state || state.initialImportComplete || runtime.isClosing() || deps.externalImportOwner() || externalImportProgress.has(row.account_id)) return;
    externalImportProgress.set(row.account_id, { stage: 'failed', copiedBytes: null, totalBytes: null,
      committedRows: state.committedCount, eligibleRows: state.eligibleCount, message: 'EXTERNAL_IMPORT_INTERRUPTED' });
    await publishSnapshot().catch(() => undefined);
  }

  async function resumeExternalMonitorOnStartup(producer: ExternalMonitorDiagnosticProducer = 'startup_resume'): Promise<void> {
    await supervisor.runLifecycle(markInterruptedFirstImport).catch(() => undefined);
    if (!deps.officialImporter()?.readOfficialMonitor) return;
    await supervisor.runLifecycle(async () => {
    if (runtime.isClosing() ||deps.externalImportOwner()) return;
    const selected = await options.pool.query<{ account_id: string; source_id: string; generation: string;
      identity_digest: string; own_mid: string }>(`SELECT a.account_id,s.source_id,s.generation,s.identity_digest,a.own_mid
      FROM line_accounts a JOIN line_account_sources s ON s.account_id=a.account_id
        AND s.source_id=a.selected_source_id AND s.generation=a.selected_source_generation
      JOIN external_source_checkpoints c ON c.account_id=a.account_id AND c.source_id=s.source_id AND c.generation=s.generation
      WHERE a.product_role='PRIMARY_ADMIN' AND a.connection_mode='EXTERNAL_MONITOR' AND a.source_transition_state='STABLE'
        AND a.mode<>'ACTIVE_CONTROL' AND a.status='disconnected' AND s.source_type='EXTERNAL_MONITOR' AND s.state='ACTIVE'
        AND c.initial_import_complete=true ORDER BY a.account_id LIMIT 2`);
    if (selected.rowCount !== 1) return;
    const candidate = selected.rows[0]!;
    const generation = Number(candidate.generation);
    if (!Number.isSafeInteger(generation) || generation < 1) return;
    const account = await accounts.getAccount(candidate.account_id);
    if (!account?.ownMid || account.ownMid !== candidate.own_mid || loginAttempts.has(candidate.account_id)
      || await options.workers.binding(candidate.account_id)) return;
    const authenticated = await accounts.listAuthenticatedAccounts();
    const agent = authenticated.find((item) => item.productRole === 'AGENT');
    const control = await accounts.getControlState();
    if (control.activeAccountId === candidate.account_id || !await externalAdminAuthorized(agent, candidate.own_mid)) return;
    let state: Awaited<ReturnType<ExternalMonitorRepository['getInitialImportState']>>;
    try {
      state = await externalMonitor.getInitialImportState({ accountId: candidate.account_id,
        sourceId: candidate.source_id, generation });
    } catch (error) {
      const diagnostic = externalMonitorDatabaseFailure(error, 'startup');
      await recordExternalMonitorDiagnostic(diagnostic.errorCode, options.externalMonitorDiagnosticPath, diagnostic.stage, diagnostic.code,
        undefined, 'facade_checkpoint_fence', producer);
      externalImportProgress.set(candidate.account_id, { stage: 'failed', copiedBytes: null, totalBytes: null,
        committedRows: '0', eligibleRows: null, message: diagnostic.code });
      await publishSnapshot().catch(() => undefined);
      scheduleMonitorRetry(diagnostic.code);
      return;
    }
    if (runtime.isClosing() ||deps.externalImportOwner() || !state?.initialImportComplete || state.sourceIdentityDigest !== candidate.identity_digest) return;
    const abort = new AbortController();
    deps.setExternalImportOwner({ accountId: candidate.account_id, abort });
    const setProgress = (progress: ExternalImportProgress) => {
      externalImportProgress.set(candidate.account_id, progress);
      void publishSnapshot().catch(() => undefined);
    };
    setProgress({ stage: 'monitoring', copiedBytes: null, totalBytes: null,
      committedRows: state.committedCount, eligibleRows: state.eligibleCount, message: null });
    const task = track(async () => {
      try {
        let fence: Awaited<ReturnType<ExternalMonitorRepository['readBatchFence']>>;
        try {
          fence = await externalMonitor.readBatchFence({ accountId: candidate.account_id, sourceId: candidate.source_id,
            generation, signal: abort.signal });
        } catch (error) {
          const failure = externalMonitorDatabaseFailure(error, 'startup');
          throw new ExternalMonitorDiagnosticFailure(failure.code, failure.stage, failure.detail, 'facade_checkpoint_fence', failure.errorCode);
        }
        await runDirectMonitor({ accountId: candidate.account_id, ownMid: candidate.own_mid, sourceId: candidate.source_id,
          generation, modeRevision: fence.expectedModeRevision,
          sourceIdentityDigest: candidate.identity_digest, checkpoint: fence.expectedCheckpoint ?? {}, signal: abort.signal, setProgress });
      } catch (error) {
        const failureStage = error instanceof ExternalMonitorDiagnosticFailure ? error.stage : 'startup';
        const failureCode = abort.signal.aborted ? null : classifyExternalMonitorFailure(error, failureStage);
        if (failureCode) await recordExternalMonitorDiagnostic(error instanceof ExternalMonitorDiagnosticFailure ? error.errorCode : safeErrorCode(error),
          options.externalMonitorDiagnosticPath, failureStage, failureCode,
          externalMonitorFailureDetail(error), error instanceof ExternalMonitorDiagnosticFailure ? error.phase : undefined, producer);
        scheduleMonitorRetry(failureCode);
        setProgress({ stage: abort.signal.aborted ? 'complete' : 'failed', copiedBytes: null, totalBytes: null,
          committedRows: state.committedCount, eligibleRows: state.eligibleCount,
          message: abort.signal.aborted || !failureCode ? 'External monitoring paused.'
            : externalMonitorProgressMessage(failureCode, externalMonitorFailureDetail(error)) });
      } finally {
        if (deps.externalImportOwner()?.abort === abort) deps.setExternalImportOwner(null);
        await publishSnapshot().catch(() => undefined);
      }
    }, { operation: 'external_monitor', identity: { accountId: candidate.account_id, background: true } });
    deps.externalImportOwner()!.task = task;
    void task.catch(() => undefined);
    });
  }

  return { beginExternalImport, resumeExternalMonitorOnStartup };
}
