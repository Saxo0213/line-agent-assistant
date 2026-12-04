// Finds the thumbnail key of the Primary Admin account once for each app run and LINE build.
// Spec: docs/architecture/official-line-local-media-cache.md, section "縮圖".
// The reader request takes the shared official-source admission itself (JsExternalReaderController).
// This module only reads cache files read-only. It sends no request to a LINE server.
// Never log or audit the key, a validation block, a path or an id.

import { createDecipheriv } from 'node:crypto';
import { realpath, lstat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { nativeContentInfoFromRow, nativeRowFromEnvelope } from '../official-download-bridge/native-message.js';
import { isInsideRoot, isPlainFile, readHead } from './official-cache-collector.js';
import type { OfficialThumbKeyService } from './official-thumb-key-service.js';

const SOURCE_LIMIT = 500;
const BLOCK_BYTES = 16;
const MAX_THUMB_FILE_BYTES = 10 * 1024 * 1024;
const MAX_PATH_CHARS = 1024;
const MIN_BLOCK_COUNT = 2;
const BLOCKS_TO_USE = 2;
const UNKNOWN_BUILD = '\0unknown';
const NO_KEY_ERROR_CODE = 'thumb_key_not_found';
const RETRY_COOLDOWN_MS = 10 * 60 * 1000;

export interface OfficialThumbKeyReader {
  readThumbKey?(input: { thumbBlocks: readonly Buffer[]; signal: AbortSignal }): Promise<
    | Readonly<{ status: 'supported'; key: Buffer; build: Readonly<{ version: string }> }>
    | Readonly<{ status: 'unsupported'; errorCode: string }>>;
}

export interface OfficialThumbKeyProbeDeps {
  readonly keys: OfficialThumbKeyService;
  /** The reader. It can be created late, so the probe asks for it at each run. */
  readonly reader: () => Promise<OfficialThumbKeyReader | undefined>;
  /** The native envelopes (`raw.native`) of the newest External Monitor image and video attachments. */
  readonly listSources: (accountId: string, limit: number) => Promise<readonly unknown[]>;
  /** `%LOCALAPPDATA%\LINE\Cache`. */
  readonly cacheRoot: string;
  /** Called after a key was stored. */
  readonly onKeyReady: () => void;
}

export class OfficialThumbKeyProbe {
  readonly #deps: OfficialThumbKeyProbeDeps;
  /** The builds that have a valid key, or whose memory scan found no key. No more probe for them in this run. */
  readonly #doneBuilds = new Set<string>();
  /** After a transient failure of one build, the earliest time (ms) of the next probe. */
  #retryAfter: { build: string; at: number } | null = null;
  #running: Promise<void> | null = null;

  constructor(deps: OfficialThumbKeyProbeDeps) { this.#deps = deps; }

  /** Runs at most one probe at a time. It never throws. */
  probeIfNeeded(accountId: string, signal: AbortSignal): Promise<void> {
    if (this.#running) return this.#running;
    const run = this.#probe(accountId, signal).catch(() => undefined).finally(() => { if (this.#running === run) this.#running = null; });
    this.#running = run;
    return run;
  }

  async #probe(accountId: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const build = (await this.#deps.keys.buildVersion()) ?? UNKNOWN_BUILD;
    if (this.#doneBuilds.has(build)) return;
    if (this.#retryAfter?.build === build && Date.now() < this.#retryAfter.at) return;
    const importer = await this.#deps.reader();
    if (!importer?.readThumbKey) return;
    const blocks = await this.#gatherBlocks(accountId);
    if (blocks === null) {
      // Fewer than two usable blocks. More thumbnails can arrive later, so retry after the cooldown.
      this.#markTransient(build);
      return;
    }
    try {
      if (signal.aborted) return;
      // A stored key must still decrypt the validation blocks. A key that no longer works is removed.
      const existing = await this.#deps.keys.getKey(accountId);
      if (existing !== null) {
        let valid = false;
        try { valid = keyDecryptsBlocks(existing, blocks); } finally { existing.fill(0); }
        if (valid) {
          this.#markDone(build);
          return;
        }
        await this.#deps.keys.clear();
        if (signal.aborted) return;
      }
      let stored = false;
      try {
        const result = await importer.readThumbKey({ thumbBlocks: blocks, signal });
        if (result.status === 'supported') {
          try {
            await this.#deps.keys.store(accountId, result.build.version, result.key);
            stored = true;
          } catch {
            this.#markTransient(build);
          } finally {
            result.key.fill(0);
          }
        } else if (result.errorCode === NO_KEY_ERROR_CODE) {
          // A full memory scan found no key. Another run of the same build costs the same and finds the same.
          this.#markDone(build);
        } else {
          this.#markTransient(build);
        }
      } catch (error) {
        if (!signal.aborted) this.#markTransient(build);
        throw error;
      }
      if (stored) {
        this.#markDone(build);
        this.#deps.onKeyReady();
      }
    } finally {
      for (const block of blocks) block.fill(0);
    }
  }

  #markDone(build: string): void {
    this.#doneBuilds.add(build);
    this.#retryAfter = null;
  }

  #markTransient(build: string): void {
    this.#retryAfter = { build, at: Date.now() + RETRY_COOLDOWN_MS };
  }

  /** The two most frequent first blocks of the thumbnail files, each seen at least twice. Null when fewer than two qualify. */
  async #gatherBlocks(accountId: string): Promise<Buffer[] | null> {
    const rootReal = await this.#realRoot();
    if (rootReal === null) return null;
    const sources = await this.#deps.listSources(accountId, SOURCE_LIMIT);
    const counts = new Map<string, { block: Buffer; count: number }>();
    for (const native of sources) {
      const thumbPath = thumbPathOf(native);
      if (thumbPath === null) continue;
      const head = await readThumbHead(thumbPath, rootReal);
      if (head === null) continue;
      const id = head.toString('hex');
      const entry = counts.get(id);
      if (entry) { entry.count += 1; head.fill(0); } else counts.set(id, { block: head, count: 1 });
    }
    const ranked = [...counts.values()].sort((a, b) => b.count - a.count);
    const chosen = ranked.filter((entry) => entry.count >= MIN_BLOCK_COUNT).slice(0, BLOCKS_TO_USE);
    for (const entry of ranked) if (!chosen.includes(entry)) entry.block.fill(0);
    if (chosen.length < BLOCKS_TO_USE) {
      for (const entry of chosen) entry.block.fill(0);
      return null;
    }
    return chosen.map((entry) => entry.block);
  }

  async #realRoot(): Promise<string | null> {
    try {
      const root = resolve(this.#deps.cacheRoot);
      const info = await lstat(root);
      if (info.isSymbolicLink() || !info.isDirectory()) return null;
      return await realpath(root);
    } catch { return null; }
  }
}

function thumbPathOf(native: unknown): string | null {
  const info = nativeContentInfoFromRow(nativeRowFromEnvelope(native));
  const value = info?.thumbPath;
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_PATH_CHARS && !value.includes('\0') && isAbsolute(value) ? value : null;
}

/** True when the first bytes are a JPEG (FF D8 FF), PNG (89 50 4E 47) or GIF (GIF8) header. */
function isImageHeader(head: Buffer): boolean {
  if (head.length < 4) return false;
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return true;
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return true;
  return head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x38;
}

/** True when the key decrypts every block (AES-128-ECB, no padding) to an image header. */
function keyDecryptsBlocks(key: Buffer, blocks: readonly Buffer[]): boolean {
  if (key.length !== 16) return false;
  try {
    for (const block of blocks) {
      const decipher = createDecipheriv('aes-128-ecb', key, null);
      decipher.setAutoPadding(false);
      const plain = decipher.update(block);
      try {
        if (!isImageHeader(plain)) return false;
      } finally { plain.fill(0); }
    }
    return true;
  } catch { return false; }
}

/** The first 16 bytes of a real thumbnail file inside the cache root, or null. */
async function readThumbHead(thumbPath: string, rootReal: string): Promise<Buffer | null> {
  const absolute = resolve(thumbPath);
  if (!absolute.toLowerCase().endsWith('.eimg')) return null;
  const size = await isPlainFile(absolute);
  if (size === null || size <= 0 || size > MAX_THUMB_FILE_BYTES || size % BLOCK_BYTES !== 0) return null;
  try {
    if (!isInsideRoot(await realpath(absolute), rootReal)) return null;
  } catch { return null; }
  return readHead(absolute, BLOCK_BYTES);
}

