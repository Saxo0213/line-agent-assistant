// Restores a missing system attachment file from a matching copy in the chat 附件 folder, before a new download starts.
// A candidate must have the recorded size and SHA-256. The system file is written at its exact stored path through the anchored native
// safety broker of the attachment store (root handle, no reparse point, no-replace publish). That call is the only write into the
// system root. When a file already exists at the destination, nothing is written: a matching file counts as restored (another reader
// repaired it), any other file gives `not_restored` and the move-out and download flow handles it.
// The audit holds ids and the outcome only.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { SafeDiagnostic, DiagnosticIdentity } from '@line-agent/contracts';
import { validateRoot, type AttachmentFilesystemSafetyBroker } from '@line-agent/line-worker/attachment-storage';
import { ATTACHMENT_RESTORED_FROM_COPY, type IntegrityRecord, type RestoreOutcome } from '../attachment-integrity.js';

/** At most this many directory entries are looked at when the chat 附件 folder is scanned. */
export const MAX_SCAN_ENTRIES = 10_000;
/** At most this many candidates are hashed in total. */
export const MAX_HASHED_CANDIDATES = 5;
const CHUNK_BYTES = 64 * 1024;
const SHA256 = /^[0-9a-f]{64}$/i;

export interface AttachmentCopyRestoreOptions {
  /** The system attachment root. */
  attachmentRoot: string;
  /** The anchored native broker that the attachment store uses. Without it nothing is restored. */
  windowsSafetyBroker?: AttachmentFilesystemSafetyBroker;
  repository: { findCompletedCopy(attachmentId: string): Promise<{ folder: { relativeRoot: string | null }; targetRelativePath: string } | null> };
  /** Reads the existing 附件 folder of a chat. It creates nothing. */
  chatFolders: { resolveAttachmentsExisting(accountId: string, chatType: string, chatId: string): Promise<{ attachmentsPath: string } | null> };
  /** The chat of an attachment row. */
  getAttachment(attachmentId: string): Promise<{ accountId: string; chatType: string; chatId: string } | null>;
  onDiagnostic?: (diagnostic: SafeDiagnostic, identity?: DiagnosticIdentity) => void;
}

function safeRelative(value: string): boolean {
  return !!value && !path.isAbsolute(value) && !value.includes('\\') && !value.includes(':')
    && value.split('/').every((part) => !!part && part !== '.' && part !== '..');
}

function strictlyInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return !!relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function closeQuietly(handle: FileHandle): Promise<void> { await handle.close().catch(() => undefined); }

/** Hashes a held file. Null when the file is shorter than its size. */
async function hashHeld(handle: FileHandle, size: number): Promise<string | null> {
  const hash = createHash('sha256'), chunk = Buffer.alloc(CHUNK_BYTES);
  let position = 0;
  while (position < size) {
    const read = await handle.read(chunk, 0, Math.min(chunk.length, size - position), position);
    if (read.bytesRead <= 0) return null;
    hash.update(chunk.subarray(0, read.bytesRead));
    position += read.bytesRead;
  }
  return hash.digest('hex');
}

type Held = { handle: FileHandle; size: number; dev: number; ino: number; mtimeMs: number };

/** Opens a regular file (no link) inside `root` and returns the held handle, or null. */
async function openInside(root: string, file: string): Promise<Held | null> {
  const named = await lstat(file);
  if (named.isSymbolicLink() || !named.isFile()) return null;
  if (!strictlyInside(root, await realpath(file))) return null;
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const held = await handle.stat(), again = await lstat(file);
    if (!held.isFile() || again.isSymbolicLink() || held.dev !== again.dev || held.ino !== again.ino || held.size !== again.size) { await closeQuietly(handle); return null; }
    return { handle, size: held.size, dev: held.dev, ino: held.ino, mtimeMs: held.mtimeMs };
  } catch (error) { await closeQuietly(handle); throw error; }
}

/** True when the file at `file` inside `root` has the recorded size and SHA-256. Read only. */
async function fileMatches(root: string, file: string, record: IntegrityRecord): Promise<boolean> {
  let held: Held | null;
  try { held = await openInside(root, file); } catch { return false; }
  if (!held) return false;
  try {
    if (held.size !== record.sizeBytes) return false;
    return (await hashHeld(held.handle, held.size))?.toLowerCase() === record.sha256.toLowerCase();
  } catch { return false; } finally { await closeQuietly(held.handle); }
}

/** Walks existing directories of a stored relative path. Null when a part is missing, a link, or outside the root. Read only. */
async function existingDirectory(rootReal: string, segments: string[]): Promise<string | null> {
  let current = rootReal;
  for (const segment of segments) {
    current = path.join(current, segment);
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
    if (!info) return null;
    if (info.isSymbolicLink() || !info.isDirectory() || !strictlyInside(rootReal, await realpath(current))) return null;
  }
  return current;
}

function diagnostic(outcome: 'recovered' | 'failed'): SafeDiagnostic {
  return { operation: 'attachment', stage: 'read', category: outcome === 'recovered' ? 'invalid_response' : 'persistence_failed',
    recovery: outcome === 'recovered' ? 'none' : 'retry', outcome, detail: ATTACHMENT_RESTORED_FROM_COPY };
}

/** Streams the held candidate once. It checks size, identity and SHA-256 before the last chunk ends, so a bad stream is never published. */
async function* verifiedStream(candidate: string, held: Held, record: IntegrityRecord): AsyncGenerator<Uint8Array> {
  const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let position = 0;
  while (position < held.size) {
    const read = await held.handle.read(buffer, 0, Math.min(buffer.length, held.size - position), position);
    if (read.bytesRead <= 0) throw new Error('SOURCE_TRUNCATED');
    const chunk = Buffer.from(buffer.subarray(0, read.bytesRead));
    hash.update(chunk); position += read.bytesRead;
    yield chunk;
  }
  const final = await held.handle.stat(), named = await lstat(candidate);
  if (!final.isFile() || final.dev !== held.dev || final.ino !== held.ino || final.size !== held.size || final.mtimeMs !== held.mtimeMs
    || named.isSymbolicLink() || !named.isFile() || named.dev !== held.dev || named.ino !== held.ino) throw new Error('SOURCE_IDENTITY_CHANGED');
  if (hash.digest('hex').toLowerCase() !== record.sha256.toLowerCase()) throw new Error('SOURCE_HASH_MISMATCH');
}

export interface AttachmentCopyRestore {
  /** Never throws. `restored` means the system file is good again. */
  restoreFromCopy(record: IntegrityRecord): Promise<RestoreOutcome>;
}

export function createAttachmentCopyRestore(options: AttachmentCopyRestoreOptions): AttachmentCopyRestore {
  const audit = (record: IntegrityRecord, outcome: RestoreOutcome): void => {
    try {
      options.onDiagnostic?.(diagnostic(outcome === 'restored' ? 'recovered' : 'failed'),
        { requestId: record.attachmentId, ...(record.accountId ? { accountId: record.accountId } : {}) });
    } catch { /* The audit must not change the repair. */ }
  };

  /**
   * The candidate files for a record, in this order: the recorded copy, files of the 附件 folder with the same name and size,
   * then files with another name and the same size. The scan looks at 10 000 entries at most and skips links.
   */
  async function* candidates(record: IntegrityRecord, attachmentsReal: string): AsyncGenerator<string> {
    const yielded = new Set<string>();
    const copy = await options.repository.findCompletedCopy(record.attachmentId);
    if (copy) {
      const relativeRoot = copy.folder.relativeRoot ?? '';
      const joined = relativeRoot ? `${relativeRoot}/${copy.targetRelativePath}` : copy.targetRelativePath;
      if (safeRelative(joined)) { const first = path.join(attachmentsReal, ...joined.split('/')); yielded.add(first); yield first; }
    }
    const name = record.relativePath.split('/').at(-1) ?? '';
    const sameName: string[] = [], otherName: string[] = [];
    let seen = 0;
    const pending: string[] = [attachmentsReal];
    scan: while (pending.length > 0) {
      const directory = pending.shift()!;
      // The directory is read entry by entry, so a very large directory is never held in memory. The Dir handle is closed on every path.
      let dir;
      try { dir = await opendir(directory); } catch { continue; }
      let limitReached = false;
      try {
        for await (const entry of dir) {
          if (++seen > MAX_SCAN_ENTRIES) { limitReached = true; break; }
          if (entry.isSymbolicLink()) continue;
          const full = path.join(directory, entry.name);
          if (entry.isDirectory()) { pending.push(full); continue; }
          if (!entry.isFile() || yielded.has(full)) continue;
          const info = await lstat(full).catch(() => null);
          if (!info || !info.isFile() || info.isSymbolicLink() || info.size !== record.sizeBytes) continue;
          (entry.name === name ? sameName : otherName).push(full);
        }
      } catch { /* A directory that cannot be read further is skipped. */ }
      finally { await dir.close().catch(() => undefined); }
      if (limitReached) break scan;
    }
    for (const file of [...sameName, ...otherName]) yield file;
  }

  async function restore(record: IntegrityRecord): Promise<RestoreOutcome> {
    if (!SHA256.test(record.sha256) || !Number.isSafeInteger(record.sizeBytes) || record.sizeBytes < 0 || !safeRelative(record.relativePath)) return 'not_restored';
    // The same root check as storeAttachment (primary layout). An invalid root throws and gives `not_restored`.
    const validatedRoot = validateRoot(options.attachmentRoot);
    const broker = options.windowsSafetyBroker;
    if (!broker || broker.guarantees.rootHandleAnchored !== true || broker.guarantees.rejectsReparsePoints !== true
      || broker.guarantees.publishNoReplace !== true) return 'not_restored';
    const row = await options.getAttachment(record.attachmentId);
    if (!row || (record.accountId && row.accountId !== record.accountId)) return 'not_restored';
    const resolved = await options.chatFolders.resolveAttachmentsExisting(row.accountId, row.chatType, row.chatId);
    if (!resolved) return 'not_restored';
    const attachmentsReal = await realpath(resolved.attachmentsPath);

    const rootInfo = await lstat(validatedRoot);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return 'not_restored';
    const rootReal = await realpath(validatedRoot);
    // The two roots must not contain each other. A copy inside the system root would be a copy of itself.
    if (strictlyInside(rootReal, attachmentsReal) || strictlyInside(attachmentsReal, rootReal)) return 'not_restored';

    const segments = record.relativePath.split('/');
    const directorySegments = segments.slice(0, -1), fileName = segments.at(-1)!;
    const directory = await existingDirectory(rootReal, directorySegments);
    const destination = directory ? path.join(directory, fileName) : null;

    // Another reader may have repaired the file already.
    if (destination) {
      const info = await lstat(destination).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
      if (info) return !info.isSymbolicLink() && info.isFile() && await fileMatches(rootReal, destination, record) ? 'restored' : 'not_restored';
    }

    let hashed = 0;
    for await (const candidate of candidates(record, attachmentsReal)) {
      if (hashed >= MAX_HASHED_CANDIDATES) break;
      let held: Held | null;
      try { held = await openInside(attachmentsReal, candidate); } catch { continue; }
      if (!held) continue;
      hashed++;
      try {
        if (held.size !== record.sizeBytes) continue;
        if ((await hashHeld(held.handle, held.size))?.toLowerCase() !== record.sha256.toLowerCase()) continue;
        // The anchored broker holds the root handle, rejects links in every part and publishes without replace.
        const stored = await broker.storeAnchored({ root: validatedRoot, directorySegments, targetFileName: fileName,
          source: verifiedStream(candidate, held, record), maxBytes: Math.max(record.sizeBytes, 1), timeoutMs: 120_000,
          requiredGuarantees: broker.guarantees });
        if (stored.sha256.toLowerCase() === record.sha256.toLowerCase() && stored.size === record.sizeBytes) return 'restored';
        return 'not_restored';
      } catch { /* try the next candidate */ }
      finally { await closeQuietly(held.handle); }
    }
    return 'not_restored';
  }

  return {
    async restoreFromCopy(record): Promise<RestoreOutcome> {
      let outcome: RestoreOutcome = 'not_restored';
      try { outcome = await restore(record); } catch { outcome = 'not_restored'; }
      audit(record, outcome);
      return outcome;
    },
  };
}
