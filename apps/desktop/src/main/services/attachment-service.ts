import { createHash, randomUUID } from 'node:crypto';
import { IMAGE_EXTENSION_BY_MIME, type AttachmentBlockReason, type SafeDiagnostic } from '@line-agent/contracts';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { createReadStream } from 'node:fs';
import { lstat, readdir, realpath, rm, stat } from 'node:fs/promises';
import { isTalkChatType, type AttachmentResult, type LineWorkerCommand, type WorkerBinding } from '@line-agent/contracts';
import { OFFICIAL_BRIDGE_WORKER_ID, type Attachment, type AttachmentAttemptMutation, type AttachmentPriorState, type MessageRepository } from '@line-agent/database';
import { pickWorkerBinding } from '../worker-binding-fields.js';
import {
  BRIDGE_VERIFY_WAIT_MS, BridgeDownloadError, buildMessageFromNativeRow, isBridgeGateOpen, nativeRowFromEnvelope,
  type BridgeAttempt, type BridgeAttemptStage, type BridgeDownloadRequest, type BridgeDownloadedFile, type BridgeIdentity, type BridgeKind, type BridgeVerification, type BridgeVerifyRequest,
} from './official-download-bridge/index.js';
import { bridgeDiagnosticFailure } from './official-download-bridge/errors.js';
import type { BridgeAttachmentStore, BridgeStoredAttachment } from './official-download-bridge/bridge-attachment-store.js';
import { LOCAL_CACHE_SOURCE_STATUS, LocalCacheStoreError, effectiveOriginalName, sameFileName, type LocalCacheResultCode, type OfficialCacheCollector, type SweepIndex } from './local-cache/official-cache-collector.js';

/** Local recovery of an expired attachment from a Downloads folder. No network is used. */
export interface LocalDownloadsRecovery {
  /** The folder to search. Only its top level is read. */
  readonly downloadsDir: string;
  /** The managed store that a normal download uses. */
  readonly store: BridgeAttachmentStore;
}

/** Collection of External Monitor files from the local official LINE data. No network is used. */
export interface OfficialCacheCollection {
  readonly collector: OfficialCacheCollector;
  /** Writes the audit row of one run. It never throws. It holds the result code and the source kind only. */
  readonly recordExtract: (record: { accountId: string; attachmentId: string; correlationId: string;
    code: LocalCacheResultCode; sourceKind: 'saved' | 'original' | 'original_preview' | 'thumbnail' | null }) => void;
}

/** One local cache run. It waits in a lane, then runs, then resolves with the result code (or null). */
interface CacheJob {
  readonly attachmentId: string;
  lane: 'priority' | 'sweep';
  state: 'waiting' | 'running';
  sweepIndex: SweepIndex | undefined;
  readonly promise: Promise<LocalCacheResultCode | null>;
  readonly resolve: (value: LocalCacheResultCode | null) => void;
}

/** The bytes of a file that this app sent, with the id of the sent message. */
export interface SentMediaInput {
  readonly accountId: string;
  readonly chatType: Attachment['chatType'];
  readonly chatId: string;
  readonly messageId: string;
  /** The name of the sent file. */
  readonly name: string;
  readonly bytes: Uint8Array;
}

export type LocalRecoveryResult = 'recovered' | 'not_found' | 'not_eligible';

const LOCAL_RECOVERY_MAX_DUPLICATE = 20;

/** A managed relative path: `/` separators only, no empty part, no `.` or `..` part, not absolute. The one guard for the removal of a stored copy. */
export function isSafeManagedRelativePath(relativePath: string): boolean {
  return !relativePath.startsWith('/') && !relativePath.split('/').some((part) => !part || part === '..' || part === '.');
}

/** A safe plain file name: no path part, no stream marker, no control character. */
function isSafeLocalFileName(name: string | null): name is string {
  return name !== null && name.length > 0 && name.length <= 255 && name === name.trim() && name !== '.' && name !== '..'
    && !/[\\/:\u0000-\u001f]/.test(name) && !name.includes('..');
}

/** The exact name first, then the duplicate names that Windows and LINE make: <base> (N)<ext>. */
function localCandidateNames(name: string): string[] {
  const { name: base, ext } = parse(name);
  const names = [name];
  for (let n = 1; n <= LOCAL_RECOVERY_MAX_DUPLICATE; n += 1) names.push(`${base} (${n})${ext}`);
  return names;
}

/** The Primary Admin download bridge, as the attachment service uses it. */
export interface ExternalBridgeDownloads {
  readonly downloader: {
    isLive(): boolean;
    run<T>(request: BridgeDownloadRequest, consume: (file: BridgeDownloadedFile) => Promise<T>): Promise<T>;
    verify(request: BridgeVerifyRequest): Promise<BridgeVerification>;
  };
  readonly store: BridgeAttachmentStore;
  /** The user toggle for the automatic download of new messages. Read from memory. */
  readonly isAutoDownloadEnabled: () => boolean;
  /** Random gap in ms after a bridge download of this kind (from the user intervals). Absent: the fixed attachment gap is used. */
  readonly downloadGapMs?: (kind: BridgeKind) => number;
  /** The user switch that allows every bridge download. Read from memory. */
  readonly isDownloadEnabled: () => boolean;
  /** True after the proof of the logged-in Chrome account. No bridge download starts before it. Read from memory. */
  readonly isIdentityVerified: () => boolean;
  /** Writes the audit row of one verification and refreshes the counts of the snapshot. It never throws. */
  readonly recordVerification: (record: BridgeVerificationRecord) => void;
}
export interface BridgeVerificationRecord {
  readonly accountId: string;
  readonly attachmentId: string;
  readonly correlationId: string;
  readonly verification: BridgeVerification;
}
/** What one bridge download does: which message `eB` gets, or the code of a failure that is final before `eB`. */
type BridgeDownloadPlan = { readonly source: BridgeAttemptStage } | { readonly fail: string; readonly stage: BridgeAttemptStage };
/** Upper bound of the in-memory verification sets. The oldest entry goes first. */
const BRIDGE_VERIFY_MEMORY_LIMIT = 5_000;
/** Verification detail and row code of a recalled message. */
const BRIDGE_UNSENT_DETAIL = 'identity:unsent';
const BRIDGE_UNSENT_CODE = 'BRIDGE_MESSAGE_UNSENT';
const BRIDGE_MAX_BYTES = 100 * 1024 * 1024;

type DownloadCommand = Extract<LineWorkerCommand, { type: 'downloadAttachment' }>;
interface AttachmentWorker {
  binding(accountId: string): Promise<(WorkerBinding & { mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED' }) | null>;
  isReady(binding: WorkerBinding): Promise<boolean>;
  download(command: DownloadCommand, signal?: AbortSignal): Promise<AttachmentResult>;
}
interface RecoveryScan {
  accountId: string | undefined;
  afterAttachmentId: string | undefined;
  afterAccountId?: string;
  generation: number;
}

/** A bridge download starts by itself only for a message that is not older than this. An older row waits for a user click. */
export const EXTERNAL_BRIDGE_AUTO_MAX_AGE_MS = 10 * 60 * 1_000;
/** A recovered (backlog) External Monitor row can be verified and downloaded by itself when it is not older than this. */
export const EXTERNAL_BRIDGE_RECOVERED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
export const ATTACHMENT_GAP_MIN_MS = 3_000;
export const ATTACHMENT_GAP_MAX_MS = 10_000;

export class AttachmentService {
  private static readonly MAX_ADMITTED = 256;
  private static readonly READ_AHEAD = 16;
  private readonly ownerId = randomUUID();
  private readonly queued = new Set<string>();
  private readonly manualQueued = new Set<string>();
  /** Queued attachments of a new message that the bridge must download at once. They skip `nextAutomaticAt` and the durable due time. */
  private readonly liveQueued = new Set<string>();
  /** Bytes of files that this app sent, until the sent message row arrives (2 minutes at most). */
  private static readonly SENT_MEDIA_MEMORY_MS = 120_000;
  private readonly sentMedia = new Map<string, { input: SentMediaInput; timer: ReturnType<typeof setTimeout> }>();
  /** Attachments that the passive verification already started in this app run. */
  private readonly verifyStarted = new Set<string>();
  /** Attachments whose passive verification gave `match` in this app run. Only these may download by the automatic path. */
  private readonly verifiedMatch = new Set<string>();
  /** Attachments of a recovered (backlog) message whose verification gave `match`. They may download although they are older than the new-message limit. */
  private readonly recoveredMatch = new Set<string>();
  private readonly waiters = new Map<string, { promise: Promise<boolean>; resolve(value: boolean): void }>();
  private readonly inFlight = new Map<string, Promise<boolean>>();
  /** Attachments whose latest cache run was skipped because a bridge download was in flight. */
  private readonly cacheSkippedByBridge = new Set<string>();
  private readonly localRecoveries = new Map<string, Promise<LocalRecoveryResult>>();
  private readonly controllers = new Map<string, AbortController>();
  private dispatcher: Promise<void> | null = null;
  private readonly recoveryScans: RecoveryScan[] = [];
  private readonly scanGenerations = new Map<string | undefined, number>();
  private activeScan: RecoveryScan | null = null;
  private nextScanGeneration = 0;
  private globalScanCycleComplete = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempt = 0;
  private nextAutomaticAt = 0;
  private closed = false;
  private automaticAttemptLimit = 3;
  private readonly maxConcurrent = 1;
  private readonly externalDownloadLifetimeMs = 7 * 24 * 60 * 60 * 1_000;
  constructor(private readonly messages: MessageRepository, private readonly worker: AttachmentWorker,
    private readonly root?: string, maxConcurrent = 4,
    private readonly onChanged?: (attachmentId: string) => void | Promise<void>,
    private readonly onDispatcherError?: (error: unknown, identity?: import('@line-agent/contracts').DiagnosticIdentity) => void,
    private readonly isAccountConnected?: (accountId: string) => Promise<boolean>,
    private readonly random: () => number = Math.random,
    private readonly onServerRejection?: (result: Extract<AttachmentResult, { status: 'failed' | 'expired' }>) => void,
    private readonly onBlockReasonChanged?: (accountId: string, reason: AttachmentBlockReason) => void,
    private readonly onPrimaryReady?: (key: import('@line-agent/contracts').WritableConversationKey, attachmentId: string) => void | Promise<void>,
    private readonly bridge?: ExternalBridgeDownloads,
    private readonly localRecovery?: LocalDownloadsRecovery,
    private readonly officialCache?: OfficialCacheCollection) {
    void maxConcurrent;
  }

  /** The running local official cache collections (priority runs and sweep runs). A run never rejects. */
  private readonly cacheJobs = new Map<string, CacheJob>();
  /** Two lanes, one worker: one cache run at a time. The worker takes the priority lane first. */
  private readonly priorityLane: CacheJob[] = [];
  private readonly sweepLane: CacheJob[] = [];
  private cacheWorker: Promise<void> | null = null;
  private cacheSweep: Promise<void> | null = null;
  private cacheSweepAgain = false;

  /**
   * Collects the file of one External Monitor attachment from the local official LINE data. No network is used.
   * This is the priority lane (new message, click). One worker runs one cache run at a time and takes the priority lane first,
   * so a priority call waits only for the run that is active now.
   * Only a row with status queued, failed or expired runs. Calls for one attachment share one run.
   * A call for a row that waits in the sweep lane moves that row to the priority lane.
   * It reads the chat folder again (no sweep index).
   * Resolves with the result code, or null when the row does not run or the managed copy could not be made. It never throws.
   */
  collectFromOfficialCache(attachmentId: string): Promise<LocalCacheResultCode | null> {
    return this.enqueueCacheJob(attachmentId, 'priority', undefined);
  }

  private enqueueCacheJob(attachmentId: string, lane: 'priority' | 'sweep', sweepIndex: SweepIndex | undefined): Promise<LocalCacheResultCode | null> {
    if (!this.officialCache || this.closed) return Promise.resolve(null);
    const existing = this.cacheJobs.get(attachmentId);
    if (existing) {
      if (lane === 'priority' && existing.state === 'waiting' && existing.lane === 'sweep') {
        const at = this.sweepLane.indexOf(existing);
        if (at >= 0) this.sweepLane.splice(at, 1);
        existing.lane = 'priority';
        existing.sweepIndex = undefined;
        this.priorityLane.push(existing);
      }
      return existing.promise;
    }
    let resolveJob!: (value: LocalCacheResultCode | null) => void;
    const promise = new Promise<LocalCacheResultCode | null>((resolve) => { resolveJob = resolve; });
    const job: CacheJob = { attachmentId, lane, state: 'waiting', sweepIndex, promise, resolve: resolveJob };
    this.cacheJobs.set(attachmentId, job);
    (lane === 'priority' ? this.priorityLane : this.sweepLane).push(job);
    if (!this.cacheWorker) this.cacheWorker = Promise.resolve().then(() => this.drainCacheLanes());
    return promise;
  }

  /** The one worker of all cache runs. It always takes the next priority item first. */
  private async drainCacheLanes(): Promise<void> {
    for (;;) {
      const job = this.closed ? undefined : (this.priorityLane.shift() ?? this.sweepLane.shift());
      if (!job) {
        // No await between the last shift and this line, so a new job always starts a new worker.
        this.cacheWorker = null;
        return;
      }
      job.state = 'running';
      this.cacheSkippedByBridge.delete(job.attachmentId);
      let result: LocalCacheResultCode | null = null;
      try { result = await this.runOfficialCacheCollect(job.attachmentId, job.sweepIndex); } catch { result = null; }
      this.cacheJobs.delete(job.attachmentId);
      job.resolve(result);
    }
  }

  /**
   * Removes a managed copy that no row uses. The local run and the bridge can get the same managed path for one attachment.
   * The copy stays when the row is `downloading`, when the row is `ready` with this path, or when the row cannot be read.
   */
  private async removeUnusedStoredCopy(attachmentId: string, relativePath: string): Promise<void> {
    try {
      const row = await this.messages.getAttachment(attachmentId);
      if (row && (row.status === 'downloading' || (row.status === 'ready' && row.relativePath === relativePath))) return;
    } catch { return; }
    await this.removeStoredCopy(relativePath);
  }

  /**
   * Removes a managed preview copy that the source row does not use. A repeat run can get the same managed path as a prior preview.
   * The copy stays when the source row has this path, or when the row cannot be read.
   */
  private async removeUnusedPreviewCopy(attachmentId: string, relativePath: string): Promise<void> {
    try {
      const source = await this.messages.getExternalAttachmentSource(attachmentId);
      if (source && source.thumbnailRelativePath === relativePath) return;
    } catch { return; }
    await this.removeStoredCopy(relativePath);
  }

  /** True when the managed preview file exists. Same path guard as `removeStoredCopy`. False when the root is not set. */
  private async previewFileExists(relativePath: string): Promise<boolean> {
    if (!this.root || relativePath.startsWith('/') || relativePath.split('/').some((part) => !part || part === '..' || part === '.')) return false;
    try { return (await stat(resolve(this.root, ...relativePath.split('/')))).isFile(); } catch { return false; }
  }

  /**
   * True when the preview file exists and its bytes have the stored sha256. A file with other bytes is removed, but only when
   * its name has a preview infix (`.preview.` or `.thumb.`), so the file of a true original is never removed here.
   */
  private async previewFileValid(relativePath: string, sha256: string | null, attachmentName: string | null): Promise<boolean> {
    if (!await this.previewFileExists(relativePath)) return false;
    if (sha256 === null || !this.root) return false;
    let actual: string | null = null;
    try {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(resolve(this.root, ...relativePath.split('/')))) hash.update(chunk as Buffer);
      actual = hash.digest('hex');
    } catch { actual = null; }
    if (actual !== null && actual === sha256.toLowerCase()) return true;
    const fileName = relativePath.slice(relativePath.lastIndexOf('/') + 1);
    // Remove the file only when it is certainly a preview: it has a preview infix and it is not the name of the true original.
    const originalName = effectiveOriginalName(attachmentName);
    const couldBeOriginal = originalName !== null && sameFileName(fileName, originalName);
    if ((fileName.includes('.preview.') || fileName.includes('.thumb.')) && !couldBeOriginal) await this.removeStoredCopy(relativePath);
    return false;
  }

  /**
   * True when the last cache run of this attachment ended with null only because a bridge download of it was in flight.
   * The call clears the mark. It does not change `collectFromOfficialCache`.
   */
  takeCacheSkippedByBridgeDownload(attachmentId: string): boolean {
    return this.cacheSkippedByBridge.delete(attachmentId);
  }

  private async runOfficialCacheCollect(attachmentId: string, sweepIndex: SweepIndex | undefined): Promise<LocalCacheResultCode | null> {
    const cache = this.officialCache;
    if (!cache || this.closed) return null;
    // A cache run never overlaps a bridge download of the same attachment. Every bridge download runs inside `inFlight`.
    // No await comes before this check. After it, a new bridge download waits for this job (`runBridgeDownload`).
    if (this.inFlight.has(attachmentId)) {
      // The caller can ask `takeCacheSkippedByBridgeDownload` to tell this null from the other null results.
      if (this.cacheSkippedByBridge.size >= 500) { const oldest = this.cacheSkippedByBridge.values().next().value; if (oldest !== undefined) this.cacheSkippedByBridge.delete(oldest); }
      this.cacheSkippedByBridge.add(attachmentId);
      return null;
    }
    let identity: import('@line-agent/contracts').DiagnosticIdentity | undefined;
    try {
      const attachment = await this.messages.getAttachment(attachmentId);
      if (!attachment || !attachment.externalSource || (attachment.status !== 'queued' && attachment.status !== 'failed' && attachment.status !== 'expired')
        || !(attachment.kind === 'image' || attachment.kind === 'video' || attachment.kind === 'audio' || attachment.kind === 'file')) return null;
      const correlationId = randomUUID();
      identity = { requestId: attachmentId, accountId: attachment.accountId, workerInstanceId: OFFICIAL_BRIDGE_WORKER_ID, correlationId };
      const source = await this.messages.getExternalAttachmentSource(attachmentId);
      // A row that holds a preview keeps it. The collector reuses it when it finds no true original.
      // The preview file must exist on disk. Without it the collection runs again and restores the preview.
      const previewKind = source && source.sourceStatus === 'thumb_ready' && source.thumbnailRelativePath !== null
        && (source.sourceKind === 'original_preview' || source.sourceKind === 'thumbnail') ? source.sourceKind : null;
      const holdsPreview = previewKind !== null && await this.previewFileValid(source!.thumbnailRelativePath!, source!.thumbnailSha256, attachment.name);
      const existingPreview = holdsPreview && previewKind !== null ? { kind: previewKind } : null;
      let outcome;
      try {
        outcome = await cache.collector.collect(attachment, source?.originalCachePath ?? null, { ...(sweepIndex ? { sweepIndex } : {}), existingPreview });
      } catch (error) {
        if (error instanceof LocalCacheStoreError) await this.removeUnusedStoredCopy(attachmentId, error.stored.relativePath);
        if (!this.closed) this.reportFailure('store', error, identity);
        return null;
      }
      // A run that sees the shutdown after its store call removes its copy and writes nothing.
      if (this.closed) {
        if (outcome.stored) await this.removeUnusedStoredCopy(attachmentId, outcome.stored.relativePath);
        if (outcome.preview) await this.removeUnusedPreviewCopy(attachmentId, outcome.preview.relativePath);
        return null;
      }
      // Reuse outcome: the source row keeps its preview. Nothing is stored, written or audited.
      if (outcome.code === 'LOCAL_CACHE_THUMB_READY' && outcome.preview === null && outcome.stored === null) return outcome.code;
      if (outcome.preview && (outcome.sourceKind === 'original_preview' || outcome.sourceKind === 'thumbnail')) {
        // A preview never changes the attachment row. Only the source row holds the preview file.
        let previewMarked = false;
        try {
          await this.messages.markExternalAttachmentPreview({ attachmentId, accountId: attachment.accountId, sourceKind: outcome.sourceKind,
            relativePath: outcome.preview.relativePath, sha256: outcome.preview.sha256 });
          previewMarked = true;
        } catch (error) { this.reportFailure('persist', error, identity); }
        if (!previewMarked) { await this.removeUnusedPreviewCopy(attachmentId, outcome.preview.relativePath); return null; }
      }
      if (outcome.stored) {
        let marked = false;
        try {
          marked = await this.messages.markAttachmentRecoveredFromLocal({ attachmentId, accountId: attachment.accountId,
            relativePath: outcome.stored.relativePath, sha256: outcome.stored.sha256, sizeBytes: outcome.stored.sizeBytes });
        } catch { marked = false; }
        if (!marked) { await this.removeUnusedStoredCopy(attachmentId, outcome.stored.relativePath); return null; }
      }
      // The preview run wrote its source row already (`markExternalAttachmentPreview`).
      // A failure result never downgrades a row that holds a preview.
      if (!outcome.preview && !(holdsPreview && outcome.stored === null)) {
        try {
          await this.messages.upsertExternalAttachmentSource({ attachmentId, accountId: attachment.accountId, originalCachePath: outcome.cachePath,
            sourceKind: outcome.sourceKind, sourceStatus: LOCAL_CACHE_SOURCE_STATUS[outcome.code],
            // The row listed a preview, but its file is gone and this run found nothing. The row must not keep the dead preview columns.
            ...(source?.sourceStatus === 'thumb_ready' && !holdsPreview && outcome.stored === null ? { clearPreview: true } : {}) });
        } catch (error) { this.reportFailure('persist', error, identity); }
      }
      // `source` holds the status that was stored BEFORE this run. An unchanged result writes no audit row.
      if (source?.sourceStatus !== LOCAL_CACHE_SOURCE_STATUS[outcome.code]) {
        try {
          cache.recordExtract({ accountId: attachment.accountId, attachmentId, correlationId, code: outcome.code, sourceKind: outcome.sourceKind });
        } catch { /* An audit record must not change attachment handling. */ }
      }
      if (outcome.stored) {
        const cacheIdentity = identity;
        void Promise.resolve(this.onPrimaryReady?.({ accountId: attachment.accountId, chatType: attachment.chatType as import('@line-agent/contracts').WritableConversationKey['chatType'], chatId: attachment.chatId }, attachmentId))
          .catch((error: unknown) => this.reportFailure('persist', error, cacheIdentity));
        this.notifyChanged(attachmentId);
      } else if (outcome.preview) {
        this.notifyChanged(attachmentId);
      }
      return outcome.code;
    } catch (error) {
      this.reportFailure('execute', error, identity);
      return null;
    }
  }

  /**
   * One sweep over every External Monitor attachment with status queued, failed or expired. It runs in the background, one row at a time.
   * It returns at once. A call during a sweep asks for one more sweep after the running one ends. `shutdown` stops the sweep.
   */
  startOfficialCacheSweep(): void {
    const cache = this.officialCache;
    if (!cache || this.closed) return;
    if (this.cacheSweep) {
      this.cacheSweepAgain = true;
      return;
    }
    this.cacheSweep = this.runOfficialCacheSweep(cache)
      .catch((error: unknown) => this.reportFailure('execute', error))
      .finally(() => {
        this.cacheSweep = null;
        if (this.cacheSweepAgain) {
          this.cacheSweepAgain = false;
          this.startOfficialCacheSweep();
        }
      });
  }

  private async runOfficialCacheSweep(cache: OfficialCacheCollection): Promise<void> {
    // The sweep lane holds one row at a time. Only its runs use this folder index. The index is dropped at the end.
    const sweepIndex = cache.collector.createSweepIndex();
    let after: string | null = null;
    while (!this.closed) {
      const ids = await this.messages.listExternalCacheSweepCandidates(after, 100);
      if (ids.length === 0) return;
      for (const id of ids) {
        if (this.closed) return;
        await this.enqueueCacheJob(id, 'sweep', sweepIndex);
      }
      after = ids[ids.length - 1]!;
    }
  }

  /** Last worker block reason that was reported for each account. It is cleared when a download passes the worker checks. */
  private readonly workerBlockReasons = new Map<string, AttachmentBlockReason>();
  private readonly externalBlockAccounts = new Set<string>();

  /**
   * Keep the reason why a queued attachment cannot download now.
   * The row is written only when its value changes. The account audit is reported only when the account reason changes.
   * It never throws and never changes the download order or the retry count.
   */
  private async recordBlock(attachment: Attachment, reason: AttachmentBlockReason): Promise<void> {
    try {
      // An External Monitor row keeps its own reason. A worker reason is for the account audit only.
      if (attachment.status === 'queued' && attachment.error !== reason
        && (!attachment.externalSource || reason === 'EXTERNAL_SOURCE_DOWNLOAD_UNAVAILABLE' || reason === 'BRIDGE_CHAT_TYPE_UNSUPPORTED'
          || reason === 'BRIDGE_NOT_LOGGED_IN' || reason === 'BRIDGE_DOWNLOAD_DISABLED' || reason === 'BRIDGE_IDENTITY_PENDING' || reason === 'BRIDGE_VERIFICATION_PENDING')
        && await this.messages.setAttachmentBlockReason(attachment.attachmentId, reason)) this.notifyChanged(attachment.attachmentId);
    } catch { /* A reason write must not change attachment handling. */ }
    try {
      if (reason === 'EXTERNAL_SOURCE_DOWNLOAD_UNAVAILABLE') {
        if (this.externalBlockAccounts.has(attachment.accountId)) return;
        this.externalBlockAccounts.add(attachment.accountId);
      } else {
        if (this.workerBlockReasons.get(attachment.accountId) === reason) return;
        this.workerBlockReasons.set(attachment.accountId, reason);
      }
      this.onBlockReasonChanged?.(attachment.accountId, reason);
    } catch { /* Audit must not change attachment handling. */ }
  }

  /** Set the reason on old External Monitor rows. No scan selects them. */
  async backfillBlockReasons(): Promise<void> {
    try {
      for (let pass = 0; pass < 20 && !this.closed; pass += 1) {
        if (await this.messages.backfillExternalAttachmentBlockReasons(1000) < 1000) break;
      }
    } catch { /* The backfill runs again at the next start. */ }
  }

  setAutomaticAttemptLimit(limit: number): void {
    if (!Number.isInteger(limit) || limit < 3 || limit > 10) throw new Error('Invalid automatic attachment attempt limit');
    this.automaticAttemptLimit = limit;
    void this.recover();
  }

  private reportFailure(stage: SafeDiagnostic['stage'], error?: unknown, identity?: import('@line-agent/contracts').DiagnosticIdentity): void {
    try { this.onDispatcherError?.(bridgeDiagnosticFailure('attachment', stage, error), identity); } catch { /* Diagnostics never change attachment state. */ }
  }

  private notifyChanged(attachmentId: string): void {
    if (this.closed) return;
    try { void Promise.resolve(this.onChanged?.(attachmentId)).catch(() => undefined); } catch { /* State publication must not affect attachment durability. */ }
  }

  /** `live`: the attachment of a message that the Agent worker ingested as live. It skips the 10 s wait and the gap. */
  downloadById(attachmentId: string, signal?: AbortSignal, live = false): Promise<boolean> {
    if (this.sentMedia.size === 0) return this.enqueue(attachmentId, false, signal, live);
    // A row of our own sent file takes the local bytes. Any other row, or a failed store, goes to the normal download.
    return this.adoptSentMedia(attachmentId).catch(() => false)
      .then((adopted) => adopted ? true : this.enqueue(attachmentId, false, signal, live));
  }

  /**
   * Keeps the bytes of a file that this app sent and stores them as the attachment of the sent message. No LINE download is made.
   * When the message row is already there, the bytes are stored now. Otherwise they stay in memory (2 minutes at most)
   * until the row arrives and `downloadById` adopts them. Returns true when the bytes are stored now.
   */
  async storeSentMedia(input: SentMediaInput): Promise<boolean> {
    if (!this.localRecovery || this.closed || input.bytes.byteLength === 0) return false;
    const key = this.sentMediaKey(input);
    const previous = this.sentMedia.get(key);
    if (previous) clearTimeout(previous.timer);
    const timer = setTimeout(() => { this.sentMedia.delete(key); }, AttachmentService.SENT_MEDIA_MEMORY_MS);
    timer.unref?.();
    this.sentMedia.set(key, { input, timer });
    try {
      const ids = await this.messages.listAttachmentIdsByMessage({ accountId: input.accountId, chatType: input.chatType, chatId: input.chatId }, input.messageId);
      // One sent message has one row. Any other count is not our own file, so the normal download stays.
      if (ids.length === 1) return await this.adoptSentMedia(ids[0]!);
    } catch { /* The bytes stay in memory. The normal download is the fallback. */ }
    return false;
  }

  private sentMediaKey(value: { accountId: string; chatType: string; chatId: string; messageId: string }): string {
    return JSON.stringify([value.accountId, value.chatType, value.chatId, value.messageId]);
  }

  private async adoptSentMedia(attachmentId: string): Promise<boolean> {
    const recovery = this.localRecovery;
    if (!recovery || this.closed || this.sentMedia.size === 0) return false;
    const attachment = await this.messages.getAttachment(attachmentId);
    if (!attachment || attachment.externalSource) return false;
    const key = this.sentMediaKey(attachment);
    const entry = this.sentMedia.get(key);
    if (!entry) return false;
    if (attachment.status !== 'queued' && attachment.status !== 'failed' && attachment.status !== 'expired') return false;
    // Take the entry now (no await before this line), so two callers cannot store the same bytes twice.
    this.sentMedia.delete(key);
    clearTimeout(entry.timer);
    const { bytes, name } = entry.input;
    let stored: BridgeStoredAttachment | null = null;
    try {
      stored = await recovery.store({ attachment, name, source: (async function* () { yield bytes; })(),
        maxBytes: bytes.byteLength, signal: new AbortController().signal });
      if (stored.sizeBytes !== bytes.byteLength || stored.sha256 !== createHash('sha256').update(bytes).digest('hex')) throw new Error('size or hash mismatch');
      const marked = await this.messages.markAttachmentRecoveredFromLocal({ attachmentId, accountId: attachment.accountId,
        relativePath: stored.relativePath, sha256: stored.sha256, sizeBytes: stored.sizeBytes, name: stored.name });
      if (!marked) { await this.removeStoredCopy(stored.relativePath); return false; }
    } catch {
      if (stored) await this.removeStoredCopy(stored.relativePath);
      return false;
    }
    const identity = { requestId: attachmentId, accountId: attachment.accountId, workerInstanceId: OFFICIAL_BRIDGE_WORKER_ID, correlationId: randomUUID() };
    void Promise.resolve(this.onPrimaryReady?.({ accountId: attachment.accountId, chatType: attachment.chatType as import('@line-agent/contracts').WritableConversationKey['chatType'], chatId: attachment.chatId }, attachmentId))
      .catch((error: unknown) => this.reportFailure('persist', error, identity));
    this.notifyChanged(attachmentId);
    return true;
  }

  /** For an expired or failed row, try the local Downloads folder first. It never throws. */
  private async recoveredLocally(attachmentId: string, signal?: AbortSignal): Promise<boolean> {
    if (!this.localRecovery || this.closed || signal?.aborted) return false;
    try {
      const row = await this.messages.getAttachment(attachmentId);
      if (!row || (row.status !== 'expired' && row.status !== 'failed')) return false;
      return await this.recoverFromLocalDownloads(attachmentId) === 'recovered';
    } catch { return false; }
  }

  /**
   * Copies the same file from the local Downloads folder into the managed store. No network is used.
   * The file must have the same name (or a duplicate name) and exactly the same size. The source file is only read.
   */
  recoverFromLocalDownloads(attachmentId: string): Promise<LocalRecoveryResult> {
    const existing = this.localRecoveries.get(attachmentId);
    if (existing) return existing;
    const run = this.runLocalRecovery(attachmentId).finally(() => this.localRecoveries.delete(attachmentId));
    this.localRecoveries.set(attachmentId, run);
    return run;
  }

  private async runLocalRecovery(attachmentId: string): Promise<LocalRecoveryResult> {
    const recovery = this.localRecovery;
    if (!recovery || this.closed) return 'not_eligible';
    const attachment = await this.messages.getAttachment(attachmentId);
    if (!attachment || (attachment.status !== 'expired' && attachment.status !== 'failed')
      || !(attachment.kind === 'file' || attachment.kind === 'image' || attachment.kind === 'video' || attachment.kind === 'audio')
      || !isSafeLocalFileName(attachment.name)
      || attachment.sizeBytes === null || !Number.isSafeInteger(attachment.sizeBytes) || attachment.sizeBytes <= 0) return 'not_eligible';
    const expectedSize = attachment.sizeBytes;
    let entries: string[];
    try { entries = await readdir(recovery.downloadsDir); } catch { return 'not_found'; }
    const fold = (value: string): string => process.platform === 'win32' ? value.toLowerCase() : value;
    const byName = new Map<string, string>();
    for (const entry of entries) if (!byName.has(fold(entry))) byName.set(fold(entry), entry);
    for (const candidate of localCandidateNames(attachment.name)) {
      const actual = byName.get(fold(candidate));
      if (actual === undefined) continue;
      const source = join(recovery.downloadsDir, actual);
      try {
        const info = await lstat(source);
        if (info.isSymbolicLink() || !info.isFile() || info.size !== expectedSize) continue;
      } catch { continue; }
      const stored = await this.copyLocalFile(attachment, source, expectedSize, recovery.store);
      if (!stored) continue;
      let marked = false;
      try {
        marked = await this.messages.markAttachmentRecoveredFromLocal({ attachmentId, accountId: attachment.accountId,
          relativePath: stored.relativePath, sha256: stored.sha256, sizeBytes: stored.sizeBytes });
      } catch { marked = false; }
      if (!marked) { await this.removeStoredCopy(stored.relativePath); return 'not_found'; }
      const identity = { requestId: attachmentId, accountId: attachment.accountId, workerInstanceId: OFFICIAL_BRIDGE_WORKER_ID, correlationId: randomUUID() };
      void Promise.resolve(this.onPrimaryReady?.({ accountId: attachment.accountId, chatType: attachment.chatType as import('@line-agent/contracts').WritableConversationKey['chatType'], chatId: attachment.chatId }, attachmentId))
        .catch((error: unknown) => this.reportFailure('persist', error, identity));
      this.notifyChanged(attachmentId);
      return 'recovered';
    }
    return 'not_found';
  }

  /** Copies one file into the managed store. The store computes SHA-256. Any failure removes the partial copy. */
  private async copyLocalFile(attachment: Attachment, source: string, expectedSize: number, store: BridgeAttachmentStore): Promise<BridgeStoredAttachment | null> {
    let stored: BridgeStoredAttachment | null = null;
    try {
      stored = await store({ attachment, name: attachment.name ?? 'attachment.blob',
        source: createReadStream(source, { flags: 'r' }), maxBytes: expectedSize, signal: new AbortController().signal });
      if (stored.sizeBytes !== expectedSize || !/^[0-9a-f]{64}$/i.test(stored.sha256)) throw new Error('size or hash mismatch');
      return stored;
    } catch {
      if (stored) await this.removeStoredCopy(stored.relativePath);
      return null;
    }
  }

  private async removeStoredCopy(relativePath: string): Promise<void> {
    if (!this.root || !isSafeManagedRelativePath(relativePath)) return;
    try { await rm(resolve(this.root, ...relativePath.split('/')), { force: true }); } catch { /* A partial copy that stays is only unused bytes. */ }
  }

  async downloadManually(key: { accountId: string; chatType: Attachment['chatType']; chatId: string }, attachmentId: string): Promise<boolean> {
    if (this.closed) return false;
    const attachment = await this.messages.getAttachment(attachmentId);
    if (!attachment || attachment.accountId !== key.accountId || attachment.chatType !== key.chatType || attachment.chatId !== key.chatId) return false;
    // An External Monitor row does not need a connected account. The bridge login is its gate (checked below).
    if (!attachment.externalSource && this.isAccountConnected && !await this.isAccountConnected(key.accountId)) return false;
    const existing = this.inFlight.get(attachmentId) ?? this.waiters.get(attachmentId)?.promise;
    if (existing) return existing;
    if (await this.recoveredLocally(attachmentId)) return true;
    // An External Monitor row has no worker. Only the download bridge can get its file.
    if (attachment.externalSource) {
      // The local official LINE data comes before the bridge. A local success needs no bridge call.
      if (await this.collectFromOfficialCache(attachmentId) === 'LOCAL_CACHE_READY') return true;
      if (!this.bridge) return false;
      // An expired row, or a row older than 7 days, never reaches the bridge.
      if (attachment.status !== 'queued' && attachment.status !== 'failed') return false;
      if (this.externalSourceExpired(attachment)) return false;
      if (!this.isBridgeChatType(attachment)) { await this.recordBlock(attachment, 'BRIDGE_CHAT_TYPE_UNSUPPORTED'); return false; }
      if (!this.bridge.downloader.isLive()) { await this.recordBlock(attachment, 'BRIDGE_NOT_LOGGED_IN'); return false; }
      return this.enqueue(attachmentId, true);
    }
    if (attachment.status !== 'expired' && !(attachment.status === 'failed'
      && (attachment.retryCount >= this.automaticAttemptLimit || attachment.retryAfter === 'infinity'))) return false;
    return this.enqueue(attachmentId, true);
  }

  private externalSourceExpired(attachment: Attachment): boolean {
    if (!attachment.externalSource) return false;
    const occurredAt = Date.parse(attachment.occurredAt);
    return !Number.isFinite(occurredAt) || occurredAt < Date.now() - this.externalDownloadLifetimeMs;
  }

  /** The Chrome extension supports direct, group and room chats. Community and thread chats are not supported. */
  private isBridgeChatType(attachment: Attachment): boolean {
    return (attachment.chatType === 'direct' || attachment.chatType === 'group' || attachment.chatType === 'room')
      && (attachment.kind === 'image' || attachment.kind === 'file' || attachment.kind === 'video' || attachment.kind === 'audio');
  }

  /** Download of an External Monitor row through the bridge. Only a row that is not older than 7 days. */
  private async downloadExternalClaimed(attachment: Attachment, signal: AbortSignal, manual: boolean, live: boolean): Promise<boolean> {
    if (signal.aborted || !this.bridge || (attachment.status !== 'queued' && attachment.status !== 'failed')) return false;
    if (this.externalSourceExpired(attachment)) return false;
    if (attachment.chatType === 'community' || attachment.chatType === 'thread') {
      await this.recordBlock(attachment, 'BRIDGE_CHAT_TYPE_UNSUPPORTED');
      return false;
    }
    // An automatic attempt runs one time, for a queued row of a new message (not older than the limit), with the bridge live,
    // with both switches on and only after the verification of this app run gave `match`. The message of the store goes to `eB`.
    // Any other automatic case writes the reason only. A failed row waits for a user click.
    if (!manual) {
      if (attachment.status !== 'queued') return false;
      const bridgeLive = this.bridge.downloader.isLive();
      const downloadEnabled = this.bridge.isDownloadEnabled();
      const identityVerified = this.bridge.isIdentityVerified();
      // A recovered row (backlog) has its own age limit (7 days). Its mark is used one time.
      const recovered = this.recoveredMatch.delete(attachment.attachmentId);
      if (bridgeLive && downloadEnabled && identityVerified && (recovered || this.isRecentExternal(attachment)) && this.isBridgeChatType(attachment)
        && this.bridge.isAutoDownloadEnabled() && this.verifiedMatch.delete(attachment.attachmentId)) {
        // Only a live (new message) download skips the gap of the downloader. A recovered download keeps it.
        return this.runBridgeDownload(attachment, signal, this.bridge, { source: 'store' }, live);
      }
      await this.recordBlock(attachment, !bridgeLive ? 'BRIDGE_NOT_LOGGED_IN' : !downloadEnabled ? 'BRIDGE_DOWNLOAD_DISABLED' : !identityVerified ? 'BRIDGE_IDENTITY_PENDING' : 'EXTERNAL_SOURCE_DOWNLOAD_UNAVAILABLE');
      return false;
    }
    if (!this.isBridgeChatType(attachment) || !this.bridge.downloader.isLive()) {
      await this.recordBlock(attachment, this.isBridgeChatType(attachment) ? 'BRIDGE_NOT_LOGGED_IN' : 'BRIDGE_CHAT_TYPE_UNSUPPORTED');
      return false;
    }
    // The switch is off: no `eB` call, no verification, no claim.
    if (!this.bridge.isDownloadEnabled()) {
      await this.recordBlock(attachment, 'BRIDGE_DOWNLOAD_DISABLED');
      return false;
    }
    // The Chrome account is not proven yet: no `eB` call and no claim. The passive verification of a new message (read only) still runs.
    if (!this.bridge.isIdentityVerified()) {
      await this.recordBlock(attachment, 'BRIDGE_IDENTITY_PENDING');
      return false;
    }
    const plan = await this.planManualBridgeDownload(attachment, this.bridge);
    if (!plan) return false;
    return this.runBridgeDownload(attachment, signal, this.bridge, plan, false);
  }

  private isRecentExternal(attachment: Attachment): boolean {
    const occurredAt = Date.parse(attachment.occurredAt);
    return Number.isFinite(occurredAt) && Date.now() - occurredAt <= EXTERNAL_BRIDGE_AUTO_MAX_AGE_MS;
  }

  private isRecoveredExternal(attachment: Attachment): boolean {
    const occurredAt = Date.parse(attachment.occurredAt);
    return Number.isFinite(occurredAt) && Date.now() - occurredAt <= EXTERNAL_BRIDGE_RECOVERED_MAX_AGE_MS;
  }

  private bridgeKind(attachment: Attachment): BridgeKind | null {
    return attachment.kind === 'image' || attachment.kind === 'file' || attachment.kind === 'video' || attachment.kind === 'audio' ? attachment.kind : null;
  }

  /**
   * Identity of the message for the bridge verification. It is read only when the official row cannot build a full message.
   * The chat and the sender are not compared. Returns undefined when the row can build a full message or the kind is not supported.
   */
  private bridgeIdentity(attachment: Attachment, nativeRow: ReturnType<typeof nativeRowFromEnvelope>): BridgeIdentity | undefined {
    const kind = this.bridgeKind(attachment);
    if (!kind || buildMessageFromNativeRow(nativeRow)) return undefined;
    return { chatType: attachment.chatType, kind };
  }

  private remember(set: Set<string>, value: string): void {
    if (set.size >= BRIDGE_VERIFY_MEMORY_LIMIT) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(value);
  }

  private recordVerification(attachment: Attachment, verification: BridgeVerification): void {
    try {
      this.bridge?.recordVerification({ accountId: attachment.accountId, attachmentId: attachment.attachmentId, correlationId: randomUUID(), verification });
    } catch { /* A verification record must not change attachment handling. */ }
  }

  /**
   * Passive verification of a new External Monitor attachment (image or file, direct, group or room, not older than the new-message limit).
   * It runs when the bridge is live, with the download switches on or off, one time for each attachment in an app run.
   * It reads local extension memory only. When the result is `match` and both switches are on, the automatic download starts.
   */
  verifyNewExternalAttachment(attachmentId: string): Promise<void> {
    return this.verifyExternalAttachment(attachmentId, false);
  }

  /**
   * Passive verification of a recovered (backlog) External Monitor attachment, not older than 7 days.
   * It reads local extension memory one time (no wait). Only the result `match`, with both switches on, starts a download.
   * That download is not live, so the user download interval applies. Any other result starts no download.
   * The counts of the snapshot use the latest result of each attachment, so a repeated verification does not count twice.
   */
  verifyRecoveredExternalAttachment(attachmentId: string): Promise<void> {
    return this.verifyExternalAttachment(attachmentId, true);
  }

  private async verifyExternalAttachment(attachmentId: string, recovered: boolean): Promise<void> {
    const bridge = this.bridge;
    if (!bridge || this.closed || this.verifyStarted.has(attachmentId)) return;
    let attachment: Attachment | null;
    try { attachment = await this.messages.getAttachment(attachmentId); } catch { return; }
    if (!attachment || this.closed || !attachment.externalSource || attachment.status !== 'queued') return;
    if (!this.isBridgeChatType(attachment) || this.externalSourceExpired(attachment)) return;
    if (recovered ? !this.isRecoveredExternal(attachment) : !this.isRecentExternal(attachment)) return;
    if (!bridge.downloader.isLive() || this.verifyStarted.has(attachmentId)) return;
    this.remember(this.verifyStarted, attachmentId);
    const identity = { requestId: attachmentId, accountId: attachment.accountId, workerInstanceId: OFFICIAL_BRIDGE_WORKER_ID, correlationId: randomUUID() };
    try {
      const nativeRow = nativeRowFromEnvelope(attachment.nativeEnvelope);
      const bridgeIdentity = this.bridgeIdentity(attachment, nativeRow);
      const verification = await bridge.downloader.verify({
        messageId: attachment.messageId, nativeRow, waitMs: recovered ? 0 : BRIDGE_VERIFY_WAIT_MS,
        ...(bridgeIdentity ? { identity: bridgeIdentity } : {}),
      });
      if (this.closed) return;
      // A recovered message that is not in the store is a normal case. It gets no record and no download.
      if (!(recovered && verification.result === 'not_in_store')) this.recordVerification(attachment, verification);
      // A recalled message has no media. The row gets its final state one time, so no later app run verifies it again.
      if (verification.result === 'mismatch' && verification.detail === BRIDGE_UNSENT_DETAIL) {
        await this.expireUnsentExternal(attachment);
        return;
      }
      if (verification.result !== 'match' && verification.result !== 'identity_match') return;
      this.remember(this.verifiedMatch, attachmentId);
      if (recovered) this.remember(this.recoveredMatch, attachmentId);
      if (bridge.isDownloadEnabled() && bridge.isAutoDownloadEnabled()) void this.enqueue(attachmentId, false, undefined, !recovered);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      const text = typeof code === 'string' && code.length > 0 ? code : 'BRIDGE_VERIFY_FAILED';
      const category: SafeDiagnostic['category'] = text === 'BRIDGE_NOT_LOGGED_IN' ? 'authentication_required'
        : text === 'CDP_TIMEOUT' ? 'timeout' : text === 'DOWNLOAD_ABORTED' ? 'cancelled' : text === 'CDP_CLOSED' ? 'unavailable' : 'transport_failed';
      try {
        if (!this.closed) this.onDispatcherError?.({ operation: 'attachment', stage: 'read', category, outcome: 'failed',
          detail: `verify:${text.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120)}`, recovery: category === 'authentication_required' ? 'relogin' : 'retry' }, identity);
      } catch { /* Diagnostics never change attachment state. */ }
    }
  }

  /** Final state of the row of a recalled message: status expired, error BRIDGE_MESSAGE_UNSENT. It uses the one bridge claim of the repository. */
  private async expireUnsentExternal(attachment: Attachment): Promise<void> {
    const attempt = { attachmentId: attachment.attachmentId, accountId: attachment.accountId, attemptToken: randomUUID() };
    try {
      if (!await this.messages.claimExternalAttachmentForBridge(attempt)) return;
      await this.messages.markExternalAttachmentExpiredByBridge(attempt, BRIDGE_UNSENT_CODE);
      this.notifyChanged(attachment.attachmentId);
    } catch (error) {
      this.reportFailure('persist', error, { requestId: attachment.attachmentId, accountId: attachment.accountId,
        workerInstanceId: OFFICIAL_BRIDGE_WORKER_ID, correlationId: randomUUID() });
    }
  }

  /**
   * Manual click with the download switch on. Decides which message `eB` gets, before the claim:
   * the store message after a `match`; the built message when the message is not in the store and the old-message gate is open;
   * a final failure for a mismatch. It returns null (reason written, no claim) when the gate is closed.
   */
  private async planManualBridgeDownload(attachment: Attachment, bridge: ExternalBridgeDownloads): Promise<BridgeDownloadPlan | null> {
    const kind = this.bridgeKind(attachment);
    if (!kind) return { fail: 'BRIDGE_CONTENT_TYPE_UNSUPPORTED', stage: 'native' };
    let verification: BridgeVerification;
    try {
      const nativeRow = nativeRowFromEnvelope(attachment.nativeEnvelope);
      const bridgeIdentity = this.bridgeIdentity(attachment, nativeRow);
      verification = await bridge.downloader.verify({ messageId: attachment.messageId, nativeRow, waitMs: 0, ...(bridgeIdentity ? { identity: bridgeIdentity } : {}) });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      return { fail: typeof code === 'string' && code.length > 0 ? code : 'BRIDGE_VERIFY_FAILED', stage: 'store' };
    }
    if (verification.result !== 'not_in_store') this.recordVerification(attachment, verification);
    if (verification.result === 'match' || verification.result === 'identity_match') return { source: 'store' };
    if (verification.result === 'mismatch') {
      return { fail: verification.detail === BRIDGE_UNSENT_DETAIL ? BRIDGE_UNSENT_CODE : 'BRIDGE_MESSAGE_MISMATCH', stage: 'store' };
    }
    if (verification.result === 'native_incomplete') return { fail: 'NATIVE_MESSAGE_INCOMPLETE', stage: 'native' };
    // Not in the extension store (an old message), or only a placeholder there (`store_incomplete`). The built message is allowed only when the gate is open for this kind.
    let open = false;
    try { open = isBridgeGateOpen(kind, await this.messages.countBridgeVerification(attachment.accountId)); } catch (error) {
      // Safe fallback: the gate stays closed. The error goes to the diagnostic path.
      open = false;
      this.reportFailure('read', error, { requestId: attachment.attachmentId, accountId: attachment.accountId, workerInstanceId: OFFICIAL_BRIDGE_WORKER_ID, correlationId: randomUUID() });
    }
    if (open) return { source: 'native' };
    await this.recordBlock(attachment, 'BRIDGE_VERIFICATION_PENDING');
    return null;
  }

  private bridgeDiagnostic(failure: BridgeDownloadError | undefined, attempts: readonly BridgeAttempt[], fallbackCode: string): SafeDiagnostic {
    const code = failure?.code ?? fallbackCode;
    const chain = attempts.map((attempt) => `${attempt.stage}:${attempt.code ?? 'ok'}`).join('.');
    // The real code comes first. A failure after a good `eB` call has an attempt chain of `native:ok`, which alone would hide the code.
    const detail = (chain && !chain.includes(code) ? `${code}.${chain}` : chain || code).replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 160);
    const category: SafeDiagnostic['category'] = code === 'BRIDGE_NOT_LOGGED_IN' ? 'authentication_required'
      : code === 'CDP_TIMEOUT' ? 'timeout' : code === 'DOWNLOAD_ABORTED' ? 'cancelled'
        : code === 'CDP_CLOSED' ? 'unavailable'
          : code === 'BRIDGE_SIZE_MISMATCH' || code === 'BRIDGE_IMAGE_FORMAT_INVALID' || code === 'BRIDGE_VIDEO_FORMAT_INVALID' ? 'invalid_response' : 'transport_failed';
    const status = failure?.httpStatus ?? undefined;
    return { operation: 'attachment', stage: 'download', category, outcome: 'failed', detail,
      recovery: category === 'authentication_required' ? 'relogin' : category === 'cancelled' ? 'none' : 'retry',
      ...(status !== undefined && status >= 100 && status <= 599 ? { upstreamStatus: status } : {}) };
  }

  private async runBridgeDownload(attachment: Attachment, signal: AbortSignal, bridge: ExternalBridgeDownloads, plan: BridgeDownloadPlan, live: boolean): Promise<boolean> {
    const attachmentId = attachment.attachmentId;
    const attempt = { attachmentId, accountId: attachment.accountId, attemptToken: randomUUID() };
    // A bridge download never overlaps a local cache run of the same attachment: wait for the cache job first.
    // The wait loop ends with no await before the claim call, so no new cache job can start in between.
    // The claim needs `queued` or `failed`, so a row that the cache run made `ready` ends here.
    for (let job = this.cacheJobs.get(attachmentId); job; job = this.cacheJobs.get(attachmentId)) await job.promise;
    if (!await this.messages.claimExternalAttachmentForBridge(attempt)) return false;
    this.notifyChanged(attachmentId);
    const identity = { requestId: attachmentId, accountId: attachment.accountId, workerInstanceId: OFFICIAL_BRIDGE_WORKER_ID, correlationId: randomUUID() };
    let attempts: readonly BridgeAttempt[] = [];
    try {
      if ('fail' in plan) {
        const planned = new BridgeDownloadError(plan.fail, 'precheck', 'verification did not pass');
        planned.attempts = [{ stage: plan.stage, code: plan.fail, httpStatus: null }];
        throw planned;
      }
      const kind = this.bridgeKind(attachment);
      if (!kind) throw new BridgeDownloadError('BRIDGE_CONTENT_TYPE_UNSUPPORTED', 'precheck', 'attachment is not a supported media kind');
      const stored: BridgeStoredAttachment = await bridge.downloader.run({
        chatType: attachment.chatType, messageId: attachment.messageId, kind, source: plan.source, live,
        nativeRow: nativeRowFromEnvelope(attachment.nativeEnvelope), expectedSizeBytes: attachment.sizeBytes,
        maxBytes: BRIDGE_MAX_BYTES, signal,
      }, async (file) => {
        attempts = file.attempts;
        return bridge.store({ attachment, name: file.name, source: file.chunks, maxBytes: BRIDGE_MAX_BYTES, signal });
      });
      if (this.closed) return false;
      const syntheticName = attachment.name == null || attachment.name.trim().length === 0;
      const name = syntheticName && (stored.name === 'attachment.bin' || /^attachment\.[A-Za-z0-9]{1,12}$/.test(stored.name)) ? undefined : stored.name;
      const sniffedMime = syntheticName && attachment.kind === 'image'
        ? Object.entries(IMAGE_EXTENSION_BY_MIME).find(([, extension]) => stored.name === `attachment.${extension}`)?.[0] : undefined;
      const ready = await this.messages.markExternalAttachmentReadyByBridge(attempt,
        { relativePath: stored.relativePath, sha256: stored.sha256, sizeBytes: stored.sizeBytes, ...(name === undefined ? {} : { name }),
          ...(sniffedMime === undefined ? {} : { mimeType: sniffedMime }) });
      if (ready) void Promise.resolve(this.onPrimaryReady?.({ accountId: attachment.accountId, chatType: attachment.chatType as import('@line-agent/contracts').WritableConversationKey['chatType'], chatId: attachment.chatId }, attachmentId))
        .catch((error: unknown) => this.reportFailure('persist', error, identity));
      this.notifyChanged(attachmentId);
      return ready;
    } catch (error) {
      const failure = error instanceof BridgeDownloadError ? error : undefined;
      if (failure) attempts = failure.attempts;
      const errorCode = (error as { code?: unknown } | null)?.code;
      const code = failure?.code ?? (typeof errorCode === 'string' && errorCode.length > 0 ? errorCode : 'ATTACHMENT_ATTEMPT_FAILED');
      try {
        if (!this.closed) this.onDispatcherError?.(this.bridgeDiagnostic(failure, attempts, code), identity);
      } catch { /* Diagnostics never change attachment state. */ }
      // The text keeps the real stage and code of each attempt. It holds no key, id or metadata value.
      const chain = attempts.map((entry) => `${entry.stage}:${entry.code ?? 'ok'}`).join(';');
      const text = `${signal.aborted ? 'DOWNLOAD_ABORTED' : code}${failure?.httpStatus ? ` HTTP ${failure.httpStatus}` : ''}${chain ? ` [${chain}]` : ''}`;
      try {
        // Only a final server answer that the file is gone (OBJECT_NOT_EXIST) expires the row.
        if (!signal.aborted && failure?.isExpired === true) await this.messages.markExternalAttachmentExpiredByBridge(attempt, text);
        else await this.messages.markExternalAttachmentFailedByBridge(attempt, text);
      } catch { /* A lease that expires is recovered by the next scan. */ }
      this.notifyChanged(attachmentId);
      return false;
    } finally {
      // The gap is for the next download that is not live. A live download never reads it.
      const kind = this.bridgeKind(attachment);
      this.nextAutomaticAt = Date.now() + (kind && bridge.downloadGapMs ? bridge.downloadGapMs(kind) : this.randomGapMs());
    }
  }

  /** `live`: a new message that passed the verification. It goes to the bridge at once, with no gap. */
  private enqueue(attachmentId: string, manual: boolean, signal?: AbortSignal, live = false): Promise<boolean> {
    if (this.closed || signal?.aborted) return Promise.resolve(false);
    const existing = this.inFlight.get(attachmentId) ?? this.waiters.get(attachmentId)?.promise;
    if (existing) {
      if (live && this.queued.has(attachmentId)) { this.liveQueued.add(attachmentId); this.kick(); }
      return existing;
    }
    if (this.waiters.size >= AttachmentService.MAX_ADMITTED) return Promise.resolve(false);
    let resolve!: (value: boolean) => void;
    const promise = new Promise<boolean>((done) => { resolve = done; });
    this.waiters.set(attachmentId, { promise, resolve });
    this.queued.add(attachmentId);
    if (manual) this.manualQueued.add(attachmentId);
    else if (live) this.liveQueued.add(attachmentId);
    if (signal) {
      const cancel = () => {
        if (this.queued.delete(attachmentId)) {
          this.liveQueued.delete(attachmentId);
          this.waiters.get(attachmentId)?.resolve(false);
          this.waiters.delete(attachmentId);
        } else this.controllers.get(attachmentId)?.abort(signal.reason);
      };
      signal.addEventListener('abort', cancel, { once: true });
      void promise.finally(() => signal.removeEventListener('abort', cancel));
    }
    this.kick();
    return promise;
  }

  private async downloadClaimed(attachmentId: string, signal: AbortSignal, manual: boolean, live = false): Promise<boolean> {
    const attachment = await this.messages.getAttachment(attachmentId);
    if (attachment?.externalSource && this.bridge) return this.downloadExternalClaimed(attachment, signal, manual, live);
    if (!signal.aborted && attachment && !manual && attachment.externalSource && isTalkChatType(attachment.chatType)
      && (attachment.status === 'queued' || attachment.status === 'failed') && !this.externalSourceExpired(attachment)) {
      await this.recordBlock(attachment, 'EXTERNAL_SOURCE_DOWNLOAD_UNAVAILABLE');
    }
    // A community row downloads like a Talk row (C5). A row that holds the old COMMUNITY_DOWNLOAD_UNSUPPORTED reason is claimed
    // again, and the claim clears the reason. A thread row has no download.
    if (signal.aborted || !attachment || attachment.status === 'ready' || attachment.status === 'downloading'
      || (!isTalkChatType(attachment.chatType) && attachment.chatType !== 'community')
      || attachment.externalSource
      || (!manual && attachment.status === 'expired')
      || (manual && attachment.status !== 'expired' && !(attachment.status === 'failed'
        && (attachment.retryCount >= this.automaticAttemptLimit || attachment.retryAfter === 'infinity')))) return false;
    const binding = await this.worker.binding(attachment.accountId);
    if (signal.aborted) return false;
    if (!binding) { await this.recordBlock(attachment, 'ATTACHMENT_WORKER_UNAVAILABLE'); return false; }
    if (binding.mode === 'PAUSED') { await this.recordBlock(attachment, 'ATTACHMENT_WORKER_NOT_READY'); return false; }
    const ready = await this.worker.isReady(binding);
    if (signal.aborted) return false;
    if (!ready) { await this.recordBlock(attachment, 'ATTACHMENT_WORKER_NOT_READY'); return false; }
    // The worker checks passed. The claim below clears the row reason. A later block is a new reason change.
    this.workerBlockReasons.delete(attachment.accountId);
    const mutation = { attachmentId, accountId: attachment.accountId, chatType: attachment.chatType,
      chatId: attachment.chatId, workerInstanceId: binding.workerInstanceId, controlEpoch: binding.controlEpoch };
    const attemptToken = await this.messages.claimAttachmentDownload({ ...mutation, ownerId: this.ownerId },
      { manual, expected: attachment as AttachmentPriorState, automaticAttemptLimit: this.automaticAttemptLimit });
    if (!attemptToken) return false;
    const attempt: AttachmentAttemptMutation = { ...mutation, ownerId: this.ownerId, attemptToken };
    if (this.closed || signal.aborted) {
      await this.messages.cancelAttachmentDownloadBeforeDispatch(attempt, attachment).catch(() => false);
      return false;
    }
    let current: (WorkerBinding & { mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED' }) | null = null;
    try {
      current = await this.worker.binding(attachment.accountId);
      if (!current || current.mode === 'PAUSED' || current.workerInstanceId !== binding.workerInstanceId
        || current.controlEpoch !== binding.controlEpoch
        || !await this.worker.isReady(current) || signal.aborted) {
        await this.messages.cancelAttachmentDownloadBeforeDispatch(attempt, attachment).catch(() => false);
        return false;
      }
    } catch {
      await this.messages.cancelAttachmentDownloadBeforeDispatch(attempt, attachment).catch(() => false);
      return false;
    }
    this.notifyChanged(attachmentId);
    const identity = { requestId: attachmentId, accountId: attachment.accountId, workerInstanceId: binding.workerInstanceId, correlationId: randomUUID() };
    let dispatched = false;
    let stage: SafeDiagnostic['stage'] = 'prepare';
    try {
      const lease = pickWorkerBinding(binding);
      const sourceName = attachment.name;
      const syntheticName = sourceName == null || sourceName.trim().length === 0;
      const command: DownloadCommand = { type: 'downloadAttachment', ...lease,
        accountId: attachment.accountId, chatType: attachment.chatType, chatId: attachment.chatId,
        requestId: attachment.attachmentId, attemptToken, messageId: attachment.messageId, attachmentId: attachment.attachmentId,
        externalAttachmentId: attachment.externalAttachmentId, kind: attachment.kind,
        occurredAt: attachment.occurredAt, originalFileName: attachment.name ?? 'attachment.bin',
        ...(attachment.chatType !== 'direct' ? { senderId: attachment.senderId ?? 'unknown', senderDisplayName: attachment.senderDisplayName ?? null } : {}),
        lineMessage: attachment.lineMessage,
        maxBytes: 100 * 1024 * 1024, timeoutMs: 120_000 };
      if (this.closed || signal.aborted) {
        await this.messages.cancelAttachmentDownloadBeforeDispatch(attempt, attachment).catch(() => false);
        return false;
      }
      dispatched = true;
      stage = 'download';
      const result: AttachmentResult = await this.worker.download(command, signal);
      stage = 'persist';
      if (this.closed) return false;
      if (result.attachmentId !== attachmentId || result.attemptToken !== attemptToken || result.workerInstanceId !== binding.workerInstanceId
        || result.accountId !== attachment.accountId || result.chatType !== attachment.chatType
        || result.chatId !== attachment.chatId) {
        this.reportFailure('response', undefined, identity);
        await this.messages.markAttachmentFailed(attempt, 'Mismatched worker attachment result', this.automaticAttemptLimit);
        this.notifyChanged(attachmentId); return false;
      }
      if (result.status === 'ready') {
        const name = syntheticName && (result.name === 'attachment.bin' || /^attachment\.[A-Za-z0-9]{1,12}$/.test(result.name))
          ? undefined : result.name;
        // An unnamed image is stored as attachment.<ext>, where the worker chose <ext> from the downloaded bytes.
        const sniffedMime = syntheticName && attachment.kind === 'image'
          ? Object.entries(IMAGE_EXTENSION_BY_MIME).find(([, extension]) => result.name === `attachment.${extension}`)?.[0] : undefined;
        const ready = await this.messages.markAttachmentReady(attempt,
          { relativePath: result.relativePath, sha256: result.sha256, sizeBytes: result.sizeBytes, ...(name === undefined ? {} : { name }),
            ...(sniffedMime === undefined ? {} : { mimeType: sniffedMime }) });
        if (ready) void Promise.resolve(this.onPrimaryReady?.({ accountId: attachment.accountId, chatType: attachment.chatType as import('@line-agent/contracts').WritableConversationKey['chatType'], chatId: attachment.chatId }, attachmentId))
          .catch((error: unknown) => this.reportFailure('persist', error, identity));
        this.notifyChanged(attachmentId);
        return ready;
      }
      if (result.status === 'expired') await this.messages.markAttachmentExpired(attempt, result.error);
      else await this.messages.markAttachmentFailed(attempt, result.error, this.automaticAttemptLimit);
      if (result.serverErrorCode) {
        try { this.onServerRejection?.(result); } catch { /* Diagnostics cannot change attachment state. */ }
      }
      this.reportFailure('download', undefined, identity);
      this.notifyChanged(attachmentId);
      return false;
    } catch (error) {
      if (!signal.aborted && !this.closed) this.reportFailure(stage, error, identity);
      if (this.closed) return false;
      if (!dispatched) await this.messages.cancelAttachmentDownloadBeforeDispatch(attempt, attachment).catch(() => false);
      else if (signal.aborted) await this.messages.cancelAttachmentDownload(attempt, this.automaticAttemptLimit).catch(() => false);
      else await this.messages.markAttachmentFailed(attempt, 'ATTACHMENT_ATTEMPT_FAILED', this.automaticAttemptLimit);
      this.notifyChanged(attachmentId);
      return false;
    } finally {
      if (dispatched) this.nextAutomaticAt = Date.now() + this.randomGapMs();
    }
  }

  private randomGapMs(): number {
    const span = ATTACHMENT_GAP_MAX_MS - ATTACHMENT_GAP_MIN_MS + 1;
    const unit = Math.min(Math.max(this.random(), 0), 0.999999999);
    return ATTACHMENT_GAP_MIN_MS + Math.floor(unit * span);
  }

  async recover(accountId?: string): Promise<void> {
    if (this.closed) return;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    const generation = ++this.nextScanGeneration;
    this.scanGenerations.set(accountId, generation);
    if (accountId === undefined) this.globalScanCycleComplete = false;

    // A new recovery request supersedes only that account's old cursor pass.
    // Other accounts may have durable work queued behind the current page.
    const activeScan = this.activeScan;
    const activeFirstPage = activeScan !== null && activeScan.accountId === accountId
      && activeScan.afterAttachmentId === undefined && activeScan.afterAccountId === undefined;
    if (activeFirstPage && activeScan) activeScan.generation = generation;
    for (let i = this.recoveryScans.length - 1; i >= 0; i -= 1) {
      if (this.recoveryScans[i]?.accountId === accountId) this.recoveryScans.splice(i, 1);
    }
    if (!activeFirstPage) this.recoveryScans.push({ accountId, afterAttachmentId: undefined, generation });

    // Keep request memory bounded. A global first-page scan conservatively
    // subsumes all pending scopes if many distinct accounts arrive at once.
    if (this.recoveryScans.length > 64) {
      this.scanGenerations.clear();
      this.recoveryScans.length = 0;
      const globalGeneration = ++this.nextScanGeneration;
      this.scanGenerations.set(undefined, globalGeneration);
      this.recoveryScans.push({ accountId: undefined, afterAttachmentId: undefined, generation: globalGeneration });
    }
    this.kick();
  }

  private scheduleScanRetry(): void {
    if (this.closed || this.retryTimer || this.queued.size || this.inFlight.size || this.recoveryScans.length) return;
    void this.scheduleDurableWake();
  }

  private armWake(delay: number): void {
    if (this.closed) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => { this.retryTimer = null; void this.recover(); }, Math.max(1, delay));
  }

  private async scheduleDurableWake(): Promise<void> {
    if (this.closed || this.retryTimer) return;
    try {
      const nextAt = await this.messages.nextAttachmentWakeAt(this.automaticAttemptLimit);
      const delay = nextAt === null || nextAt <= Date.now() ? 30_000 : Math.min(30_000, nextAt - Date.now());
      this.armWake(delay);
    } catch (error) {
      if (this.onDispatcherError) this.onDispatcherError(error);
      const delay = Math.min(30_000, 1_000 * 2 ** Math.min(this.retryAttempt++, 5));
      this.armWake(delay);
    }
  }

  private kick(): void {
    if (this.dispatcher || this.closed) return;
    this.dispatcher = (async () => {
      // A live download may start while another download waits in the bridge: the bridge lock keeps the downloads one at a time.
      while (!this.closed && (this.inFlight.size < this.maxConcurrent || this.liveQueued.size > 0)) {
        if (!this.queued.size && this.recoveryScans.length) {
          const scan = this.recoveryScans.shift()!;
          this.activeScan = scan;
          let ids: string[];
          let globalPage: Awaited<ReturnType<MessageRepository['recoverAttachmentPage']>> | undefined;
          try {
            if (scan.accountId === undefined) {
              globalPage = await this.messages.recoverAttachmentPage(scan.afterAccountId ?? null, AttachmentService.READ_AHEAD, this.automaticAttemptLimit);
              ids = globalPage.items.map((item) => item.attachmentId);
            } else ids = await this.messages.recoverAttachments(scan.accountId, scan.afterAttachmentId, this.automaticAttemptLimit);
          }
          finally { this.activeScan = null; }
          if (this.closed) break;
          if (this.scanGenerations.get(scan.accountId) !== scan.generation) continue;
          if (globalPage) {
            let lastConsumedAccountId = scan.afterAccountId;
            let truncated = false;
            for (const item of globalPage.items) {
              if (this.waiters.size >= AttachmentService.MAX_ADMITTED) {
                truncated = true;
                break;
              }
              const id = item.attachmentId;
              if (!this.waiters.has(id) && !this.inFlight.has(id)) {
                let resolve!: (value: boolean) => void;
                const promise = new Promise<boolean>((done) => { resolve = done; });
                this.waiters.set(id, { promise, resolve });
                this.queued.add(id);
              }
              lastConsumedAccountId = item.accountId;
            }
            if ((truncated || globalPage.hasMore) && globalPage.items.length) {
              const afterAccountId = truncated ? lastConsumedAccountId : globalPage.items.at(-1)!.accountId;
              this.recoveryScans.push(afterAccountId === undefined ? scan : { ...scan, afterAccountId });
            } else {
              this.globalScanCycleComplete = true;
              this.scanGenerations.delete(undefined);
            }
            if (!this.queued.size && !this.recoveryScans.length) this.scheduleScanRetry();
          } else {
          let lastScannedId = scan.afterAttachmentId;
          let truncated = false;
          for (const id of ids) {
            if (this.waiters.size >= AttachmentService.MAX_ADMITTED) {
              truncated = true;
              break;
            }
            if (!this.waiters.has(id) && !this.inFlight.has(id)) {
              let resolve!: (value: boolean) => void;
              const promise = new Promise<boolean>((done) => { resolve = done; });
              this.waiters.set(id, { promise, resolve });
              this.queued.add(id);
            }
            lastScannedId = id;
          }
          if (truncated || ids.length === 256) {
            this.recoveryScans.push({ ...scan, afterAttachmentId: lastScannedId });
          } else if (!this.recoveryScans.some((next) => next.accountId === scan.accountId)
            && this.scanGenerations.get(scan.accountId) === scan.generation) {
            this.scanGenerations.delete(scan.accountId);
          }
          }
          if (!this.queued.size && !this.recoveryScans.length) break;
        }
        const id = (this.manualQueued.size ? [...this.manualQueued].find((candidate) => this.queued.has(candidate)) : undefined)
          ?? (this.liveQueued.size ? [...this.liveQueued].find((candidate) => this.queued.has(candidate)) : undefined)
          ?? this.queued.values().next().value as string | undefined;
        if (!id) break;
        const manual = this.manualQueued.has(id);
        const live = !manual && this.liveQueued.has(id);
        if (!manual && !live) {
          let wakeAt = this.nextAutomaticAt;
          let row: Attachment | null;
          try { row = await this.messages.getAttachment(id); }
          catch { this.armWake(Math.min(30_000, 1_000 * 2 ** Math.min(this.retryAttempt++, 5))); break; }
          if (row?.status === 'queued' || row?.status === 'failed') {
            const dueAt = row.status === 'queued' ? Date.parse(row.createdAt) + 10_000 : Date.parse(row.retryAfter ?? new Date(Date.parse(row.updatedAt) + Math.min(300_000, 10_000 * 2 ** Math.max(0, row.retryCount - 1))).toISOString());
            if (Number.isFinite(dueAt)) wakeAt = Math.max(wakeAt, dueAt);
          }
          if (wakeAt > Date.now()) {
            this.armWake(Math.min(30_000, wakeAt - Date.now()));
            break;
          }
        }
        this.queued.delete(id);
        this.manualQueued.delete(id);
        this.liveQueued.delete(id);
        const controller = new AbortController();
        this.controllers.set(id, controller);
        const task = (async () => {
          let result = false;
          try { result = await this.downloadClaimed(id, controller.signal, manual, live); } catch { result = false; }
          this.waiters.get(id)?.resolve(result);
          this.controllers.delete(id);
          this.inFlight.delete(id);
          this.waiters.delete(id);
          if (result) {
            this.retryAttempt = 0;
            const attachment = await this.messages.getAttachment(id).catch(() => null);
            if (attachment) void this.recover(attachment.accountId);
          }
          this.scheduleScanRetry();
          this.kick();
          return result;
        })();
        this.inFlight.set(id, task);
      }
    })().catch((error: unknown) => {
      try {
        if (this.onDispatcherError) this.onDispatcherError(error);
        else console.error('Attachment recovery dispatcher failed; retry scheduled', error);
      } catch { /* Reporting cannot break the dispatcher. */ }
      if (!this.closed && !this.retryTimer) {
        const delay = Math.min(30_000, 250 * 2 ** Math.min(this.retryAttempt++, 7));
        this.retryTimer = setTimeout(() => { this.retryTimer = null; void this.recover(); }, delay);
      }
    }).finally(() => { this.dispatcher = null;
      this.scheduleScanRetry();
      if (!this.closed && !this.retryTimer && this.inFlight.size < this.maxConcurrent && (this.queued.size || this.recoveryScans.length)) this.kick(); });
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    for (const controller of this.controllers.values()) controller.abort(new Error('Attachment service shutting down'));
    for (const id of this.queued) {
      this.waiters.get(id)?.resolve(false);
      this.waiters.delete(id);
    }
    this.queued.clear();
    this.manualQueued.clear();
    this.liveQueued.clear();
    for (const entry of this.sentMedia.values()) clearTimeout(entry.timer);
    this.sentMedia.clear();
    this.recoveryScans.length = 0;
    this.scanGenerations.clear();
    // Both cache lanes are emptied: a waiting job resolves with null. The sweep loop stops at its next check.
    // The active cache run ends before shutdown returns. The wait is limited to 30 s, so a hung disk cannot block the close.
    for (const lane of [this.priorityLane, this.sweepLane]) {
      for (const job of lane.splice(0)) {
        this.cacheJobs.delete(job.attachmentId);
        job.resolve(null);
      }
    }
    const cacheDrain = Promise.allSettled([...(this.cacheWorker ? [this.cacheWorker] : []), ...(this.cacheSweep ? [this.cacheSweep] : [])]).then(() => undefined);
    let cacheTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([cacheDrain, new Promise<void>((resolve) => { cacheTimer = setTimeout(resolve, 30_000); })]);
    } finally { if (cacheTimer) clearTimeout(cacheTimer); }
    const drain = Promise.allSettled([...this.inFlight.values()]).then(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([drain, new Promise<void>((resolve) => { timer = setTimeout(resolve, 1_000); })]);
    } finally { if (timer) clearTimeout(timer); }
    try { await this.messages.revokeAttachmentOwner(this.ownerId, this.automaticAttemptLimit); }
    finally {
      for (const waiter of this.waiters.values()) waiter.resolve(false);
      this.waiters.clear();
    }
  }

  async resolveReadyPath(attachmentId: string): Promise<string | null> {
    if (!this.root) throw new Error('Managed attachment root is not configured');
    const item: Attachment | null = await this.messages.getAttachment(attachmentId);
    if (!item || item.status !== 'ready' || !item.relativePath || item.relativePath.includes('\\')
      || item.relativePath.startsWith('/') || item.relativePath.split('/').some((part) => !part || part === '..' || part === '.')) return null;
    const root = await realpath(this.root);
    const target = await realpath(resolve(root, ...item.relativePath.split('/')));
    const rel = relative(root, target);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    return target;
  }
}
