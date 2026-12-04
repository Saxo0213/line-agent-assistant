// Collects the file of an External Monitor attachment from the local official LINE desktop data.
// Spec: docs/architecture/official-line-local-media-cache.md. No network is used.
// The collector only reads. It never writes, moves or deletes a file under the official LINE folder.
// Never log or audit a key, a chat id, a file name, a path or file bytes.

import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open, readFile, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Attachment } from '@line-agent/database';
import { decodeEncKm, decryptBlob, deriveFileKeys } from '@line-agent/line-chrome';
import { nativeContentInfoFromRow, nativeRowFromEnvelope } from '../official-download-bridge/native-message.js';
import { sanitizeAttachmentFilename } from '@line-agent/line-worker/attachment-storage';
import { isSupportedImageHead } from '../official-download-bridge/bridge-verification.js';
import type { BridgeAttachmentStore, BridgeStoredAttachment } from '../official-download-bridge/bridge-attachment-store.js';

export type LocalCacheResultCode = 'LOCAL_CACHE_READY' | 'LOCAL_CACHE_NOT_CACHED' | 'LOCAL_CACHE_HMAC_FAILED'
  | 'LOCAL_CACHE_KEY_MISSING' | 'LOCAL_CACHE_FORMAT_INVALID' | 'LOCAL_CACHE_THUMB_READY';

/** The `source_status` value of each result code. */
export const LOCAL_CACHE_SOURCE_STATUS = {
  LOCAL_CACHE_READY: 'ready',
  LOCAL_CACHE_THUMB_READY: 'thumb_ready',
  LOCAL_CACHE_NOT_CACHED: 'not_cached',
  LOCAL_CACHE_HMAC_FAILED: 'hmac_failed',
  LOCAL_CACHE_KEY_MISSING: 'key_missing',
  LOCAL_CACHE_FORMAT_INVALID: 'format_invalid',
} as const satisfies Record<LocalCacheResultCode, string>;

export interface LocalCacheOutcome {
  readonly code: LocalCacheResultCode;
  /** Set when the code is LOCAL_CACHE_READY or LOCAL_CACHE_THUMB_READY. */
  readonly sourceKind: 'saved' | 'original' | 'original_preview' | 'thumbnail' | null;
  /** The managed attachment file (saved file or true original). Set only when the code is LOCAL_CACHE_READY. The caller marks it or removes it. */
  readonly stored: BridgeStoredAttachment | null;
  /** The managed preview file (reduced original or thumbnail). Set only when the code is LOCAL_CACHE_THUMB_READY. The caller marks it or removes it. */
  readonly preview: BridgeStoredAttachment | null;
  /** Path of the official cache file, relative to the cache root, with `/` separators. Set only for a true original. */
  readonly cachePath: string | null;
}

/** The managed store returned a copy whose size or hash is wrong. The caller removes `stored`. */
export class LocalCacheStoreError extends Error {
  constructor(readonly stored: BridgeStoredAttachment) {
    super('Stored copy has a wrong size or hash');
    this.name = 'LocalCacheStoreError';
  }
}

export interface OfficialCacheCollectorOptions {
  /** The official cache root: `%LOCALAPPDATA%\LINE\Cache`. */
  readonly cacheRoot: string;
  /** The managed store that a normal download uses. */
  readonly store: BridgeAttachmentStore;
  /** Gives the 16-byte thumbnail key of the account, or null when no valid key exists. */
  readonly thumbKeyProvider?: (accountId: string) => Promise<Buffer | null>;
}

/** The root of the official LINE cache on this PC, or null when `LOCALAPPDATA` is not set. */
export function defaultOfficialCacheRoot(): string | null {
  const base = process.env.LOCALAPPDATA;
  return base && isAbsolute(base) ? join(base, 'LINE', 'Cache') : null;
}

const TAG_BYTES = 32;
const MAX_PLAIN_BYTES = 100 * 1024 * 1024;
const MAX_ORIGINAL_FILE_BYTES = MAX_PLAIN_BYTES + TAG_BYTES;
const HEAD_BYTES = 16;
const MAX_WALK_DEPTH = 3;
const MAX_PATH_CHARS = 1024;
const MAX_THUMB_FILE_BYTES = 10 * 1024 * 1024;
const THUMB_KEY_BYTES = 16;

/** A decrypted candidate of the original step. Nothing is stored yet. */
type OriginalCandidate =
  | { readonly kind: 'original'; readonly plain: Buffer; readonly cachePath: string }
  | { readonly kind: 'preview'; readonly plain: Buffer };

/** The file extension of an image from its first bytes, or null. */
function imageExtension(head: Buffer): string | null {
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpg';
  if (head.length >= 4 && head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'png';
  if (head.length >= 3 && head.toString('latin1', 0, 3) === 'GIF') return 'gif';
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

const MAX_STORE_FILENAME_BYTES = 180;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/**
 * The name of a preview file: `<base>.preview.<ext>` for a reduced original, `<base>.thumb.<ext>` for a thumbnail.
 * The extension follows the bytes for an image, else the attachment name. The name is store-safe: the store keeps it unchanged,
 * so it never falls back to the name of the true original. The two kinds never share a name.
 */
function previewFileName(attachment: Attachment, plain: Buffer, kind: 'original_preview' | 'thumbnail'): string {
  const infix = kind === 'original_preview' ? '.preview.' : '.thumb.';
  const raw = attachment.name ?? '';
  const dot = raw.lastIndexOf('.');
  const rawExt = dot > 0 ? raw.slice(dot + 1) : '';
  const ext = imageExtension(plain.subarray(0, HEAD_BYTES)) ?? (/^[A-Za-z0-9]{1,10}$/.test(rawExt) ? rawExt : 'blob');
  const cleanBase = (dot > 0 ? raw.slice(0, dot) : raw)
    .replace(LONE_SURROGATE, '_').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
  const original = effectiveOriginalName(attachment.name);
  const sameAsOriginal = (name: string): boolean => original !== null && sameFileName(name, original);
  // Cut the base by whole characters until the full name fits the store limit in UTF-8 bytes. `lead` counts in the limit.
  const compose = (lead: string, source: string): string => {
    let base = source;
    const fixedBytes = Buffer.byteLength(`${lead}${infix}${ext}`, 'utf8');
    while (base.length > 0 && Buffer.byteLength(base, 'utf8') + fixedBytes > MAX_STORE_FILENAME_BYTES) {
      base = [...base].slice(0, -1).join('');
    }
    return `${lead}${base}${infix}${ext}`;
  };
  const storeSafe = (name: string): boolean => {
    try { return sanitizeAttachmentFilename(name) === name; } catch { return false; }
  };
  let candidate = compose('', cleanBase || 'attachment');
  // The preview and the true original share one folder. A preview name never equals the name of the true original.
  if (sameAsOriginal(candidate)) candidate = compose('_', cleanBase || 'attachment');
  if (storeSafe(candidate) && !sameAsOriginal(candidate)) return candidate;
  const fallback = `attachment${infix}${ext}`;
  return sameAsOriginal(fallback) ? `_${fallback}` : fallback;
}

/** The name that the store gives to the true original, or null when the attachment has no usable name. */
export function effectiveOriginalName(name: string | null | undefined): string | null {
  if (typeof name !== 'string' || name.length === 0) return null;
  try { return sanitizeAttachmentFilename(name); } catch { return null; }
}

/** File name equality. Windows folds the case. */
export function sameFileName(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export interface FolderEntry {
  readonly absolute: string;
  readonly size: number;
  /** First bytes of the file. `undefined`: not read yet. `null`: the read failed. */
  head: Buffer | null | undefined;
}

interface ContentInfo {
  readonly keyMaterial: Buffer | null;
  readonly thumbPath: string | null;
  readonly downloadedPath: string | null;
  readonly originalPath: string | null;
}

const foldPath = (value: string): string => process.platform === 'win32' ? value.toLowerCase() : value;

function textField(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_PATH_CHARS && !value.includes('\0') ? value : null;
}

function readContentInfo(attachment: Attachment): ContentInfo {
  const info = nativeContentInfoFromRow(nativeRowFromEnvelope(attachment.nativeEnvelope));
  let keyMaterial: Buffer | null = null;
  if (info && typeof info.keyMaterial === 'string' && info.keyMaterial.length > 0) {
    try {
      const decoded = decodeEncKm(info.keyMaterial);
      if (decoded.length === 32) keyMaterial = decoded;
    } catch { keyMaterial = null; }
  }
  return { keyMaterial, thumbPath: textField(info?.thumbPath), downloadedPath: textField(info?.downloadedPath), originalPath: textField(info?.originalPath) };
}

/** True when the path is a real file: not a link and without a link or junction in any part of the path. */
export async function isPlainFile(absolute: string): Promise<number | null> {
  try {
    const info = await lstat(absolute);
    if (info.isSymbolicLink() || !info.isFile()) return null;
    if (foldPath(await realpath(absolute)) !== foldPath(absolute)) return null;
    return info.size;
  } catch { return null; }
}

/** The folder index of one sweep. Only the calls of that sweep use it. The sweep drops it at its end. */
export class SweepIndex {
  readonly folders = new Map<string, FolderEntry[] | null>();
  accountFolders: string[] | null = null;
}

export interface CollectOptions {
  /** The index of the running sweep. A call without it reads the chat folder again. */
  readonly sweepIndex?: SweepIndex;
  /**
   * The preview that the source row already holds. When no true original is found, the call gives a reuse outcome
   * (`LOCAL_CACHE_THUMB_READY`, `preview: null`) and stores no new preview file.
   */
  readonly existingPreview?: { readonly kind: 'original_preview' | 'thumbnail' } | null;
}

/** True when `candidate` (a real path) is below `root` (a real path). */
export function isInsideRoot(candidate: string, root: string): boolean {
  return foldPath(candidate).startsWith(foldPath(root.endsWith(sep) ? root : root + sep));
}

/** The first bytes of a photo, video or audio file: JPEG, PNG, GIF, WEBP, ISO BMFF, Ogg or AMR. */
function hasKnownMediaHead(head: Buffer): boolean {
  const text = (start: number, value: string): boolean => head.length >= start + value.length && head.toString('latin1', start, start + value.length) === value;
  if (text(0, 'OggS') || text(0, '#!AMR')) return true;
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return true;
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return true;
  if (text(0, 'GIF8')) return true;
  if (text(0, 'RIFF') && text(8, 'WEBP')) return true;
  return text(4, 'ftyp');
}

export async function readHead(absolute: string, length: number): Promise<Buffer | null> {
  let handle;
  let buffer: Buffer | null = null;
  try {
    handle = await open(absolute, 'r');
    buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    if (bytesRead === length) return buffer;
    buffer.fill(0);
    return null;
  } catch {
    buffer?.fill(0);
    return null;
  } finally { await handle?.close().catch(() => undefined); }
}

export class OfficialCacheCollector {
  private readonly cacheRoot: string;
  private readonly store: BridgeAttachmentStore;
  private readonly thumbKeyProvider: ((accountId: string) => Promise<Buffer | null>) | undefined;
  constructor(options: OfficialCacheCollectorOptions) {
    this.cacheRoot = resolve(options.cacheRoot);
    this.store = options.store;
    this.thumbKeyProvider = options.thumbKeyProvider;
  }

  /** A new folder index for one sweep. Each chat folder is read one time through it. */
  createSweepIndex(): SweepIndex {
    return new SweepIndex();
  }

  /** The real path of the cache root. Null when the root is missing, a link or a junction, or a part of its path is one. */
  private async resolveRoot(): Promise<string | null> {
    try {
      const info = await lstat(this.cacheRoot);
      if (info.isSymbolicLink() || !info.isDirectory()) return null;
      const real = await realpath(this.cacheRoot);
      return foldPath(real) === foldPath(this.cacheRoot) ? real : null;
    } catch { return null; }
  }

  /**
   * Tries the saved file first, then the original `.eimg` file, then the thumbnail. The first success stops the steps.
   * A true original (or a saved file) comes back as `stored`. A reduced original or a thumbnail comes back as `preview`.
   * `knownCachePath` is the `original_cache_path` of the source row.
   * A call without `options.sweepIndex` reads the chat folder again.
   * It throws only when the managed store fails (`LocalCacheStoreError` when the stored copy is wrong).
   */
  async collect(attachment: Attachment, knownCachePath: string | null, options: CollectOptions = {}): Promise<LocalCacheOutcome> {
    const info = readContentInfo(attachment);
    for (const savedPath of [info.downloadedPath, info.originalPath]) {
      if (savedPath === null) continue;
      const stored = await this.copySavedFile(attachment, savedPath);
      if (stored) return { code: 'LOCAL_CACHE_READY', sourceKind: 'saved', stored, preview: null, cachePath: null };
    }
    const canHavePreview = attachment.kind === 'image' || attachment.kind === 'video';
    const existingPreview = options.existingPreview ?? null;
    // With an existing preview, an early exit gives the reuse outcome, not a failure.
    const earlyExit = (): LocalCacheOutcome => existingPreview !== null
      ? { code: 'LOCAL_CACHE_THUMB_READY', sourceKind: existingPreview.kind, stored: null, preview: null, cachePath: null }
      : this.failure('LOCAL_CACHE_NOT_CACHED');
    if (info.keyMaterial === null && !(canHavePreview && info.thumbPath !== null)) return earlyExit();
    // The next steps read the cache root only when the root is a real folder (no link, no junction).
    const rootReal = await this.resolveRoot();
    if (rootReal === null) return earlyExit();

    let folderFound = false;
    let formatInvalid = false;
    const held: { reduced: Buffer | null } = { reduced: null };
    try {
    if (info.keyMaterial !== null) {
      const key = info.keyMaterial;
      const { encKey, nonce } = deriveFileKeys(key);
      const keystream = this.firstKeystreamBlock(encKey, nonce);
      const thumb = info.thumbPath !== null && isAbsolute(info.thumbPath) ? foldPath(resolve(info.thumbPath)) : null;

      const tried = new Set<string>();
      // A true original ends the scan. The first reduced original is kept for the end of the scan.
      const attempt = async (entry: FolderEntry): Promise<OriginalCandidate | null> => {
        tried.add(foldPath(entry.absolute));
        if (thumb !== null && foldPath(entry.absolute) === thumb) return null;
        const result = await this.tryOriginal(attachment, key, keystream, entry, existingPreview !== null);
        if (result === 'format_invalid') formatInvalid = true;
        if (typeof result === 'string') return null;
        if (result.kind === 'preview') {
          if (held.reduced === null) held.reduced = result.plain;
          else result.plain.fill(0); // Only the first reduced original is kept.
          return null;
        }
        return result;
      };

      let original: OriginalCandidate | null = null;
      if (knownCachePath !== null) {
        const entry = await this.entryFromRelativePath(knownCachePath);
        if (entry) original = await attempt(entry);
      }
      if (original === null) {
        const entries = await this.chatFolderEntries(attachment.chatId, rootReal, options.sweepIndex);
        folderFound = entries !== null;
        for (const entry of entries ?? []) {
          if (tried.has(foldPath(entry.absolute))) continue;
          original = await attempt(entry);
          if (original !== null) break;
        }
      } else {
        folderFound = true;
      }
      if (original?.kind === 'original') {
        // A true original wins. The kept reduced original is cleared.
        held.reduced?.fill(0);
        held.reduced = null;
        const stored = await this.storeBuffer(attachment, attachment.name ?? 'attachment.blob', original.plain);
        return { code: 'LOCAL_CACHE_READY', sourceKind: 'original', stored, preview: null, cachePath: original.cachePath };
      }
      if (held.reduced !== null && existingPreview === null) {
        const reduced = held.reduced;
        held.reduced = null;
        const preview = await this.storePreview(attachment, previewFileName(attachment, reduced, 'original_preview'), reduced);
        if (preview !== null) return { code: 'LOCAL_CACHE_THUMB_READY', sourceKind: 'original_preview', stored: null, preview, cachePath: null };
      }
    }
    // No true original. The source row has a preview already: reuse it. No new preview file, no thumbnail step.
    if (existingPreview !== null) {
      return { code: 'LOCAL_CACHE_THUMB_READY', sourceKind: existingPreview.kind, stored: null, preview: null, cachePath: null };
    }

    if (canHavePreview && info.thumbPath !== null) {
      const thumbResult = await this.tryThumbnail(attachment, info.thumbPath, rootReal);
      if (thumbResult !== null && typeof thumbResult !== 'string') {
        const preview = await this.storePreview(attachment, previewFileName(attachment, thumbResult, 'thumbnail'), thumbResult);
        if (preview !== null) return { code: 'LOCAL_CACHE_THUMB_READY', sourceKind: 'thumbnail', stored: null, preview, cachePath: null };
      }
      if (thumbResult === 'key_missing') return this.failure('LOCAL_CACHE_KEY_MISSING');
      if (thumbResult === 'format_invalid') formatInvalid = true;
    }
    if (formatInvalid) return this.failure('LOCAL_CACHE_FORMAT_INVALID');
    if (info.keyMaterial !== null && folderFound && attachment.kind !== 'file') return this.failure('LOCAL_CACHE_HMAC_FAILED');
    return this.failure('LOCAL_CACHE_NOT_CACHED');
    } finally {
      // A kept reduced original that was not stored is cleared on every exit.
      held.reduced?.fill(0);
      held.reduced = null;
    }
  }

  private failure(code: LocalCacheResultCode): LocalCacheOutcome {
    return { code, sourceKind: null, stored: null, preview: null, cachePath: null };
  }

  /**
   * Stores a preview. The stored name must be the requested name. A different name means that the store fell back to the
   * attachment name, so the file can belong to the true original: it is kept untouched and the result is `null` (no preview).
   */
  private async storePreview(attachment: Attachment, name: string, plain: Buffer): Promise<BridgeStoredAttachment | null> {
    const length = plain.length;
    try {
      const sha256 = createHash('sha256').update(plain).digest('hex');
      const stored = await this.store({ attachment, name, source: (async function* () { yield plain; })(),
        maxBytes: length, signal: new AbortController().signal });
      if (stored.name !== name) return null;
      if (stored.sizeBytes !== length || stored.sha256 !== sha256) throw new LocalCacheStoreError(stored);
      return stored;
    } finally {
      plain.fill(0);
    }
  }

  /** Writes decrypted bytes to the managed store and checks the size and the hash of the stored copy. */
  private async storeBuffer(attachment: Attachment, name: string, plain: Buffer): Promise<BridgeStoredAttachment> {
    const length = plain.length;
    try {
      const sha256 = createHash('sha256').update(plain).digest('hex');
      const stored = await this.store({ attachment, name, source: (async function* () { yield plain; })(),
        maxBytes: length, signal: new AbortController().signal });
      if (stored.sizeBytes !== length || stored.sha256 !== sha256) throw new LocalCacheStoreError(stored);
      return stored;
    } finally {
      // The store has read the bytes. The buffer is cleared.
      plain.fill(0);
    }
  }

  /**
   * The thumbnail step. It gives the plain image bytes, `null` when no usable thumbnail file exists,
   * `'key_missing'` when the file is usable but the account has no thumbnail key, or `'format_invalid'`.
   */
  private async tryThumbnail(attachment: Attachment, thumbPath: string, rootReal: string): Promise<Buffer | 'key_missing' | 'format_invalid' | null> {
    if (!isAbsolute(thumbPath)) return null;
    const absolute = resolve(thumbPath);
    if (!absolute.toLowerCase().endsWith('.eimg')) return null;
    const size = await isPlainFile(absolute);
    if (size === null || size <= 0 || size > MAX_THUMB_FILE_BYTES || size % 16 !== 0) return null;
    try {
      if (!isInsideRoot(await realpath(absolute), rootReal)) return null;
    } catch { return null; }
    let key: Buffer | null = null;
    try { key = (await this.thumbKeyProvider?.(attachment.accountId)) ?? null; } catch { key = null; }
    if (key === null) return 'key_missing';
    // This method owns the key buffer from here. It clears the buffer on every exit.
    try {
      if (key.length !== THUMB_KEY_BYTES) return 'key_missing';
      let plain: Buffer;
      // The two decipher parts are temporary plaintext. They are cleared after the concat, also when `final()` throws.
      let updated: Buffer | null = null;
      let finalPart: Buffer | null = null;
      try {
        const blob = await readFile(absolute);
        if (blob.length !== size) return null;
        const decipher = createDecipheriv('aes-128-ecb', key, null);
        updated = decipher.update(blob);
        finalPart = decipher.final();
        plain = Buffer.concat([updated, finalPart]);
      } catch { return 'format_invalid'; } finally {
        updated?.fill(0);
        finalPart?.fill(0);
      }
      if (isSupportedImageHead(plain.subarray(0, HEAD_BYTES))) return plain;
      plain.fill(0);
      return 'format_invalid';
    } finally {
      key.fill(0);
    }
  }

  /** AES-256-ECB of the first counter block (nonce + 4 zero bytes). The result is the first keystream block of AES-CTR. */
  private firstKeystreamBlock(encKey: Buffer, nonce: Buffer): Buffer {
    const cipher = createCipheriv('aes-256-ecb', encKey, null);
    cipher.setAutoPadding(false);
    return Buffer.concat([cipher.update(Buffer.concat([nonce, Buffer.alloc(4)])), cipher.final()]);
  }

  /** Step 1: a file that the official client saved. It must be a real file with the size of the attachment. */
  private async copySavedFile(attachment: Attachment, savedPath: string): Promise<BridgeStoredAttachment | null> {
    if (!isAbsolute(savedPath)) return null;
    const absolute = resolve(savedPath);
    const size = await isPlainFile(absolute);
    if (size === null || size <= 0 || size > MAX_PLAIN_BYTES) return null;
    // With a declared size, the saved file must have exactly that size.
    if (attachment.sizeBytes !== null && attachment.sizeBytes !== size) return null;
    if (attachment.kind === 'image') {
      const head = await readHead(absolute, Math.min(size, HEAD_BYTES));
      if (!head || !isSupportedImageHead(head)) return null;
    }
    const stored = await this.store({ attachment, name: attachment.name ?? 'attachment.blob', source: createReadStream(absolute, { flags: 'r' }),
      maxBytes: size, signal: new AbortController().signal });
    if (stored.sizeBytes !== size || !/^[0-9a-f]{64}$/i.test(stored.sha256)) throw new LocalCacheStoreError(stored);
    return stored;
  }

  /** The source row path is relative to the cache root. It must stay inside it. */
  private async entryFromRelativePath(relativePath: string): Promise<FolderEntry | null> {
    if (relativePath.length > MAX_PATH_CHARS || isAbsolute(relativePath) || relativePath.includes('\0')) return null;
    const parts = relativePath.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..' || part.includes('\\') || part.includes(':'))) return null;
    const absolute = join(this.cacheRoot, ...parts);
    const size = await isPlainFile(absolute);
    return size === null ? null : { absolute, size, head: undefined };
  }

  /** The `.eimg` files of the chat folder in each account folder. Null when no account has a folder for this chat. */
  private async chatFolderEntries(chatId: string, rootReal: string, index: SweepIndex | undefined): Promise<FolderEntry[] | null> {
    const folderName = createHash('sha1').update(chatId, 'utf8').digest('hex');
    if (index?.folders.has(folderName)) return index.folders.get(folderName) ?? null;
    const accounts = await this.accountFolders(index);
    const entries: FolderEntry[] = [];
    let found = false;
    for (const account of accounts) {
      const chatFolder = join(account, folderName);
      try {
        const info = await lstat(chatFolder);
        if (info.isSymbolicLink() || !info.isDirectory()) continue;
        // One check for each chat folder: its real path must be inside the real cache root.
        if (!isInsideRoot(await realpath(chatFolder), rootReal)) continue;
      } catch { continue; }
      found = true;
      await this.walk(chatFolder, 1, entries);
    }
    // A missing folder is stored as null, so a sweep does not look for it again.
    index?.folders.set(folderName, found ? entries : null);
    return found ? entries : null;
  }

  private async accountFolders(index: SweepIndex | undefined): Promise<string[]> {
    if (index?.accountFolders) return index.accountFolders;
    const folders: string[] = [];
    try {
      for (const entry of await readdir(this.cacheRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.isSymbolicLink()) folders.push(join(this.cacheRoot, entry.name));
      }
    } catch { /* No official cache folder: no account folder. */ }
    if (index) index.accountFolders = folders;
    return folders;
  }

  /** Lists `.eimg` files below a folder. It does not follow a link or a junction. */
  private async walk(folder: string, depth: number, into: FolderEntry[]): Promise<void> {
    let items;
    try { items = await readdir(folder, { withFileTypes: true }); } catch { return; }
    for (const item of items) {
      if (item.isSymbolicLink()) continue;
      const absolute = join(folder, item.name);
      if (item.isDirectory()) {
        if (depth < MAX_WALK_DEPTH) await this.walk(absolute, depth + 1, into);
      } else if (item.isFile() && item.name.toLowerCase().endsWith('.eimg')) {
        try {
          const info = await lstat(absolute);
          if (info.isFile() && !info.isSymbolicLink()) into.push({ absolute, size: info.size, head: undefined });
        } catch { /* The file went away. */ }
      }
    }
  }

  /**
   * Step 2 for one file: size bounds, keystream prefilter, HMAC (through `decryptBlob`), format check.
   * It stores nothing. A file with the declared size is a true original. A smaller photo, video or audio file is a reduced original.
   */
  private async tryOriginal(attachment: Attachment, key: Buffer, keystream: Buffer, entry: FolderEntry, onlyTrueOriginal: boolean): Promise<OriginalCandidate | 'rejected' | 'format_invalid'> {
    if (entry.size <= TAG_BYTES || entry.size > MAX_ORIGINAL_FILE_BYTES) return 'rejected';
    const declared = attachment.sizeBytes;
    // The declared size is the plain size plus the tag, or the plain size alone. A missing declared size matches all files.
    const sizeMatches = declared === null || entry.size === declared + TAG_BYTES || entry.size === declared;
    // A preview already exists. Only a true original is worth a read.
    if (onlyTrueOriginal && !sizeMatches) return 'rejected';
    // A file has no reduced original: a size mismatch ends the check.
    if (!sizeMatches && attachment.kind === 'file') return 'rejected';
    // A reduced original is strictly smaller than the declared size. A larger file is not a candidate.
    if (!sizeMatches && (declared === null || entry.size >= declared)) return 'rejected';
    // The magic check is the prefilter of a photo, and of audio or video that has no declared size.
    // It also limits the reads of audio or video files with another size (possible reduced originals).
    // A file, and audio or video with the declared size, go on without it. The HMAC decides.
    const needsMagic = attachment.kind === 'image' || ((attachment.kind === 'audio' || attachment.kind === 'video') && (declared === null || !sizeMatches));
    // The chat folder was checked against the real cache root. The walk follows no link, so its files stay inside the root.
    // The `knownCachePath` entry has its own real path check (`entryFromRelativePath`).
    if (needsMagic) {
      const plainSize = entry.size - TAG_BYTES;
      if (entry.head === undefined) entry.head = await readHead(entry.absolute, Math.min(HEAD_BYTES, plainSize));
      if (entry.head === null) return 'rejected';
      const plainHead = Buffer.alloc(entry.head.length);
      for (let index = 0; index < plainHead.length; index += 1) plainHead[index] = entry.head[index]! ^ keystream[index]!;
      if (!hasKnownMediaHead(plainHead)) return 'rejected';
    }
    let plain: Buffer;
    try {
      const blob = await readFile(entry.absolute);
      if (blob.length !== entry.size) return 'rejected';
      plain = decryptBlob(key, blob);
    } catch { return 'rejected'; }
    if (attachment.kind === 'image' && !isSupportedImageHead(plain.subarray(0, HEAD_BYTES))) {
      plain.fill(0);
      return 'format_invalid';
    }
    if (!sizeMatches) return { kind: 'preview', plain };
    return { kind: 'original', plain, cachePath: relative(this.cacheRoot, entry.absolute).split(sep).join('/') };
  }
}
