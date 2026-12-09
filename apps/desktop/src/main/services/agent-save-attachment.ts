import { createHash } from 'node:crypto';
import { createReadStream, constants as fsConstants } from 'node:fs';
import { copyFile, lstat, realpath, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { SaveAttachmentResult } from '@line-agent/contracts';
import { isProtectedChatFolderPath } from './agent-member-permission.js';
import { isInsideFolder, type WritableFolder } from './agent-delete-files.js';

/** Windows device names. A file with such a name is never written. */
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

const isMissing = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

async function hashFile(file: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256');
  let size = 0;
  const stream = createReadStream(file);
  try {
    for await (const chunk of stream) {
      const bytes = chunk as Buffer;
      size += bytes.length;
      hash.update(bytes);
    }
  } finally { stream.destroy(); }
  return { sha256: hash.digest('hex'), size };
}

/**
 * save_message_attachment. Copies the stored file of one attachment to `path`.
 * - `path` must be absolute. The parent folder is resolved with `fs.realpath` at call time, so a link or a junction that points
 *   outside gives `outside_writable`. The new file must be inside one of `writableFolders` (case-insensitive on Windows).
 * - A protected path of a chat folder (AGENTS.md, CLAUDE.md, rules/, .claude/, .codex/) gives `protected`.
 * - An existing entry at `path` (file, folder or link) gives `exists`. The copy uses an exclusive create (COPYFILE_EXCL): it never overwrites.
 * - After the copy, the size and the SHA-256 of the new file are compared with the attachment. On a mismatch the new file is removed
 *   and the result is `failed`.
 * Known limit: another process could replace the parent folder with a junction between the check and the copy. The new file is checked
 * again after the copy, and it is removed when it is no longer inside a writable folder.
 */
export async function saveAttachmentToFolder(input: {
  /** The stored file of the attachment (from the attachment service). */
  source: string;
  expectedSize: number;
  /** The SHA-256 of the attachment row. When null, the hash of the source file is the reference. */
  expectedSha256: string | null;
  path: string;
  writableFolders: readonly WritableFolder[];
  /** Checked before the copy. When it returns true, no file is written. */
  shouldStop?: () => boolean;
}): Promise<SaveAttachmentResult> {
  const roots: Array<{ real: string; chatFolder: boolean }> = [];
  const blocked: string[] = [];
  for (const folder of input.writableFolders) {
    try { roots.push({ real: await realpath(folder.path), chatFolder: folder.chatFolder }); } catch { continue; /* A folder that cannot be resolved is not writable. */ }
    for (const path of folder.blockedPaths ?? []) {
      // A blocked path that does not exist holds no file; its own spelling still blocks it.
      try { blocked.push(await realpath(path)); } catch { blocked.push(path); }
    }
  }
  if (!isAbsolute(input.path)) return 'outside_writable';
  const name = basename(input.path);
  if (name === '' || name === '.' || name === '..' || name.includes(':') || RESERVED_NAME.test(name)) return 'failed';
  let parent: string;
  try { parent = await realpath(dirname(input.path)); } catch { return 'failed'; }
  const target = join(parent, name);
  const owner = roots.find((root) => isInsideFolder(root.real, target));
  if (!owner) return 'outside_writable';
  // A blocked path (a free-mode job: `<chat folder>\附件`): the real parent equal to or inside it is refused (same compare as delete_files).
  const sameOrInside = (root: string, path: string): boolean => process.platform === 'win32' ? root.toLowerCase() === path.toLowerCase() || isInsideFolder(root, path) : root === path || isInsideFolder(root, path);
  if (blocked.some((path) => sameOrInside(path, parent) || sameOrInside(path, target))) return 'outside_writable';
  // The protected list of the write tools applies to a file inside a chat folder.
  if (roots.some((root) => root.chatFolder && isInsideFolder(root.real, target) && isProtectedChatFolderPath(relative(root.real, target).split(sep)))) return 'protected';
  try { await lstat(target); return 'exists'; } catch (error) { if (!isMissing(error)) return 'failed'; }
  let created = false;
  try {
    const sourceInfo = await stat(input.source);
    if (!sourceInfo.isFile() || sourceInfo.size !== input.expectedSize) return 'failed';
    if (input.shouldStop?.()) return 'failed';
    try { await copyFile(input.source, target, fsConstants.COPYFILE_EXCL); } catch (error) {
      return (error as { code?: unknown } | null)?.code === 'EEXIST' ? 'exists' : 'failed';
    }
    created = true;
    const written = await hashFile(target);
    const reference = input.expectedSha256?.toLowerCase() ?? (await hashFile(input.source)).sha256;
    if (written.size !== input.expectedSize || written.sha256 !== reference) { await rm(target, { force: true }); return 'failed'; }
    const finalReal = await realpath(target);
    if (!roots.some((root) => isInsideFolder(root.real, finalReal))) { await rm(target, { force: true }); return 'failed'; }
    return 'saved';
  } catch {
    // A failure after the exclusive create: remove the file that this call made. A file that this call did not make is never touched.
    if (created) await rm(target, { force: true }).catch(() => undefined);
    return 'failed';
  }
}
