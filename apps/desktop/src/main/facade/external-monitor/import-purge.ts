import type { Pool } from 'pg';
import type { ExternalImportPurgeFile, ExternalMonitorRepository } from '@line-agent/database';
import { normalizeRelativeFolder } from '@line-agent/database';
import { diagnosticFailure } from '@line-agent/contracts';
import type { OperationalAudit } from '../../services/operational-audit.js';
import type { TrackedOperationContext } from '../../tracked-operation.js';
import { createFirstImportProgressLog } from '../../services/first-import-progress-log.js';
import { isSafeManagedRelativePath } from '../../services/attachment-service.js';
import { removeManagedFile } from '../../services/managed-file-removal.js';
import type { ExternalImportProgress } from './dispatch-loop.js';

/** Waits after a batch that rolled back because a reference to its rows committed meanwhile. */
const BATCH_CHANGED_RETRY_MS = 250;
const BATCH_CHANGED_RETRY_LIMIT = 40;
/** A batch that removed no row and no file is repeated this many times before the run stops (the next start continues it). */
const STALL_LIMIT = 5;
const STALL_WAIT_MS = 1_000;

export interface ExternalImportPurgeDeps {
  options: { pool: Pool; attachmentRoot: string; audit?: OperationalAudit; externalImportProgressPath?: string };
  runtime: { isClosing(): boolean };
  externalMonitor: Pick<ExternalMonitorRepository, 'beginInitialImportPurge' | 'purgeInitialImportBatch' | 'listPendingImportPurges' | 'deletePurgeFiles'>;
  /** The chat 附件 folder, or null when the chat has none. */
  chatFolders: { resolveAttachmentsExisting(accountId: string, chatType: string, chatId: string): Promise<{ attachmentsPath: string } | null> };
  externalImportProgress: Map<string, ExternalImportProgress>;
  /** Late-bound: the snapshot publisher is created after the facade starts. */
  publishSnapshot: () => Promise<unknown>;
  track: <T>(work: () => Promise<T>, context: TrackedOperationContext) => Promise<T>;
}

export interface ExternalImportPurge {
  /**
   * Starts the background purge of one source. The returned promise ends with the run; a caller that must answer at once does not await it
   * (a failure is kept in the progress and the audit). A running purge of the same source is reused.
   */
  start(input: { accountId: string; sourceId: string; generation: number; initiator: 'user' | 'system' }): Promise<void>;
  /** Startup: continues every PURGING source and waits until each run has ended. */
  resumePending(): Promise<void>;
  /** Removes the first-import progress file. */
  clearProgressLog(): Promise<void>;
}

/** The result for one queue entry: `removed` and `skipped` leave the queue; `refused` stays in the queue. */
type QueueFileResult = 'removed' | 'skipped' | 'refused';

/** The text of `root_ref` of a secondary file, or null when it is not the expected shape. */
function parseSecondaryRoot(rootRef: string): { accountId: string; chatType: string; chatId: string; relativeRoot: string } | null {
  try {
    const value = JSON.parse(rootRef) as Record<string, unknown>;
    const { accountId, chatType, chatId, relativeRoot } = value;
    if (typeof accountId !== 'string' || typeof chatType !== 'string' || typeof chatId !== 'string' || typeof relativeRoot !== 'string') return null;
    if (relativeRoot !== '' && normalizeRelativeFolder(relativeRoot) !== relativeRoot) return null;
    return { accountId, chatType, chatId, relativeRoot };
  } catch { return null; }
}

/** Owns the background deletion of the data of a cancelled first import (docs/architecture/primary-admin-history-import.md). */
export function createExternalImportPurge(deps: ExternalImportPurgeDeps): ExternalImportPurge {
  const { options, runtime, externalMonitor, chatFolders, externalImportProgress, track } = deps;
  /** One run for each source. */
  const running = new Map<string, Promise<void>>();

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

  /**
   * True when a row that the purge does not delete still owns this path. One query right before the delete.
   * Primary: an attachments row (file) or an external source row (thumbnail). Secondary: a storage job of any status of the same
   * chat and the same folder root with this target path.
   */
  async function pathStillOwned(file: ExternalImportPurgeFile, secondary: { accountId: string; chatType: string; chatId: string; relativeRoot: string } | null): Promise<boolean> {
    const result = secondary
      ? await options.pool.query(`SELECT 1 FROM attachment_storage_jobs j JOIN attachment_storage_folders f ON f.folder_id=j.folder_id
          WHERE j.account_id=$1 AND j.chat_type=$2 AND j.chat_id=$3 AND f.relative_root=$4 AND j.target_relative_path=$5 LIMIT 1`,
      [secondary.accountId, secondary.chatType, secondary.chatId, secondary.relativeRoot, file.relativePath])
      : file.rootKind === 'primary_attachment'
        ? await options.pool.query('SELECT 1 FROM attachments WHERE relative_path=$1 LIMIT 1', [file.relativePath])
        : await options.pool.query('SELECT 1 FROM external_attachment_sources WHERE thumbnail_relative_path=$1 LIMIT 1', [file.relativePath]);
    return (result.rowCount ?? 0) > 0;
  }

  /** Deletes the file of one queue entry. A throw keeps the row for the next try. */
  async function deleteQueuedFile(file: ExternalImportPurgeFile): Promise<QueueFileResult> {
    // The same string guard as AttachmentService.removeStoredCopy; the helper also rejects a separator or a drive marker in a segment.
    if (!isSafeManagedRelativePath(file.relativePath)) return 'skipped';
    const fileSegments = file.relativePath.split('/');
    if (file.rootKind === 'secondary_chat_attachments') {
      const reference = parseSecondaryRoot(file.rootRef);
      if (!reference) return 'skipped';
      const folder = await chatFolders.resolveAttachmentsExisting(reference.accountId, reference.chatType, reference.chatId);
      // No 附件 folder: the copy cannot exist any more.
      if (!folder) return 'skipped';
      // Another storage job owns the path: the file stays.
      if (await pathStillOwned(file, reference)) return 'skipped';
      const rootSegments = reference.relativeRoot === '' ? [] : reference.relativeRoot.split('/');
      const result = await removeManagedFile(folder.attachmentsPath, [...rootSegments, ...fileSegments], rootSegments.length);
      return result === 'refused' ? 'refused' : 'removed';
    }
    // Another kept message can use the same stored file. That file stays.
    if (await pathStillOwned(file, null)) return 'skipped';
    const result = await removeManagedFile(options.attachmentRoot, fileSegments);
    return result === 'refused' ? 'refused' : 'removed';
  }

  /** Returns the entries that can leave the queue and the number of refused entries. A refused or failed entry stays. */
  async function deleteFiles(files: readonly ExternalImportPurgeFile[]): Promise<{ done: ExternalImportPurgeFile[]; refused: number }> {
    const done: ExternalImportPurgeFile[] = [];
    let refused = 0;
    for (const file of files) {
      try {
        const result = await deleteQueuedFile(file);
        if (result === 'refused') refused += 1; else done.push(file);
      } catch (error) {
        options.audit?.failure(diagnosticFailure('attachment', 'cleanup', error), { initiator: 'system' });
      }
    }
    return { done, refused };
  }

  async function removeProgressLog(): Promise<void> {
    if (!options.externalImportProgressPath) return;
    await createFirstImportProgressLog(options.externalImportProgressPath, {
      onError: (error) => options.audit?.failure(diagnosticFailure('external_monitor', 'write', error)),
    }).close({ remove: true });
  }

  const publish = (): void => { void deps.publishSnapshot().catch(() => undefined); };
  /** On failure `message` is a code. The renderer maps it to text. */
  const progress = (accountId: string, rowsLeft: bigint, message: string | null, stage: 'purging' | 'failed' = 'purging'): void => {
    externalImportProgress.set(accountId, { stage, copiedBytes: null, totalBytes: null, committedRows: rowsLeft.toString(), eligibleRows: null, message });
    publish();
  };

  async function run(input: { accountId: string; sourceId: string; generation: number; initiator: 'user' | 'system' }): Promise<void> {
    const { accountId, sourceId } = input;
    // The begin call of a source that is already PURGING changes nothing and returns the rows that are left.
    let begin: Awaited<ReturnType<typeof externalMonitor.beginInitialImportPurge>>;
    try { begin = await externalMonitor.beginInitialImportPurge({ accountId, sourceId, generation: input.generation }); }
    catch (error) {
      options.audit?.failure(diagnosticFailure('external_monitor', 'cleanup', error), { initiator: 'system', accountId });
      progress(accountId, 0n, 'EXTERNAL_IMPORT_PURGE_INCOMPLETE', 'failed');
      throw error;
    }
    let rowsLeft = BigInt(begin.remainingMessages);
    const correlationId = options.audit?.request('external_import_purge', { initiator: input.initiator, accountId,
      reasonCode: input.initiator === 'user' ? 'operator_action' : 'startup' });
    progress(accountId, rowsLeft, null);
    let batchRetries = 0;
    let stalls = 0;
    let refusedSeen = false;
    try {
      for (;;) {
        // The PURGING state makes the next start continue from here.
        if (runtime.isClosing()) return;
        let batch: Awaited<ReturnType<typeof externalMonitor.purgeInitialImportBatch>>;
        try { batch = await externalMonitor.purgeInitialImportBatch({ accountId, sourceId }); }
        catch (error) {
          if ((error as { code?: unknown })?.code !== 'PURGE_BATCH_CHANGED') throw error;
          batchRetries += 1;
          if (batchRetries > BATCH_CHANGED_RETRY_LIMIT) throw error;
          await sleep(BATCH_CHANGED_RETRY_MS);
          continue;
        }
        batchRetries = 0;
        const { done: deleted, refused } = batch.files.length > 0 ? await deleteFiles(batch.files) : { done: [], refused: 0 };
        refusedSeen = refused > 0;
        if (deleted.length > 0) await externalMonitor.deletePurgeFiles(sourceId, deleted);
        rowsLeft = rowsLeft > BigInt(batch.removedRows) ? rowsLeft - BigInt(batch.removedRows) : 0n;
        progress(accountId, batch.done ? 0n : rowsLeft, null);
        if (batch.done) break;
        if (batch.removedRows === 0 && deleted.length === 0) {
          stalls += 1;
          if (stalls >= STALL_LIMIT) throw Object.assign(new Error(refusedSeen ? 'PURGE_FILE_REFUSED' : 'PURGE_FILES_STUCK'),
            { code: refusedSeen ? 'PURGE_FILE_REFUSED' : 'PURGE_FILES_STUCK' });
          await sleep(STALL_WAIT_MS);
        } else stalls = 0;
      }
      await removeProgressLog();
      externalImportProgress.delete(accountId);
      publish();
      if (correlationId) options.audit?.complete(correlationId, 'succeeded');
    } catch (error) {
      // The source stays PURGING. The next start continues the deletion.
      const code = (error as { code?: unknown })?.code === 'PURGE_FILE_REFUSED' ? 'PURGE_FILE_REFUSED' : 'EXTERNAL_IMPORT_PURGE_INCOMPLETE';
      progress(accountId, rowsLeft, code, 'failed');
      if (correlationId) options.audit?.complete(correlationId, 'failed', { errorCode: 'UNKNOWN' });
      // The real code goes into the diagnostic detail (code:<code>); the audit errorCode list is closed.
      options.audit?.failure(diagnosticFailure('external_monitor', 'cleanup', error), { initiator: 'system', accountId });
      throw error;
    }
  }

  function start(input: { accountId: string; sourceId: string; generation: number; initiator: 'user' | 'system' }): Promise<void> {
    const existing = running.get(input.sourceId);
    if (existing) return existing;
    const task = track(() => run(input), { operation: 'external_monitor', identity: { accountId: input.accountId, background: true }, reportFailure: false })
      .finally(() => { running.delete(input.sourceId); });
    running.set(input.sourceId, task);
    // The caller of a user cancel does not wait. The failure is recorded in the progress and the audit.
    void task.catch(() => undefined);
    return task;
  }

  async function resumePending(): Promise<void> {
    const pending = await externalMonitor.listPendingImportPurges();
    await Promise.allSettled(pending.map((item) => start({ ...item, initiator: 'system' })));
  }

  return { start, resumePending, clearProgressLog: removeProgressLog };
}
