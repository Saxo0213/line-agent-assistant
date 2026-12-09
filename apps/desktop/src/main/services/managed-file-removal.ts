import path from 'node:path';
import { constants } from 'node:fs';
import { lstat, open, rmdir, unlink } from 'node:fs/promises';

export type ManagedFileRemoval = 'removed' | 'missing' | 'refused';

const isMissing = (error: unknown): boolean => !!error && typeof error === 'object' && (error as { code?: unknown }).code === 'ENOENT';
const isRealDirectory = (info: { isDirectory(): boolean; isSymbolicLink(): boolean }): boolean => info.isDirectory() && !info.isSymbolicLink();

/**
 * The one safe delete of a managed file. `configuredRoot` is the root as it is configured (it is not resolved to a real path).
 * The root, every folder segment and the file are checked with lstat: each folder must be a real directory (a symbolic link or a
 * junction is refused), the file must be a real file whose dev and ino do not change between lstat and open.
 * Only the file is deleted. Then the folders that are now empty go, up to (not including) the root, with rmdir only.
 * Residual risk: a segment that is swapped between the check and the unlink (same as AttachmentStorageService.removeExactOldPath).
 * `keepFolders` is the number of leading folders that stay even when empty.
 * `segments` are folder names and then the file name. They must be plain names (no empty, `.`, `..`, separator or drive marker).
 */
export async function removeManagedFile(configuredRoot: string, segments: readonly string[], keepFolders = 0): Promise<ManagedFileRemoval> {
  if (segments.length === 0 || segments.some((part) => !part || part === '.' || part === '..' || /[\\/:]/.test(part))) return 'refused';
  const root = path.resolve(configuredRoot);
  const rootInfo = await lstat(root).catch((error: unknown) => { if (isMissing(error)) return null; throw error; });
  if (!rootInfo) return 'missing';
  if (!isRealDirectory(rootInfo)) return 'refused';
  const directories: string[] = [];
  let current = root;
  for (const part of segments.slice(0, -1)) {
    current = path.join(current, part);
    const info = await lstat(current).catch((error: unknown) => { if (isMissing(error)) return null; throw error; });
    if (!info) return 'missing';
    if (!isRealDirectory(info)) return 'refused';
    directories.push(current);
  }
  const target = path.join(current, segments.at(-1)!);
  const named = await lstat(target).catch((error: unknown) => { if (isMissing(error)) return null; throw error; });
  if (!named) return 'missing';
  if (named.isSymbolicLink() || !named.isFile()) return 'refused';
  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const held = await handle.stat();
    if (!held.isFile() || held.dev !== named.dev || held.ino !== named.ino) return 'refused';
  } finally { await handle.close(); }
  await unlink(target);
  // The first `keepFolders` folders (the classification folder of a chat) are never removed, only checked.
  for (let index = directories.length - 1; index >= keepFolders; index -= 1) {
    const directory = directories[index]!;
    const info = await lstat(directory).catch(() => null);
    if (!info || !isRealDirectory(info)) break;
    try { await rmdir(directory); } catch { break; }
  }
  return 'removed';
}
