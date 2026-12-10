import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rmdir, unlink, writeFile, type FileHandle } from 'node:fs/promises';
import path, { isAbsolute, relative, resolve, sep, win32 } from 'node:path';
import type { Attachment, AttachmentStorageFolder, AttachmentStorageJob, AttachmentStorageRepository } from '@line-agent/database';
import { AttachmentStorageFolderError, normalizeRelativeFolder, singleCopyTarget } from '@line-agent/database';
import { CHAT_EXTRA_FOLDER_LIMIT, type ChatExtraFolderStatus, type WritableConversationKey } from '@line-agent/contracts';
import { buildAttachmentLocation, sanitizeAttachmentFilename, storeAttachment, type AttachmentFilesystemSafetyBroker } from '@line-agent/line-worker/attachment-storage';
import { removeManagedFile } from './managed-file-removal.js';
import { AttachmentClassifier, type ClassifierRunRequest } from './attachment-classifier.js';

type ActiveJob = { key: WritableConversationKey; controller: AbortController; promise: Promise<void> };
type ClaimRound = { excludedChatIds: ReadonlySet<string>; admission: Promise<void>; pending: boolean; resolveAdmission(): void };
const keyId = (key: WritableConversationKey) => JSON.stringify([key.accountId,key.chatType,key.chatId]);
const samePath = (a: string,b: string) => (process.platform === 'win32' ? win32.normalize(a).toLowerCase() === win32.normalize(b).toLowerCase() : path.normalize(a) === path.normalize(b));
const inside = (parent: string, child: string) => { const rel=relative(parent,child); return rel==='' || (rel!=='..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)); };
const validRelative = (value: string) => !!value && !isAbsolute(value) && !value.includes('\\') && !value.includes(':') && value.split('/').every((part)=>!!part&&part!=='.'&&part!=='..');
const sourceError = (error: unknown) => {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as {code:unknown}).code) : '';
  return /^[A-Z0-9_]{2,48}$/.test(code) ? code : 'COPY_FAILED';
};
/** The image types that the classifier can give to a model. */
const CLASSIFIER_IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
/** A larger image is not given to the model. The classifier then uses the name and the text only. */
const CLASSIFIER_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

/**
 * `\\localhost\C$\dir` (also `127.0.0.1`, `::1` and this computer's name) is the local path `C:\dir`. Null for any other path.
 * Protected-folder and workspace checks use the local form, so an administrative share cannot reach a folder that a local path could not.
 */
export function localPathOfAdminShare(value: string): string | null {
  const match = /^\\\\([^\\]+)\\([A-Za-z])\$(?:\\(.*))?$/.exec(value.replaceAll('/', '\\'));
  if (!match) return null;
  const host = match[1]!.toLowerCase();
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== hostname().toLowerCase()) return null;
  return `${match[2]!.toUpperCase()}:\\${match[3] ?? ''}`;
}

/** The reply to every `/folder temp ...` command. */
export const FIXED_DOWNLOAD_FOLDER_REPLY = '下載資料夾已固定為本聊天室資料夾的「附件」';
export type SecondaryRootErrorCode = 'NOT_ABSOLUTE' | 'NOT_DIRECTORY' | 'REPARSE_POINT' | 'PROTECTED_FOLDER' | 'OTHER_CHAT_FOLDER' | 'ACCESS_DENIED' | 'UNREACHABLE' | 'FAILED';
export type FolderActionErrorCode = SecondaryRootErrorCode | 'DUPLICATE_FOLDER' | 'LIMIT_REACHED' | 'NOT_FOUND' | 'INVALID_FOLDER' | 'FIXED_FOLDER';
/** `count` is the number of classification folders after the change. `backfill` is true when the history copy started. */
export type FolderActionResult = { ok: true; count: number; root?: string; folderId?: string; backfill?: boolean } | { ok: false; code: FolderActionErrorCode };
export type SubfolderErrorCode = 'NO_DEFAULT_FOLDER' | 'INVALID_SUBFOLDER' | 'OUTSIDE_DEFAULT_FOLDER';
export type SubfolderActionResult = FolderActionResult | { ok: false; code: SubfolderErrorCode };
/** The parts of a relative subfolder path (`a` or `a/b`, `/` only), or null when one part is not a safe Windows folder name. */
function subfolderSegments(value: string): string[] | null {
  if (!value || value.length > 1024) return null;
  const parts = value.split('/');
  if (parts.length > 16) return null;
  for (const part of parts) {
    try { if (sanitizeAttachmentFilename(part) !== part) return null; } catch { return null; }
  }
  return parts;
}
/** A validation failure of an extra folder path. The code is stable; the message is for logs only. */
class SecondaryRootError extends Error {
  constructor(readonly code: Exclude<SecondaryRootErrorCode, 'FAILED'>, message: string) { super(message); }
}

export interface AttachmentStorageServiceOptions {
  repository: AttachmentStorageRepository;
  messages: Pick<import('@line-agent/database').MessageRepository, 'getAttachment'>;
  attachmentRoot: string;
  windowsSafetyBroker?: AttachmentFilesystemSafetyBroker;
  protectedPaths?: readonly string[];
  workspaceRoot?(): Promise<string | null>;
  ownChatWorkspaceFolder?(key: WritableConversationKey): Promise<string | null>;
  /** The canonical path of the 附件 folder of a chat (Step 5 wires it to ChatFolderService.resolveAttachments). Absent or null: the copy fails and retries later. */
  chatAttachmentsRoot?(key: WritableConversationKey): Promise<string | null>;
  onError?(error: unknown): void;
  /**
   * The Agent classifier for a chat with 2 or more extra folders. Absent: a waiting attachment stays in the queue.
   * `run` makes one model run and resolves with the raw answer text.
   */
  classifier?: { run(request: ClassifierRunRequest): Promise<string>; onFailure?(error: unknown, info: { attempt: number; final: boolean }): void };
  /** App-managed directory for the image copies that the classifier gives to a model. Each copy is deleted after its run. */
  classifierDirectory?: string;
}

/** Durable, bounded secondary-copy and primary reclassification queue. */
export class AttachmentStorageService {
  private readonly active = new Set<ActiveJob>();
  private readonly admissions = new Set<Promise<unknown>>();
  private readonly pausedChats = new Map<string, WritableConversationKey>();
  private readonly claimRounds = new Set<ClaimRound>();
  private readonly lanes = new Map<string, Promise<string>>();
  private readonly classifier: AttachmentClassifier | null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private pumping: Promise<void> | null = null;
  private closed = false;

  constructor(private readonly options: AttachmentStorageServiceOptions) {
    this.classifier = options.classifier ? new AttachmentClassifier({ repository: options.repository, run: options.classifier.run,
      ...(options.classifier.onFailure ? { onFailure: options.classifier.onFailure } : {}),
      onCopyQueued: () => { void this.pump(); }, onError: (error) => this.options.onError?.(error) }) : null;
  }

  start(): void {
    if (this.closed || this.timer) return;
    this.timer = setInterval(() => { void this.pump(); void this.classifier?.tick(); }, 1_000);
    this.timer.unref?.();
    void this.trackAdmission(this.recoverQueues()).catch((error: unknown) => this.options.onError?.(error));
    void this.sweepClassifierDirectory();
    void this.pump();
  }

  /**
   * A ready attachment. The default 附件 folder row is ensured first, so every writable chat copies each attachment.
   * No classification folder: copy it to 附件. Otherwise the classifier decides, and 附件 is the fallback.
   */
  onPrimaryReady(key: WritableConversationKey, attachmentId: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    return this.trackAdmission((async () => {
      if (!await this.options.repository.ensureChatAttachmentsFolder(key) || this.closed) return;
      const folders = await this.options.repository.listFolders(key);
      if (folders.length === 0 || this.closed) return;
      const single = singleCopyTarget(folders);
      if (single) await this.options.repository.admitReadyAttachment(key, attachmentId, single.folderId);
      else {
        const earlier = await this.options.repository.getClassification(attachmentId);
        // A new file of an attachment that was decided before goes to the same folder again, when that folder is still active.
        // Otherwise (the folder is retired or removed, so the folder id is old or null) it goes to the default 附件 folder.
        // The result of the admit is not used: false also means that a job already targets the folder. A waiting one keeps its place.
        if (earlier?.status === 'decided') {
          const decided = earlier.folderId ? folders.find((folder) => folder.folderId === earlier.folderId) : undefined;
          const target = decided ?? folders.find((folder) => folder.kind === 'default');
          if (target) await this.options.repository.admitReadyAttachment(key, attachmentId, target.folderId);
        } else if (!earlier) await this.options.repository.enqueueClassification(key, attachmentId);
      }
      void this.pump();
      void this.classifier?.tick();
    })());
  }

  /** `/folder temp ...` in any form changes nothing. The download folder is fixed to the 附件 folder of the chat. */
  async executeFolderCommand(_key: WritableConversationKey, _actor: string, _command: import('./trigger-router.js').FolderCommand): Promise<string> {
    return FIXED_DOWNLOAD_FOLDER_REPLY;
  }

  /** The extra folders of one chat, the progress of each copy queue, the attachments that wait for the classifier and the last decisions. */
  async getStatus(key: WritableConversationKey): Promise<ChatExtraFolderStatus> {
    await this.options.repository.ensureChatAttachmentsFolder(key);
    const base = await this.attachmentsPathOf(key);
    const [folders, progress, waitingClassification, decisions] = await Promise.all([this.options.repository.listFolders(key),
      this.options.repository.getFolderProgress(key), this.options.repository.countWaitingClassifications(key), this.options.repository.listRecentClassifications(key, 10)]);
    const rootOf = (folder: AttachmentStorageFolder) => this.displayRoot(base, folder);
    const counts = (folderId: string) => { const entry = progress.get(folderId);
      return { queued: entry?.queued ?? 0, claimed: entry?.claimed ?? 0, completed: entry?.completed ?? 0, failed: entry?.failed ?? 0 }; };
    const fallback = folders.find((folder) => folder.kind === 'default');
    return {
      defaultFolder: fallback ? { folderId: fallback.folderId, root: rootOf(fallback), ...counts(fallback.folderId) } : null,
      folders: folders.filter((folder) => folder.kind === 'classified').map((folder) => ({ folderId: folder.folderId, root: rootOf(folder),
        description: folder.description, ...counts(folder.folderId) })),
      waitingClassification, decisions,
    };
  }

  /** The path that a folder shows: 附件 path plus the relative root. Without a 附件 path, the names `附件` and `附件/a/b`. */
  private displayRoot(base: string | null, folder: AttachmentStorageFolder): string {
    const parts = folder.relativeRoot ? folder.relativeRoot.split('/') : [];
    return base ? path.join(base, ...parts) : ['附件', ...parts].join('/');
  }

  /** The path of one extra folder of a chat, or null. Null also when 附件 cannot be resolved. */
  async getFolderRoot(key: WritableConversationKey, folderId: string): Promise<string | null> {
    const folder = (await this.options.repository.listFolders(key)).find((entry) => entry.folderId === folderId);
    const base = await this.attachmentsPathOf(key);
    return folder && base ? this.displayRoot(base, folder) : null;
  }

  /** Start the history copy to the default folder when the single-folder rule applies to these folders. */
  private backfill(key: WritableConversationKey, folders: readonly AttachmentStorageFolder[]): boolean {
    const target = singleCopyTarget(folders);
    if (target) void this.trackAdmission(this.admitPages(key, target.folderId, 'secondary')).catch((error: unknown) => this.options.onError?.(error));
    return target !== null;
  }

  /**
   * Add a classification folder inside the 附件 folder of the chat. `relativePath` is one name or `a/b` with `/` only; every part follows
   * the attachment file name rules (no `..`, drive letter, reserved name, trailing dot or space, invalid character). Missing parts are
   * created one by one, and a part that is a link or junction is refused before anything is created below it, so nothing is made outside 附件.
   * The default 附件 row is ensured first. The same limit and duplicate rules apply as in the repository.
   */
  addSubfolder(key: WritableConversationKey, relativePath: string, description = ''): Promise<SubfolderActionResult> {
    const text = description.trim();
    return this.inLane(key, async (): Promise<SubfolderActionResult> => {
      const segments = subfolderSegments(relativePath);
      if (!segments) return { ok: false, code: 'INVALID_SUBFOLDER' };
      try {
        const base = await this.options.repository.ensureChatAttachmentsFolder(key);
        if (!base) return { ok: false, code: 'NO_DEFAULT_FOLDER' };
        const folders = await this.options.repository.listFolders(key);
        if (folders.filter((folder) => folder.kind === 'classified').length >= CHAT_EXTRA_FOLDER_LIMIT) return { ok: false, code: 'LIMIT_REACHED' };
        const attachments = await this.attachmentsPathOf(key);
        if (!attachments) return { ok: false, code: 'FAILED' };
        const realBase = await realpath(attachments).catch((error: unknown) => { throw this.rootFailure(error); });
        let current = realBase;
        for (const segment of segments) {
          const next = path.join(current, segment);
          let info = await lstat(next).catch((error: unknown) => {
            if (error && typeof error === 'object' && 'code' in error && (error as { code: unknown }).code === 'ENOENT') return null;
            throw this.rootFailure(error);
          });
          if (!info) {
            await mkdir(next).catch((error: unknown) => { throw this.rootFailure(error); });
            info = await lstat(next).catch((error: unknown) => { throw this.rootFailure(error); });
          }
          if (info.isSymbolicLink()) return { ok: false, code: 'OUTSIDE_DEFAULT_FOLDER' };
          if (!info.isDirectory()) return { ok: false, code: 'NOT_DIRECTORY' };
          current = next;
        }
        const realTarget = await realpath(current).catch((error: unknown) => { throw this.rootFailure(error); });
        if (!inside(realBase, realTarget) || samePath(realBase, realTarget)) return { ok: false, code: 'OUTSIDE_DEFAULT_FOLDER' };
        const saved = await this.options.repository.addFolder(key, segments.join('/'), text);
        return { ok: true, count: saved.folders.filter((folder) => folder.kind === 'classified').length, root: realTarget, folderId: saved.folder.folderId,
          backfill: this.backfill(key, saved.folders) };
      } catch (error) {
        if (error instanceof SecondaryRootError) return { ok: false, code: error.code };
        if (error instanceof AttachmentStorageFolderError) return { ok: false, code: error.code };
        this.options.onError?.(error);
        return { ok: false, code: 'FAILED' };
      }
    });
  }

  /** Add a classification folder (at most 10) by name inside 附件. An absolute path gives FIXED_FOLDER; an invalid name gives INVALID_FOLDER. */
  async addFolder(key: WritableConversationKey, name: string, description = ''): Promise<FolderActionResult> {
    if (isAbsolute(name) || win32.isAbsolute(name) || /^[A-Za-z]:/.test(name.trim()) || /^[\\/]{2}/.test(name.trim())) return { ok: false, code: 'FIXED_FOLDER' };
    const result = await this.addSubfolder(key, name.trim().replaceAll('\\', '/'), description);
    if (result.ok) return result;
    const code = result.code;
    return { ok: false, code: code === 'INVALID_SUBFOLDER' ? 'INVALID_FOLDER' : code === 'NO_DEFAULT_FOLDER' ? 'FAILED' : code === 'OUTSIDE_DEFAULT_FOLDER' ? 'REPARSE_POINT' : code };
  }

  /** The fixed attachment location (the primary root). It never changes with the extra folders. */
  get fixedLocation(): string { return this.options.attachmentRoot; }

  /** The default folder is always the chat 附件 folder. It cannot be set or replaced. */
  async setDefaultFolder(_key: WritableConversationKey, _candidate: string): Promise<FolderActionResult> {
    return { ok: false, code: 'FIXED_FOLDER' };
  }

  /** Remove one folder of either kind. Its waiting copies stop; the files on disk stay. */
  removeFolder(key: WritableConversationKey, folderId: string): Promise<FolderActionResult> {
    return this.inLane(key, () => this.removeFoldersLocked(key, [folderId]));
  }

  private async removeFoldersLocked(key: WritableConversationKey, folderIds: readonly string[]): Promise<FolderActionResult> {
    const id = keyId(key);
    this.pausedChats.set(id, key);
    try {
      await this.cancelAndDrain(key);
      let remaining: AttachmentStorageFolder[] = [];
      for (const folderId of folderIds) remaining = (await this.options.repository.removeFolder(key, folderId)).remaining;
      return { ok: true, count: remaining.filter((folder) => folder.kind === 'classified').length, backfill: this.backfill(key, remaining) };
    } catch (error) {
      if (error instanceof AttachmentStorageFolderError) return { ok: false, code: error.code };
      this.options.onError?.(error);
      return { ok: false, code: 'FAILED' };
    } finally {
      this.pausedChats.delete(id);
      void this.pump();
    }
  }

  /** Save the description (0 to 200 characters, white space at both ends removed). */
  setFolderDescription(key: WritableConversationKey, folderId: string, description: string): Promise<FolderActionResult> {
    return this.inLane(key, async (): Promise<FolderActionResult> => {
      try {
        const saved = await this.options.repository.setFolderDescription(key, folderId, description.trim());
        return saved ? { ok: true, count: 0 } : { ok: false, code: 'NOT_FOUND' };
      } catch (error) { this.options.onError?.(error); return { ok: false, code: 'FAILED' }; }
    });
  }

  /** Queue the failed secondary copies of one chat again. Returns the count. */
  retryFailed(key: WritableConversationKey): Promise<number> {
    return this.inLane(key, async () => {
      const count = await this.options.repository.retryFailed(key);
      void this.pump();
      return count;
    });
  }

  /**
   * A private copy of an image for one classifier run, inside the classifier directory. The source is opened with the same
   * checks as a copy job. Null: no directory, a type that models cannot read, or an image over 20 MB. The caller deletes the copy.
   */
  async prepareClassifierImage(relativePath: string): Promise<{ path: string; cleanup(): Promise<void> } | null> {
    const directory = this.options.classifierDirectory;
    const extension = path.extname(relativePath).toLowerCase();
    if (!directory || !CLASSIFIER_IMAGE_EXTENSIONS.has(extension)) return null;
    const source = await this.openManagedSource(relativePath);
    try {
      if (source.size > CLASSIFIER_IMAGE_MAX_BYTES) return null;
      await mkdir(directory, { recursive: true });
      const target = path.join(directory, `${randomUUID()}${extension}`);
      await writeFile(target, await source.handle.readFile(), { flag: 'wx' });
      return { path: target, cleanup: async () => { await unlink(target).catch(() => undefined); } };
    } finally { await source.handle.close().catch(() => undefined); }
  }

  /** Delete the image copies that a stopped app left. No run is active when the service starts. */
  private async sweepClassifierDirectory(): Promise<void> {
    const directory = this.options.classifierDirectory;
    if (!directory) return;
    try {
      for (const entry of await readdir(directory, { withFileTypes: true })) if (entry.isFile()) await unlink(path.join(directory, entry.name)).catch(() => undefined);
    } catch { /* The directory does not exist before the first image. */ }
  }

  private inLane<T>(key: WritableConversationKey, work: () => Promise<T>): Promise<T> {
    const id = keyId(key);
    const prior = this.lanes.get(id) ?? Promise.resolve('');
    const run = prior.then(work);
    const tail = run.then(() => '', () => '');
    this.lanes.set(id, tail);
    void tail.finally(() => { if (this.lanes.get(id) === tail) this.lanes.delete(id); });
    return run;
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const job of this.active) job.controller.abort(new Error('Storage service stopping'));
    await Promise.allSettled([...this.active].map((job)=>job.promise));
    await this.pumping?.catch(()=>undefined);
    await this.classifier?.shutdown();
    while(this.admissions.size)await Promise.allSettled([...this.admissions]);
  }

  private trackAdmission<T>(task: Promise<T>): Promise<T> {
    this.admissions.add(task);
    void task.finally(()=>this.admissions.delete(task)).catch(()=>undefined);
    return task;
  }

  /** The canonical path of the chat 附件 folder, or null when the option is absent or the folder cannot be resolved. */
  private async attachmentsPathOf(key: WritableConversationKey): Promise<string | null> {
    if (!this.options.chatAttachmentsRoot) return null;
    try { return await this.options.chatAttachmentsRoot(key); } catch (error) { this.options.onError?.(error); return null; }
  }

  /**
   * The target root of one folder row: the 附件 path of the chat plus the relative root (segments joined with the platform separator).
   * Missing segments are created one by one; a segment that is a link or junction is refused. The canonical result must stay inside 附件.
   */
  private async resolveFolderRoot(key: WritableConversationKey, folder: AttachmentStorageFolder): Promise<string> {
    const base = await this.attachmentsPathOf(key);
    if (!base) throw new Error('ATTACHMENTS_ROOT_UNAVAILABLE');
    const realBase = await realpath(base).catch((error: unknown) => { throw this.rootFailure(error); });
    const relativeRoot = folder.relativeRoot;
    if (relativeRoot === null || (relativeRoot !== '' && normalizeRelativeFolder(relativeRoot) !== relativeRoot)) throw new Error('FOLDER_STALE');
    if (relativeRoot === '') return realBase;
    let current = realBase;
    for (const segment of relativeRoot.split('/')) {
      const next = path.join(current, segment);
      let info = await lstat(next).catch((error: unknown) => {
        if (error && typeof error === 'object' && 'code' in error && (error as { code: unknown }).code === 'ENOENT') return null;
        throw this.rootFailure(error);
      });
      if (!info) {
        await mkdir(next).catch((error: unknown) => { throw this.rootFailure(error); });
        info = await lstat(next).catch((error: unknown) => { throw this.rootFailure(error); });
      }
      if (info.isSymbolicLink()) throw new SecondaryRootError('REPARSE_POINT', 'A folder inside the attachments folder cannot be a link');
      if (!info.isDirectory()) throw new SecondaryRootError('NOT_DIRECTORY', 'A folder inside the attachments folder must be a directory');
      current = next;
    }
    const realTarget = await realpath(current).catch((error: unknown) => { throw this.rootFailure(error); });
    if (!inside(realBase, realTarget) || samePath(realBase, realTarget)) throw new SecondaryRootError('REPARSE_POINT', 'The folder leaves the attachments folder');
    return realTarget;
  }

  /** Map a failed file system call to a result code: a missing path, no access, or a share that cannot be reached. */
  private rootFailure(error: unknown): unknown {
    const code = error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : '';
    if (code === 'ENOENT' || code === 'ENOTDIR') return new SecondaryRootError('NOT_DIRECTORY', 'Secondary root does not exist');
    if (code === 'EACCES' || code === 'EPERM') return new SecondaryRootError('ACCESS_DENIED', 'Secondary root cannot be accessed');
    if (['UNKNOWN', 'EIO', 'ENETUNREACH', 'ENETDOWN', 'EHOSTUNREACH', 'EHOSTDOWN', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'EBUSY'].includes(code))
      return new SecondaryRootError('UNREACHABLE', 'Secondary root cannot be reached');
    return error;
  }

  private async cancelAndDrain(key: WritableConversationKey): Promise<void> {
    const id=keyId(key);
    for (;;) {
      // A claim request that started before this chat was paused may still
      // return one of its jobs. Wait until that result has been classified and
      // dispatched, but do not wait for copies belonging to other chats.
      const rounds=[...this.claimRounds].filter((round)=>round.pending&&!round.excludedChatIds.has(id));
      await Promise.all(rounds.map((round)=>round.admission));
      const jobs=[...this.active].filter((job)=>keyId(job.key)===id);
      for(const job of jobs)job.controller.abort(new Error('Extra storage folder removed'));
      await Promise.allSettled(jobs.map((job)=>job.promise));
      const hasRelevantRound=[...this.claimRounds].some((round)=>round.pending&&!round.excludedChatIds.has(id));
      if(!hasRelevantRound&&![...this.active].some((job)=>keyId(job.key)===id))return;
    }
  }

  /**
   * Walks the chats that still need the history copy, one bounded page at a time (the cursor is the last chat of the page, so no full list is held).
   * Each chat gets its default 附件 folder row; the history of the chat is admitted to that folder in pages of 200 rows.
   * When a chat is walked to the end without an error, the default folder is marked as backfilled. A restart continues with the chats that are not marked.
   */
  private async recoverQueues(): Promise<void> {
    let after: WritableConversationKey|null=null;
    for(let round=0;round<1_000_000&&!this.closed;round+=1){
      const page: {chats: WritableConversationKey[];next: WritableConversationKey|null}=await this.options.repository.listBackfillChatPage(after,50);
      for(const key of page.chats){
        if(this.closed)return;
        try{await this.backfillChat(key);}
        catch(error){this.options.onError?.(error);}
      }
      if(!page.next)break;
      after=page.next;
    }
    // Reclassification recovery does not depend on the backfill marker: every group or room chat with an old year/month path is walked.
    for(const key of await this.options.repository.listRecoveryChats()){
      if(this.closed)return;
      try{await this.admitPages(key,null,'reclassify');}
      catch(error){this.options.onError?.(error);}
    }
    await this.pump();
  }

  private async backfillChat(key: WritableConversationKey): Promise<void> {
    const fallback=await this.options.repository.ensureChatAttachmentsFolder(key);
    if(!fallback)return;
    const complete=await this.admitPages(key,fallback.folderId,'secondary');
    if(complete&&!this.closed)await this.options.repository.markBackfilled(key,fallback.folderId);
  }

  /** Admits the history in pages. Returns true when the walk reached the end of the history (an error rejects, a closed service returns false). */
  private async admitPages(key: WritableConversationKey,folderId: string|null,target: 'secondary'|'reclassify'): Promise<boolean> {
    let after: string|null=null;
    for(let page=0;page<100_000;page+=1){
      if(this.closed)return false;
      const result=await this.options.repository.admitReadyPage(key,folderId,target,after,200);
      if(!result.selected||!result.lastAttachmentId||result.lastAttachmentId===after)return true;
      after=result.lastAttachmentId;
      if(result.selected<200)return true;
    }
    return false;
  }

  private pump(): Promise<void> {
    if(this.closed)return Promise.resolve();
    if(this.pumping)return this.pumping;
    const run=(async()=>{
      while(!this.closed){
        const excluded=[...this.pausedChats.values()];
        let settleAdmission!:()=>void;
        const admission=new Promise<void>((resolve)=>{settleAdmission=resolve;});
        const round:ClaimRound={excludedChatIds:new Set(excluded.map(keyId)),admission,pending:true,resolveAdmission:()=>{
          if(!round.pending)return;
          round.pending=false;
          settleAdmission();
        }};
        this.claimRounds.add(round);
        try{
          const jobs=await this.options.repository.claimJobs(4,excluded);
          let pendingAdmissions=jobs.length;
          if(!pendingAdmissions)round.resolveAdmission();
          const admitted=()=>{pendingAdmissions-=1;if(pendingAdmissions===0)round.resolveAdmission();};
          const dispatched=jobs.map((job)=>this.runClaim(job,admitted));
          if(!jobs.length)break;
          await Promise.all(dispatched);
        }finally{
          round.resolveAdmission();
          this.claimRounds.delete(round);
        }
      }
    })().catch((error:unknown)=>this.options.onError?.(error)).finally(()=>{if(this.pumping===run)this.pumping=null;});
    this.pumping=run;
    return run;
  }

  private async runClaim(job: AttachmentStorageJob,onAdmission:()=>void=()=>undefined): Promise<void> {
    const key: WritableConversationKey={accountId:job.accountId,chatType:job.chatType,chatId:job.chatId};
    if(this.closed||this.pausedChats.has(keyId(key))){try{await this.options.repository.releaseClaim(job);}finally{onAdmission();}return;}
    const controller=new AbortController();
    const active: ActiveJob={key,controller,promise:Promise.resolve()};
    active.promise=this.copyClaim(job,controller.signal).catch(async(error:unknown)=>{
      await this.options.repository.failClaim(job,sourceError(error)).catch((writeError:unknown)=>this.options.onError?.(writeError));
    }).finally(()=>this.active.delete(active));
    this.active.add(active);
    onAdmission();
    await active.promise;
  }

  private async copyClaim(job: AttachmentStorageJob,signal: AbortSignal): Promise<void> {
    // A thread attachment is never downloaded or copied (the download command excludes thread).
    if((job.chatType as string)==='thread')throw Object.assign(new Error('THREAD_UNSUPPORTED'),{code:'THREAD_UNSUPPORTED'});
    const key: WritableConversationKey={accountId:job.accountId,chatType:job.chatType,chatId:job.chatId};
    const attachment=await this.options.messages.getAttachment(job.attachmentId);
    if(signal.aborted)throw new Error('COPY_CANCELLED');
    if(!attachment||attachment.status!=='ready'||!attachment.relativePath||!attachment.sha256||attachment.sizeBytes===null)throw new Error('SOURCE_NOT_READY');
    // A secondary job copies to the folder it carries. A folder that no longer exists, or a legacy folder, makes the job stale.
    const folder=job.targetKind==='secondary'?(await this.options.repository.listFolders(key)).find((entry)=>entry.folderId===job.folderId):undefined;
    if(job.targetKind==='secondary'&&(!folder||folder.placement!=='chat_attachments'))throw new Error('FOLDER_STALE');
    // The target root is computed again for each copy from the chat 附件 folder and the relative root. The stored `root` is never used.
    const root=job.targetKind==='secondary'?await this.resolveFolderRoot(key,folder!):this.options.attachmentRoot;
    if(signal.aborted)throw new Error('COPY_CANCELLED');
    const identity={accountId:attachment.accountId,chatType:job.chatType,chatId:attachment.chatId,messageId:attachment.messageId,externalAttachmentId:attachment.externalAttachmentId};
    const sender={id:attachment.senderId??'unknown',displayName:attachment.senderDisplayName??null};
    // An unnamed attachment keeps the file name it already has, so a copy keeps the extension chosen from its bytes.
    const storedName=attachment.relativePath.split('/').at(-1)??'';
    const originalFileName=attachment.name??(/^attachment\.(?:jpg|png|gif|webp)$/.test(storedName)?storedName:'attachment.bin');
    const target=buildAttachmentLocation({root,identity,occurredAt:attachment.occurredAt,originalFileName,sender,
      ...(job.targetKind==='secondary'?{layout:'secondary' as const}:{layout:'primary' as const})});
    const source=await this.openManagedSource(attachment.relativePath);
    try{
      const copied=await storeAttachment({root,identity,occurredAt:attachment.occurredAt,originalFileName,sender,
        ...(job.targetKind==='secondary'?{layout:'secondary' as const}:{layout:'primary' as const}),source:this.verifiedSource(source,attachment,signal),
        maxBytes:Math.max(attachment.sizeBytes,1),timeoutMs:120_000,signal},
        this.options.windowsSafetyBroker?{windowsSafetyBroker:this.options.windowsSafetyBroker}:{});
      if(copied.sha256!==attachment.sha256||copied.size!==attachment.sizeBytes)throw new Error('COPY_VERIFY_FAILED');
      if(signal.aborted)throw new Error('COPY_CANCELLED');
      const committed=await this.options.repository.completeClaim(job,attachment.relativePath,copied.managedRelativePath);
      if(!committed){
        // The attachment row is gone when a purge of an unfinished first import deleted it between the copy and this commit.
        // The purge queue holds no path for this copy, so the file that this job just published is removed here (its path
        // belongs to this attachment only). Any other cause of a stale job keeps the file, as before.
        if(!await this.options.messages.getAttachment(job.attachmentId))await this.removeOrphanCopy(key,job,folder?.relativeRoot??null,target.managedRelativePath);
        throw new Error('FOLDER_STALE');
      }
      if(job.targetKind==='reclassify'&&!samePath(source.path,target.absolutePath)){
        await source.handle.close();
        await this.removeExactOldPath(source,attachment.relativePath);
      }
    }finally{await source.handle.close().catch(()=>undefined);}
  }

  private async openManagedSource(relativePath: string): Promise<{handle:FileHandle;path:string;dev:number;ino:number;size:number;mtimeMs:number}> {
    if(!validRelative(relativePath))throw new Error('SOURCE_PATH_INVALID');
    const root=resolve(this.options.attachmentRoot),rootStat=await lstat(root),rootReal=await realpath(root);
    if(!rootStat.isDirectory()||rootStat.isSymbolicLink())throw new Error('SOURCE_ROOT_INVALID');
    let current=rootReal;
    for(const segment of relativePath.split('/')){
      current=path.join(current,segment);
      const named=await lstat(current),canonical=await realpath(current),rel=relative(rootReal,canonical);
      if(named.isSymbolicLink()||!rel||rel==='..'||rel.startsWith(`..${sep}`)||isAbsolute(rel))throw new Error('SOURCE_PATH_UNSAFE');
    }
    const handle=await open(current,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
    try{
      const held=await handle.stat(),named=await lstat(current);
      if(!held.isFile()||named.isSymbolicLink()||!named.isFile()||held.dev!==named.dev||held.ino!==named.ino||held.size!==named.size)throw new Error('SOURCE_IDENTITY_CHANGED');
      return{handle,path:current,dev:held.dev,ino:held.ino,size:held.size,mtimeMs:held.mtimeMs};
    }catch(error){await handle.close();throw error;}
  }

  private async *verifiedSource(source:{handle:FileHandle;path:string;dev:number;ino:number;size:number;mtimeMs:number},attachment:Attachment,signal:AbortSignal):AsyncIterable<Uint8Array>{
    if(source.size!==attachment.sizeBytes)throw new Error('SOURCE_SIZE_MISMATCH');
    const hash=createHash('sha256'),buffer=Buffer.allocUnsafe(64*1024);let position=0;
    while(position<source.size){
      if(signal.aborted)throw new Error('COPY_CANCELLED');
      const read=await source.handle.read(buffer,0,Math.min(buffer.length,source.size-position),position);
      if(read.bytesRead<=0)throw new Error('SOURCE_TRUNCATED');
      const chunk=Buffer.from(buffer.subarray(0,read.bytesRead));hash.update(chunk);position+=read.bytesRead;yield chunk;
    }
    const final=await source.handle.stat(),named=await lstat(source.path);
    if(!final.isFile()||final.dev!==source.dev||final.ino!==source.ino||final.size!==source.size||final.mtimeMs!==source.mtimeMs
      ||named.isSymbolicLink()||!named.isFile()||named.dev!==source.dev||named.ino!==source.ino||named.size!==source.size)throw new Error('SOURCE_IDENTITY_CHANGED');
    if(hash.digest('hex')!==attachment.sha256)throw new Error('SOURCE_HASH_MISMATCH');
  }

  /** Removes one published copy that no database row owns, then the empty folders above it up to (not including) the root. */
  private async removeOrphanCopy(key:WritableConversationKey,job:AttachmentStorageJob,relativeRoot:string|null,managedRelativePath:string):Promise<void>{
    try{
      const secondary=job.targetKind==='secondary';
      // Another row that owns this path keeps the file. One query right before the delete.
      if(await this.options.repository.isCopyPathOwned(secondary?job.folderId:null,managedRelativePath))return;
      if(!secondary){await removeManagedFile(this.options.attachmentRoot,managedRelativePath.split('/'));return;}
      const base=await this.attachmentsPathOf(key);
      if(!base||relativeRoot===null)return;
      const rootSegments=relativeRoot===''?[]:relativeRoot.split('/');
      await removeManagedFile(base,[...rootSegments,...managedRelativePath.split('/')],rootSegments.length);
    }catch(error){this.options.onError?.(error);}
  }

  private async removeExactOldPath(source:{path:string;dev:number;ino:number},relativePath:string):Promise<void>{
    if(!validRelative(relativePath))return;
    try{
      const stat=await lstat(source.path);
      if(stat.isFile()&&!stat.isSymbolicLink()&&stat.dev===source.dev&&stat.ino===source.ino)await unlink(source.path);
      let directory=path.dirname(source.path);const root=resolve(this.options.attachmentRoot);
      while(directory!==root&&inside(root,directory)){
        await rmdir(directory).catch(()=>undefined);
        const parent=path.dirname(directory);if(parent===directory)break;directory=parent;
      }
    }catch{/* A failed exact cleanup leaves the committed file readable at its new canonical path. */}
  }
}
