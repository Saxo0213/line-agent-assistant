import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';

/** SHA-256 (lower-case hex) of a file, read as a stream. */
export function sha256OfFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file).on('data', (chunk) => hash.update(chunk)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
  });
}

/** Throws when a file is missing or has another hash. The message names the files and never holds file content. */
export async function assertModelFiles(folder: string, expected: Readonly<Record<string, string>>, revision: string): Promise<void> {
  const bad = await findBadModelFiles(folder, expected, revision);
  if (bad.length > 0) throw new Error(`model file hash mismatch: ${bad.join(', ')}`);
}

/**
 * Checks each file against its expected SHA-256.
 * transformers.js stores a file of a pinned revision in <folder>/<revision>/<name>, and some files (config.json) in <folder>/<name>.
 * The check reads the first of these two places where the file exists.
 * Returns the names of the files that are missing or have another hash. An empty list means that every file is correct.
 */
export async function findBadModelFiles(folder: string, expected: Readonly<Record<string, string>>, revision: string): Promise<string[]> {
  const bad: string[] = [];
  for (const [name, hash] of Object.entries(expected)) {
    let actual: string | null = null;
    for (const base of [path.join(folder, revision), folder]) {
      actual = await sha256OfFile(path.join(base, ...name.split('/'))).catch(() => null);
      if (actual !== null) break;
    }
    if (actual !== hash) bad.push(name);
  }
  return bad;
}
