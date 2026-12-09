import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { isMissingFileError, type PreviewAuthority, type PreviewRequester, type PreviewRecord } from './attachment-preview.js';
import { classifyReadyFile, type AttachmentIntegrity, type IntegrityObservation, type IntegrityRecord } from './attachment-integrity.js';
import { diagnosticFailure, sniffImageMimeType, type SafeDiagnostic } from '@line-agent/contracts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;
const IMAGE_FILE_EXTENSION = /\.(?:jpe?g|png|gif|webp)$/i;

function samePath(left: string, right: string): boolean {
  const normalize = (value: string) => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value);
  return normalize(left) === normalize(right);
}

function safeRelative(value: string): boolean {
  return !!value && !path.isAbsolute(value) && !value.includes('\\') && !value.includes(':')
    && value.split('/').every((part) => !!part && part !== '.' && part !== '..');
}

function sameRecord(left: PreviewRecord, right: PreviewRecord | null): boolean {
  return !!right && right.attachmentId === left.attachmentId && right.accountId === left.accountId
    && right.chatType === left.chatType && right.chatId === left.chatId && right.status === 'ready'
    && right.relativePath === left.relativePath && right.sizeBytes === left.sizeBytes && right.sha256 === left.sha256;
}

function validRecord(record: PreviewRecord | null, id: string): record is PreviewRecord & {
  accountId: string; chatType: 'direct' | 'group' | 'room' | 'community'; chatId: string;
  relativePath: string; sizeBytes: number; sha256: string;
} {
  return !!record && record.attachmentId === id && record.status === 'ready'
    && typeof record.accountId === 'string' && !!record.accountId
    && ['direct', 'group', 'room', 'community'].includes(record.chatType ?? '') && typeof record.chatId === 'string' && !!record.chatId
    && typeof record.relativePath === 'string' && safeRelative(record.relativePath)
    && Number.isSafeInteger(record.sizeBytes) && record.sizeBytes! >= 0 && record.sizeBytes! <= MAX_FILE_BYTES
    && typeof record.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(record.sha256);
}

async function closeQuietly(handle: FileHandle): Promise<void> { await handle.close().catch(() => undefined); }

type HeldSource = { handle: FileHandle; path: string; launchPath: string; dev: number; ino: number; size: number; mtimeMs: number };

/**
 * Finds the folder of one chat from the stored relative path of one of its files.
 * The primary layout is accounts/<account>/<chatType>/<chat>/..., so the first four segments are the chat folder.
 * An older layout gives the folder that holds the file. The path must stay inside the managed root.
 * Returns null when the path is unsafe, outside the root, a link, or not an existing directory.
 */
export async function resolveStoredAttachmentFolder(root: string, relativePath: string): Promise<string | null> {
  if (!path.isAbsolute(root) || !safeRelative(relativePath)) return null;
  const segments = relativePath.split('/');
  const folderSegments = segments[0] === 'accounts' && segments.length > 4 ? segments.slice(0, 4) : segments.slice(0, -1);
  if (folderSegments.length === 0) return null;
  try {
    const configuredRoot = path.resolve(root);
    const rootInfo = await lstat(configuredRoot);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return null;
    const rootReal = await realpath(configuredRoot);
    let current = rootReal;
    for (const segment of folderSegments) {
      current = path.join(current, segment);
      const entry = await lstat(current), canonical = await realpath(current);
      const withinRoot = path.relative(rootReal, canonical);
      if (entry.isSymbolicLink() || !withinRoot || withinRoot === '..' || withinRoot.startsWith(`..${path.sep}`) || path.isAbsolute(withinRoot)) return null;
    }
    return (await lstat(current)).isDirectory() ? current : null;
  } catch { return null; }
}

/** Opens an already-managed attachment by its original path after verifying the stored bytes. */
export class AttachmentOpenService {
  readonly #root: string;
  readonly #rootDev: number;
  readonly #rootIno: number;
  readonly #authority: PreviewAuthority;
  readonly #openPath: (file: string) => Promise<string>;
  readonly #viewImage: ((attachmentId: string, requester: PreviewRequester) => Promise<boolean>) | undefined;
  readonly #afterAcquire: (() => Promise<void>) | undefined;
  readonly #onDiagnostic: ((diagnostic: SafeDiagnostic, identity?: import('@line-agent/contracts').DiagnosticIdentity) => void) | undefined;
  readonly #integrity: AttachmentIntegrity | undefined;
  readonly #handles = new Set<FileHandle>();
  readonly #cancelSubscribers = new Set<() => void>();
  #closed = false;
  #active = 0;

  constructor(options: { root: string; authority: PreviewAuthority; openPath(file: string): Promise<string>;
    /** Opens the in-app viewer. Used for image files whose stored name has no image extension. */
    viewImage?(attachmentId: string, requester: PreviewRequester): Promise<boolean>; afterAcquire?: () => Promise<void>;
    /** Repairs a ready row whose file failed the integrity check. */
    integrity?: AttachmentIntegrity;
    onDiagnostic?: (diagnostic: SafeDiagnostic, identity?: import('@line-agent/contracts').DiagnosticIdentity) => void }) {
    this.#integrity = options.integrity;
    if (!path.isAbsolute(options.root)) throw new Error('Attachment root must be absolute');
    const configuredRoot = path.resolve(options.root), rootInfo = lstatSync(configuredRoot);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('Attachment root must be a managed directory');
    this.#root = configuredRoot; this.#rootDev = rootInfo.dev; this.#rootIno = rootInfo.ino;
    this.#authority = options.authority;
    this.#openPath = options.openPath;
    this.#viewImage = options.viewImage;
    this.#afterAcquire = options.afterAcquire;
    this.#onDiagnostic = options.onDiagnostic;
  }

  open(attachmentId: string, requester: PreviewRequester): Promise<boolean> {
    if (this.#closed || this.#active >= 2 || !UUID.test(attachmentId)
      || !Number.isSafeInteger(requester.senderId) || requester.senderId < 0) return Promise.resolve(false);
    this.#active++;
    let cancel!: () => void;
    const cancelled = new Promise<boolean>((resolve) => { cancel = () => resolve(false); });
    this.#cancelSubscribers.add(cancel);
    const identity = { requestId: attachmentId, correlationId: randomUUID() };
    const operation = this.#doOpen(attachmentId, requester, identity).catch((error: unknown) => {
      if (!this.#closed) try { this.#onDiagnostic?.(diagnosticFailure('attachment', 'read', error), identity); } catch { /* observer only */ }
      return false;
    })
      .finally(() => { this.#active--; this.#cancelSubscribers.delete(cancel); });
    return Promise.race([operation, cancelled]).finally(() => this.#cancelSubscribers.delete(cancel));
  }

  inventory(): { active: number; handles: number; cancellationSubscribers: number } {
    return { active: this.#active, handles: this.#handles.size, cancellationSubscribers: this.#cancelSubscribers.size };
  }

  shutdown(): Promise<void> {
    if (!this.#closed) {
      this.#closed = true;
      for (const cancel of this.#cancelSubscribers) cancel();
      this.#cancelSubscribers.clear();
      for (const handle of this.#handles) void closeQuietly(handle).finally(() => this.#handles.delete(handle));
    }
    return Promise.resolve();
  }

  /** `retried`: the file was restored from a copy and is read one more time. A second restore never starts a third read. */
  async #doOpen(id: string, requester: PreviewRequester, identity: import('@line-agent/contracts').DiagnosticIdentity, retried = false): Promise<boolean> {
    let source: HeldSource | null = null;
    try {
      const first = await this.#authority.lookup(id, requester);
      if (this.#closed || !validRecord(first, id)) return false;
      const ready: IntegrityRecord = { attachmentId: id, accountId: first.accountId, relativePath: first.relativePath, sizeBytes: first.sizeBytes, sha256: first.sha256 };
      try { source = await this.#acquire(first.relativePath); }
      catch (error) {
        if (!isMissingFileError(error)) throw error;
        source = null;
      }
      if (this.#closed) return false;
      // A ready row whose file is absent or cannot be held is an integrity failure. Shutdown stays silent.
      if (!source) {
        const settled = await this.#integrity?.settle(ready, { kind: 'missing' });
        if (settled?.action === 'restored' && !retried && !this.#closed) return await this.#doOpen(id, requester, identity, true);
        return false;
      }
      await this.#afterAcquire?.();
      if (this.#closed) return false;
      const initial = await source.handle.stat();
      if (this.#closed || !this.#sameIdentity(source, initial) || initial.size > MAX_FILE_BYTES) return false;
      const hash = createHash('sha256'), chunk = Buffer.alloc(HASH_CHUNK_BYTES);
      let position = 0;
      let prefix = Buffer.alloc(0);
      while (position < initial.size) {
        if (this.#closed) return false;
        const read = await source.handle.read(chunk, 0, Math.min(chunk.length, initial.size - position), position);
        if (this.#closed || read.bytesRead <= 0) return false;
        hash.update(chunk.subarray(0, read.bytesRead));
        if (prefix.length < 12) prefix = Buffer.concat([prefix, chunk.subarray(0, Math.min(read.bytesRead, 12 - prefix.length))]);
        position += read.bytesRead;
      }
      if (this.#closed) return false;
      // The length of the file is checked here against the row, after the hash. A file with the right hash and another length is the right file.
      let expectedSize = first.sizeBytes;
      const observation: IntegrityObservation = { kind: 'read', byteLength: initial.size, sha256: hash.digest('hex') };
      const verdict = classifyReadyFile(ready, observation);
      if (verdict.kind !== 'ok') {
        const settled = await this.#integrity?.settle(ready, observation);
        if (settled?.action === 'restored' && !retried && !this.#closed) {
          // Release the old file before the second read.
          this.#handles.delete(source.handle);
          await closeQuietly(source.handle);
          source = null;
          return await this.#doOpen(id, requester, identity, true);
        }
        if (verdict.kind !== 'size_record_wrong') return false;
        expectedSize = initial.size;
      }
      const afterHash = await source.handle.stat();
      if (this.#closed || !this.#sameIdentity(source, afterHash) || !await this.#namedSourceIsSame(first.relativePath, source)) return false;
      const latest = await this.#authority.lookup(id, requester);
      if (this.#closed || !sameRecord({ ...first, sizeBytes: expectedSize }, latest)) return false;
      const immediatelyBeforeLaunch = await source.handle.stat();
      if (this.#closed || !this.#sameIdentity(source, immediatelyBeforeLaunch)
        || !await this.#namedSourceIsSame(first.relativePath, source) || this.#closed) return false;
      // LINE image messages have no file name, so older downloads are stored as attachment.bin. The shell would open
      // such a file with the wrong program. Show it in the in-app viewer, which checks the content itself.
      if (this.#viewImage && first.kind === 'image' && !IMAGE_FILE_EXTENSION.test(path.basename(first.relativePath))
        && sniffImageMimeType(prefix) !== null) {
        return !this.#closed && await this.#viewImage(id, requester);
      }
      const error = await this.#openPath(source.launchPath);
      if (!this.#closed && error !== '') {
        try { this.#onDiagnostic?.({ operation: 'attachment', stage: 'execute', category: 'unavailable', recovery: 'check_configuration', outcome: 'failed' }, { ...identity, accountId: first.accountId }); } catch { /* observer only */ }
      }
      return !this.#closed && error === '';
    } finally {
      if (source) {
        this.#handles.delete(source.handle);
        await closeQuietly(source.handle);
      }
    }
  }

  async #acquire(relative: string): Promise<HeldSource | null> {
    if (this.#closed || !safeRelative(relative)) return null;
    const rootStat = await lstat(this.#root);
    const rootReal = await realpath(this.#root);
    if (this.#closed || !rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.dev !== this.#rootDev || rootStat.ino !== this.#rootIno) return null;
    let current = rootReal;
    for (const segment of relative.split('/')) {
      if (this.#closed) return null;
      current = path.join(current, segment);
      const entry = await lstat(current), canonical = await realpath(current);
      const withinRoot = path.relative(rootReal, canonical);
      if (this.#closed || entry.isSymbolicLink() || !withinRoot || withinRoot === '..' || withinRoot.startsWith(`..${path.sep}`) || path.isAbsolute(withinRoot)) return null;
    }
    const contained = path.relative(rootReal, current);
    if (!contained || contained === '..' || contained.startsWith(`..${path.sep}`) || path.isAbsolute(contained)) return null;
    const handle = await open(current, 'r');
    this.#handles.add(handle);
    try {
      const held = await handle.stat(), named = await lstat(current);
      if (this.#closed || !held.isFile() || named.isSymbolicLink() || !named.isFile()
        || held.dev !== named.dev || held.ino !== named.ino || held.size !== named.size) {
        this.#handles.delete(handle);
        await closeQuietly(handle);
        return null;
      }
      return { handle, path: current, launchPath: path.resolve(this.#root, relative), dev: held.dev, ino: held.ino, size: held.size, mtimeMs: held.mtimeMs };
    } catch (error) {
      this.#handles.delete(handle);
      await closeQuietly(handle);
      throw error;
    }
  }

  #sameIdentity(source: HeldSource, stat: Awaited<ReturnType<FileHandle['stat']>>): boolean {
    return stat.isFile() && stat.dev === source.dev && stat.ino === source.ino && stat.size === source.size && stat.mtimeMs === source.mtimeMs;
  }

  async #namedSourceIsSame(relative: string, source: HeldSource): Promise<boolean> {
    try {
      if (this.#closed || !safeRelative(relative)) return false;
      const rootInfo = await lstat(this.#root), rootReal = await realpath(this.#root);
      if (this.#closed || !rootInfo.isDirectory() || rootInfo.isSymbolicLink() || rootInfo.dev !== this.#rootDev || rootInfo.ino !== this.#rootIno) return false;
      let current = rootReal;
      for (const segment of relative.split('/')) {
        current = path.join(current, segment);
        const info = await lstat(current), canonical = await realpath(current);
        const withinRoot = path.relative(rootReal, canonical);
        if (this.#closed || info.isSymbolicLink() || !withinRoot || withinRoot === '..' || withinRoot.startsWith(`..${path.sep}`) || path.isAbsolute(withinRoot)) return false;
      }
      const named = await lstat(current), held = await source.handle.stat();
      return !this.#closed && samePath(current, source.path) && named.isFile() && !named.isSymbolicLink()
        && named.dev === source.dev && named.ino === source.ino && named.size === source.size && this.#sameIdentity(source, held);
    } catch { return false; }
  }
}
