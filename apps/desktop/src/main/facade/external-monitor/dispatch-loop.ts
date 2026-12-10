import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { ExternalDirectPollInput, ExternalDirectPollResult, ExternalMonitorRepository } from '@line-agent/database';
import type { IpcEvent, LineAccountSummary } from '@line-agent/contracts';
import { safeErrorCode } from '@line-agent/contracts';
import type { OperationalAudit } from '../../services/operational-audit.js';
import type { DirectMonitorPage, ImportCatalogPage, ImportCursor, ImportDirectoryPage, ImportProgress, ImportRow } from '../../services/js-external-reader/protocol.js';
import {
  classifyExternalMonitorFailure, clearExternalMonitorDiagnostic, ExternalMonitorDiagnosticFailure, externalMonitorDatabaseFailure,
  externalMonitorFailureDetail, type ExternalMonitorFailureDetail, type ExternalMonitorFailurePhase,
} from '../../services/external-monitor-diagnostics.js';
import { importCursor, sameJsonValue, toExternalObservation } from './observation.js';

export type ExternalImportProgress = NonNullable<LineAccountSummary['externalImportProgress']>;

/** The two reader methods that the External Monitor run uses. The facade importer type has the same signatures. */
export type ExternalMonitorImporter = {
  readOfficialSnapshot(input: {
    expectedMid: string;
    signal: AbortSignal;
    onProgress(progress: { phase: string; bytesCopied: string | null; totalBytes: string | null; rowsScanned: string | null; eligibleCount: string | null }): void;
    onReady(metadata: { sourceIdentityDigest: string; snapshotDigest: string; schemaVersion: string;
      highWatermark: { createdTime: string; id: string } | null; eligibleCount: string | null }):
      Promise<{ createdTime: string; id: string } | null> | { createdTime: string; id: string } | null;
    onCatalogPage(page: ImportCatalogPage, signal?: AbortSignal): Promise<void> | void;
    onDirectoryPage?(page: ImportDirectoryPage, signal?: AbortSignal): Promise<void> | void;
    onPage(page: { pageNumber: number; batchDigest: string; rows: readonly ImportRow[];
      lastCursor: { createdTime: string; id: string } | null; hasMore: boolean }): Promise<void> | void;
  }): Promise<{ sourceIdentityDigest: string; snapshotDigest: string; pageCount: number; rowCount: number;
    highWatermark: { createdTime: string; id: string } | null }>;
  readOfficialMonitor?(input: {
    expectedMid: string;
    sourceIdentityDigest: string;
    cursor: ImportCursor | null;
    signal: AbortSignal;
    onPhase?(phase: ExternalMonitorFailurePhase): void;
    onProgress(progress: ImportProgress): void;
    onReady?(signal?: AbortSignal): Promise<void> | void;
    onDirectoryPage?(page: ImportDirectoryPage, signal?: AbortSignal): Promise<void> | void;
    onPage(page: DirectMonitorPage, signal?: AbortSignal): Promise<ImportCursor | null> | ImportCursor | null;
  }): Promise<void>;
};

type ChangedMessages = ReadonlyArray<{ chatType: string; chatId: string; messageId: string }>;

export interface DirectMonitorDeps {
  options: { pool: Pool; audit?: OperationalAudit; publish?: (event: IpcEvent) => void; externalMonitorDiagnosticPath?: string };
  externalMonitor: ExternalMonitorRepository;
  /** A function declaration of the facade. It reads the importer state when it is called. */
  ensureOfficialSnapshotImporter: () => Promise<ExternalMonitorImporter | undefined>;
  /** Late-bound: the importer failure text changes when the importer is created again. */
  officialImporterFailure: () => ExternalMonitorFailureDetail | undefined;
  /** Sets the retry delay of the facade back to its first value. The retry timer code stays in the facade. */
  resetMonitorRetryDelay: () => void;
  /** A function declaration of the facade. */
  requestMonitorDispatch: () => void;
  todoJudge: { kick(): void };
  queueNewExternalAttachments: (accountId: string, changed: ChangedMessages) => Promise<void>;
  collectNewExternalAttachmentsLocally: (accountId: string, changed: ChangedMessages) => Promise<void>;
  sweepRecoveredExternalAttachments: (accountId: string, signal: AbortSignal) => Promise<void>;
  queueBridgeIdentityProof: (accountId: string, ownMid: string, changed: ChangedMessages) => Promise<void>;
}

export interface DirectMonitorRunInput {
  accountId: string; ownMid: string; sourceId: string; generation: number; modeRevision: number;
  sourceIdentityDigest: string; checkpoint: Record<string, unknown>; signal: AbortSignal;
  setProgress(progress: ExternalImportProgress): void;
}

/** Owns the direct monitoring run of the External Monitor and the pending window refresh of that run. */
export function createDirectMonitorRunner(deps: DirectMonitorDeps): (input: DirectMonitorRunInput) => Promise<void> {
  const { options, externalMonitor, ensureOfficialSnapshotImporter, requestMonitorDispatch, todoJudge,
    queueNewExternalAttachments, collectNewExternalAttachmentsLocally, sweepRecoveredExternalAttachments, queueBridgeIdentityProof } = deps;
  let pendingMonitorRefresh: { accountId: string; sourceId: string; generation: number; pending: boolean } | null = null;

  async function runDirectMonitor(input: {
    accountId: string; ownMid: string; sourceId: string; generation: number; modeRevision: number;
    sourceIdentityDigest: string; checkpoint: Record<string, unknown>; signal: AbortSignal;
    setProgress(progress: ExternalImportProgress): void;
  }): Promise<void> {
    const importer = (await ensureOfficialSnapshotImporter())?.readOfficialMonitor;
    let readerReady = false;
    let diagnosticPhase: ExternalMonitorFailurePhase = 'facade_checkpoint_fence';
    let readinessDiagnosticClear: Promise<void> | undefined;
    const repository = async <T>(operation: () => Promise<T>): Promise<T> => {
      try { return await operation(); } catch (error) {
        const failure = externalMonitorDatabaseFailure(error, readerReady ? 'runtime' : 'startup');
        throw new ExternalMonitorDiagnosticFailure(failure.code, failure.stage, failure.detail, diagnosticPhase, failure.errorCode);
      }
    };
    if (!importer) throw new ExternalMonitorDiagnosticFailure('external_monitor_reader_startup_failed', 'startup',
      deps.officialImporterFailure(), 'reader_resource_verification');
    const committer: Pick<ExternalMonitorRepository, 'commitDirectPoll'> = externalMonitor;
    let checkpoint = input.checkpoint;
    // The first complete native polling round establishes the monitor high-water mark.
    // Pages within that round remain archive-only, even when the reader paginates.
    let firstMonitorRoundComplete = false;
    const initialState = await repository(() => externalMonitor.getInitialImportState({ accountId: input.accountId, sourceId: input.sourceId,
      generation: input.generation, signal: input.signal }));
    if (!initialState?.initialImportComplete || initialState.sourceIdentityDigest !== input.sourceIdentityDigest) {
      throw new ExternalMonitorDiagnosticFailure('external_monitor_checkpoint_changed', 'startup', undefined, 'facade_checkpoint_fence');
    }
    input.setProgress({ stage: 'monitoring', copiedBytes: null, totalBytes: null,
      committedRows: initialState.committedCount, eligibleRows: initialState.eligibleCount, message: null });
    if (!pendingMonitorRefresh || pendingMonitorRefresh.accountId !== input.accountId
      || pendingMonitorRefresh.sourceId !== input.sourceId || pendingMonitorRefresh.generation !== input.generation) {
      pendingMonitorRefresh = { accountId: input.accountId, sourceId: input.sourceId, generation: input.generation, pending: false };
    }
    try { await importer({
      expectedMid: input.ownMid, sourceIdentityDigest: input.sourceIdentityDigest,
      cursor: importCursor(checkpoint) as ImportCursor | null, signal: input.signal,
      onPhase: (phase) => { diagnosticPhase = phase; },
      onReady: () => {
        if (input.signal.aborted) return;
        readerReady = true;
        readinessDiagnosticClear = clearExternalMonitorDiagnostic(options.externalMonitorDiagnosticPath);
      },
      onProgress: () => {
        input.setProgress({ stage: 'monitoring', copiedBytes: null, totalBytes: null,
          committedRows: initialState.committedCount, eligibleRows: initialState.eligibleCount, message: null });
      },
      onDirectoryPage: async (page, callbackSignal) => {
        diagnosticPhase = 'directory_callback_ack';
        const signal = callbackSignal ?? input.signal;
        if (signal.aborted) throw new Error('Direct LINE monitoring cancelled.');
        const stored = await repository(() => externalMonitor.storeNativeDirectoryPage({ accountId: input.accountId, sourceId: input.sourceId,
          generation: input.generation, expectedModeRevision: input.modeRevision, rows: page.rows, signal }));
        // A changed name must reach the open window even when no message arrives.
        if (stored.contactsChanged > 0 || stored.conversationsChanged > 0) pendingMonitorRefresh!.pending = true;
      },
      onPage: async (page, callbackSignal) => {
        diagnosticPhase = 'first_poll_callback_ack';
        const signal = callbackSignal ?? input.signal;
        if (signal.aborted) throw new Error('Direct LINE monitoring cancelled.');
        if (page.rows.length > 100 || page.tailRows.length > 100 || (page.rows.length > 0 && !page.lastCursor)) {
          throw new Error('Direct LINE source page is malformed.');
        }
        const fence = await repository(() => externalMonitor.readBatchFence({ accountId: input.accountId, sourceId: input.sourceId,
          generation: input.generation, signal }));
        if (fence.expectedModeRevision !== input.modeRevision || !sameJsonValue(fence.expectedCheckpoint, checkpoint)) {
          throw new Error('Direct LINE source checkpoint or authority changed.');
        }
        if (signal.aborted) throw new Error('Direct LINE monitoring cancelled.');
        // Count-only diagnostic, sent by the bridge once per state change (reason code only, never ids or content).
        if (page.fingerprintStatus !== undefined && page.fingerprintStatus !== 'ok') {
          options.audit?.failure({ operation: 'native_reader', stage: 'read', category: 'unsupported', recovery: 'none', outcome: 'failed',
            detail: `fingerprint_${page.fingerprintStatus}` }, { accountId: input.accountId, background: true });
        }
        const nextCursor = page.rows.length ? page.lastCursor! : importCursor(checkpoint);
        const poll: ExternalDirectPollInput = { accountId: input.accountId, sourceId: input.sourceId,
          generation: input.generation, expectedModeRevision: input.modeRevision,
          expectedCheckpoint: fence.expectedCheckpoint, batchId: `direct-${randomUUID()}`,
          cursor: nextCursor ?? {}, forwardObservations: page.rows.map(toExternalObservation),
          tailObservations: page.tailRows.map(toExternalObservation),
          ...(page.tailWindow === undefined ? {} : { tailWindow: { upper: page.tailWindow.upper, lower: page.tailWindow.lower,
            ids: [...page.tailWindow.ids] } }),
          ...(page.presenceWindows === undefined ? {} : { presenceWindows: page.presenceWindows.map((window) => ({ chatId: window.chatId,
            upper: window.upper, lowerTime: window.lowerTime, ids: [...window.ids] })) }),
          ...(page.unreadCounts === undefined ? {} : { unreadCounts: { entries: page.unreadCounts.entries.map(([id, n]): [string, number] => [id, n]) } }),
          dispatchEligible: firstMonitorRoundComplete,
          signal };
        const committed: ExternalDirectPollResult = await repository(() => committer.commitDirectPoll(poll));
        deps.resetMonitorRetryDelay();
        requestMonitorDispatch();
        // Only after the first full round (not the backlog) and only for rows that this commit changed.
        if (poll.dispatchEligible === true && !committed.replayed) {
          void queueNewExternalAttachments(input.accountId, committed.changedMessages);
          void collectNewExternalAttachmentsLocally(input.accountId, committed.changedMessages);
          void queueBridgeIdentityProof(input.accountId, input.ownMid, committed.changedMessages);
        }
        // The repository commits this cursor atomically with the page. Advance
        // the local predecessor only after that transaction resolves.
        checkpoint = poll.cursor;
        if (!page.hasMore) {
          // One time for each monitor run: the backlog of the first round gets its verification now.
          if (!firstMonitorRoundComplete) void sweepRecoveredExternalAttachments(input.accountId, input.signal).catch(() => undefined);
          firstMonitorRoundComplete = true;
        }
        if (!committed.replayed && committed.changedMessages.length > 0) pendingMonitorRefresh!.pending = true;
        if (!committed.replayed && committed.unreadChanged > 0) pendingMonitorRefresh!.pending = true;
        if (!page.hasMore && pendingMonitorRefresh!.pending) {
          options.publish?.({ type: 'externalMonitorRoundComplete', accountId: input.accountId });
          todoJudge.kick();
          pendingMonitorRefresh!.pending = false;
        }
        return importCursor(checkpoint);
      },
    }); } catch (error) {
      await readinessDiagnosticClear;
      const stage = readerReady ? 'runtime' : 'startup';
      const phase = error instanceof ExternalMonitorDiagnosticFailure && error.phase ? error.phase : diagnosticPhase;
      throw new ExternalMonitorDiagnosticFailure(classifyExternalMonitorFailure(error, stage), stage, externalMonitorFailureDetail(error), phase,
        error instanceof ExternalMonitorDiagnosticFailure ? error.errorCode : safeErrorCode(error));
    }
  }

  return runDirectMonitor;
}
