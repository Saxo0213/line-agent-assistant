import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { DELETE_FILE_RESULTS, DELETE_FILES_TOOL_NAME, type DeleteFileResult, type DeleteFilesOutput } from '@line-agent/contracts';
import { isProtectedChatFolderPath } from './agent-member-permission.js';

/** A folder that the job may write. `chatFolder` is true for the chat folder of the job: the protected paths of the write tools apply there. */
export interface WritableFolder { path: string; chatFolder: boolean;
  /** Paths inside the folder that are not writable (a free-mode job: `<chat folder>\附件`). A file equal to or inside one is refused. */
  blockedPaths?: readonly string[] }

/** Moves one file to the Recycle Bin (Electron `shell.trashItem`). A test gives a fake. It must never unlink. */
export type TrashItem = (path: string) => Promise<void>;

/** Case-insensitive on Windows. The comparison form of a path. */
const comparable = (path: string): string => (process.platform === 'win32' ? path.toLowerCase() : path);

/** True when `file` is strictly inside `root`. The check adds a path separator, so `D:\a` does not match `D:\ab`. */
export function isInsideFolder(root: string, file: string): boolean {
  const base = comparable(root);
  const target = comparable(file);
  return target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`) && target.length > base.length;
}

const isMissing = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/**
 * delete_files. Each path is resolved with `fs.realpath` at call time, so a link or a junction that points outside gives
 * `outside_writable`. A file is deleted only when it is a file inside one of `writableFolders`. The file goes to the Recycle Bin.
 * A relative path is outside: the Agent must give an absolute path.
 */
export async function deleteFilesInFolders(input: { paths: readonly string[]; writableFolders: readonly WritableFolder[]; trash: TrashItem;
  /** Checked before each file effect. When it returns true, no further file is deleted: each remaining file gets `failed`. */
  shouldStop?: () => boolean }): Promise<DeleteFilesOutput> {
  const roots: Array<{ real: string; chatFolder: boolean }> = [];
  const blocked: string[] = [];
  for (const folder of input.writableFolders) {
    try { roots.push({ real: await realpath(folder.path), chatFolder: folder.chatFolder }); } catch { continue; /* A folder that cannot be resolved is not writable. */ }
    for (const path of folder.blockedPaths ?? []) {
      // A blocked path that does not exist holds no file; its own spelling still blocks it.
      try { blocked.push(await realpath(path)); } catch { blocked.push(path); }
    }
  }
  const isBlocked = (real: string): boolean => blocked.some((path) => comparable(path) === comparable(real) || isInsideFolder(path, real));
  // The protected list of the write tools (agent-member-permission.ts) applies to a file inside a chat folder.
  const isProtected = (real: string): boolean => roots.some((root) => root.chatFolder && isInsideFolder(root.real, real)
    && isProtectedChatFolderPath(relative(root.real, real).split(sep)));
  const decided = new Map<string, DeleteFileResult>();
  const decide = async (requested: string): Promise<DeleteFileResult> => {
    if (!isAbsolute(requested)) return 'outside_writable';
    let real: string;
    try { real = await realpath(requested); } catch (error) { return isMissing(error) ? 'not_found' : 'failed'; }
    const key = comparable(real);
    const earlier = decided.get(key);
    if (earlier !== undefined) return earlier;
    let result: DeleteFileResult;
    if (!roots.some((root) => isInsideFolder(root.real, real)) || isBlocked(real)) result = 'outside_writable';
    else if (isProtected(real)) result = 'protected';
    else {
      try {
        if (!(await stat(real)).isFile()) result = 'not_file';
        else if (input.shouldStop?.()) result = 'failed';
        // Known limit: another process could replace a folder with a junction between the realpath check above and this call.
        // Members have no local tools, so only a trusted actor can do it. The check is accepted as it is.
        else { await input.trash(real); result = 'deleted'; }
      } catch (error) { result = isMissing(error) ? 'not_found' : 'failed'; }
    }
    decided.set(key, result);
    return result;
  };
  const results: DeleteFilesOutput['results'] = [];
  const counts = Object.fromEntries(DELETE_FILE_RESULTS.map((name) => [name, 0])) as Record<DeleteFileResult, number>;
  for (const path of input.paths) {
    const result = await decide(path);
    counts[result] += 1;
    results.push({ path, result });
  }
  return { toolName: DELETE_FILES_TOOL_NAME, results, counts };
}
