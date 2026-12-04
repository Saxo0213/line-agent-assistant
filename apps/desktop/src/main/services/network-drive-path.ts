import { realpath } from 'node:fs';
import { promisify } from 'node:util';

// The promise API has no `.native` form; the native call resolves a mapped drive root to its UNC target.
const realpathNative = promisify(realpath.native);

/** Maps UNC folder paths to a mapped drive-letter form (Claude CLI ignores a UNC `--add-dir`). */
export type NetworkDriveMapper = (paths: string[]) => Promise<Map<string, string>>;

const trimSlashes = (value: string): string => value.replace(/[\\/]+$/, '');
const sameOrInside = (parent: string, child: string): boolean => {
  const base = trimSlashes(parent).toLowerCase();
  const target = trimSlashes(child).toLowerCase();
  return target === base || target.startsWith(`${base}\\`) || target.startsWith(`${base}/`);
};

/** The real path of every mapped drive root (A..Z); a letter that cannot be resolved has no mapping. */
async function driveRoots(): Promise<Array<{ letter: string; real: string }>> {
  const roots: Array<{ letter: string; real: string }> = [];
  for (let code = 65; code <= 90; code += 1) {
    const letter = String.fromCharCode(code);
    try { roots.push({ letter, real: await realpathNative(`${letter}:\\`) }); } catch { /* no mapping for this letter */ }
  }
  return roots;
}

/** For each UNC path that a mapped drive covers: the drive-letter form. Paths without a mapping are absent from the result. */
export const mapNetworkDrivePaths: NetworkDriveMapper = async (paths) => {
  const result = new Map<string, string>();
  if (!paths.some((path) => path.startsWith('\\\\'))) return result;
  const roots = (await driveRoots()).filter((root) => root.real.startsWith('\\\\'));
  for (const path of paths) {
    if (!path.startsWith('\\\\')) continue;
    const root = roots.find((candidate) => sameOrInside(candidate.real, path));
    if (!root) continue;
    const rest = trimSlashes(path).slice(trimSlashes(root.real).length).replace(/^[\\/]+/, '');
    result.set(path, rest ? `${root.letter}:\\${rest}` : `${root.letter}:\\`);
  }
  return result;
};
