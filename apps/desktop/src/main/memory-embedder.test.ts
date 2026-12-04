import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { MEMORY_EMBEDDING_MODEL } from '@line-agent/database';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LocalMemoryEmbedder, type EmbedderWorkerHandle } from './memory-embedder.js';
import { MEMORY_EMBEDDING_SOURCE } from './memory-embedder-source.js';
import { assertModelFiles, findBadModelFiles, sha256OfFile } from './memory-embedder-verify.js';
import type { EmbedderWorkerData, EmbedderWorkerReply, EmbedderWorkerRequest } from './memory-embedder-worker.js';
import { resolveMemoryEmbedderWorker } from './resources.js';

class FakeWorker extends EventEmitter implements EmbedderWorkerHandle {
  readonly requests: EmbedderWorkerRequest[] = [];
  terminated = false;
  postMessage(request: EmbedderWorkerRequest): void { this.requests.push(request); }
  async terminate(): Promise<void> { this.terminated = true; }
  reply(reply: EmbedderWorkerReply): void { this.emit('message', reply); }
}

function setup(extra: { retryAfterMs?: number; requestTimeoutMs?: number } = {}) {
  const workers: FakeWorker[] = [];
  const created: Array<{ file: string; data: EmbedderWorkerData }> = [];
  let clock = 1_000;
  const log = vi.fn();
  const embedder = new LocalMemoryEmbedder({
    workerFile: 'worker.mjs', modelsDir: 'models-dir', log, now: () => clock, ...extra,
    createWorker: (file, data) => { const worker = new FakeWorker(); workers.push(worker); created.push({ file, data }); return worker; },
  });
  return { embedder, workers, created, log, advance: (ms: number) => { clock += ms; } };
}

describe('LocalMemoryEmbedder', () => {
  it('stays disposed: after dispose, embed returns null, start does nothing and no worker is made', async () => {
    const { embedder, workers, created } = setup();
    await embedder.embed('x');
    workers[0]!.reply({ type: 'ready' });
    await embedder.dispose();
    expect(embedder.status).toBe('disposed');
    expect(workers[0]!.terminated).toBe(true);
    workers[0]!.reply({ type: 'ready' });
    expect(await embedder.embed('y')).toBeNull();
    embedder.start();
    expect(created).toHaveLength(1);
    expect(embedder.status).toBe('disposed');
  });

  it('returns null until the model is ready, then returns the vector from the worker', async () => {
    const { embedder, workers, created } = setup();
    expect(embedder.model).toBe(MEMORY_EMBEDDING_MODEL);
    expect(await embedder.embed('passage: a')).toBeNull();
    expect(embedder.status).toBe('loading');
    expect(created).toEqual([{ file: 'worker.mjs', data: { modelsDir: 'models-dir', source: MEMORY_EMBEDDING_SOURCE, dimensions: 384 } }]);
    // A second call while loading starts no second worker.
    expect(await embedder.embed('passage: b')).toBeNull();
    expect(workers).toHaveLength(1);
    workers[0]!.reply({ type: 'ready' });
    expect(embedder.status).toBe('ready');
    const pending = embedder.embed('query: hello');
    expect(workers[0]!.requests).toEqual([{ type: 'embed', id: 1, input: 'query: hello' }]);
    workers[0]!.reply({ type: 'result', id: 1, vector: [0.6, 0.8] });
    expect(await pending).toEqual([0.6, 0.8]);
  });

  it('returns null for a failed call and for a timeout, and keeps working', async () => {
    vi.useFakeTimers();
    try {
      const { embedder, workers } = setup({ requestTimeoutMs: 50 });
      await embedder.embed('x');
      workers[0]!.reply({ type: 'ready' });
      const failed = embedder.embed('one');
      workers[0]!.reply({ type: 'failure', id: 1, message: 'bad' });
      expect(await failed).toBeNull();
      const slow = embedder.embed('two');
      await vi.advanceTimersByTimeAsync(60);
      expect(await slow).toBeNull();
      const good = embedder.embed('three');
      workers[0]!.reply({ type: 'result', id: 3, vector: [1] });
      expect(await good).toEqual([1]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs a failed load, keeps returning null, and tries again only after the retry time', async () => {
    const { embedder, workers, log, advance } = setup({ retryAfterMs: 5_000 });
    await embedder.embed('x');
    workers[0]!.reply({ type: 'error', message: 'offline' });
    expect(embedder.status).toBe('failed');
    expect(workers[0]!.terminated).toBe(true);
    expect(log).toHaveBeenCalledWith('memory embedder failed; word similarity stays in use', { message: 'offline' });
    expect(await embedder.embed('x')).toBeNull();
    expect(workers).toHaveLength(1);
    advance(5_001);
    expect(await embedder.embed('x')).toBeNull();
    expect(workers).toHaveLength(2);
    workers[1]!.reply({ type: 'ready' });
    expect(embedder.status).toBe('ready');
  });

  it('settles open calls with null when the worker exits', async () => {
    const { embedder, workers } = setup();
    await embedder.embed('x');
    workers[0]!.reply({ type: 'ready' });
    const open = embedder.embed('open');
    workers[0]!.emit('exit', 1);
    expect(await open).toBeNull();
    expect(embedder.status).toBe('failed');
  });

  it('never logs the text of a call', async () => {
    const { embedder, workers, log } = setup();
    await embedder.embed('x');
    workers[0]!.reply({ type: 'ready' });
    const call = embedder.embed('secret memory text');
    workers[0]!.reply({ type: 'failure', id: 1, message: 'bad' });
    await call;
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret memory text');
  });
});

describe('model file integrity', () => {
  it('pins a commit hash and a SHA-256 for the model file and tokenizer.json', () => {
    expect(MEMORY_EMBEDDING_SOURCE.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(Object.keys(MEMORY_EMBEDDING_SOURCE.sha256)).toEqual(expect.arrayContaining(['onnx/model_quantized.onnx', 'tokenizer.json']));
    for (const hash of Object.values(MEMORY_EMBEDDING_SOURCE.sha256)) expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('lists the files that are missing or have another hash', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'p4-verify-'));
    try {
      await mkdir(path.join(folder, 'onnx'));
      await writeFile(path.join(folder, 'onnx', 'a.bin'), 'abc');
      await writeFile(path.join(folder, 'b.json'), 'wrong');
      const abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
      expect(await sha256OfFile(path.join(folder, 'onnx', 'a.bin'))).toBe(abc);
      expect(await findBadModelFiles(folder, { 'onnx/a.bin': abc, 'b.json': abc, 'c.json': abc }, 'rev')).toEqual(['b.json', 'c.json']);
      expect(await findBadModelFiles(folder, { 'onnx/a.bin': abc }, 'rev')).toEqual([]);
      // A file in the revision folder is found first.
      await mkdir(path.join(folder, 'rev'));
      await writeFile(path.join(folder, 'rev', 'b.json'), 'abc');
      expect(await findBadModelFiles(folder, { 'b.json': abc }, 'rev')).toEqual([]);
      // The worker runs this check at every start, before the model loads.
      await expect(assertModelFiles(folder, { 'b.json': abc }, 'rev')).resolves.toBeUndefined();
      await expect(assertModelFiles(folder, { 'b.json': abc, 'c.json': abc }, 'rev')).rejects.toThrow('model file hash mismatch: c.json');
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

describe('memory embedder worker path', () => {
  it('uses the staged copy in resources when packaged and the dist bundle in development', () => {
    expect(resolveMemoryEmbedderWorker(true, 'C:\\app\\dist', 'C:\\resources').replaceAll('\\', '/')).toBe('C:/resources/memory-embedder/worker.mjs');
    expect(resolveMemoryEmbedderWorker(false, 'C:\\app\\dist', 'C:\\resources').replaceAll('\\', '/')).toMatch(/dist\/memory-embedder-worker\.mjs$/);
  });
});
