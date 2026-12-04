/**
 * Main-thread side of the local memory embedder (step P4). Implements MemoryEmbedder from @line-agent/database.
 * The model runs in a worker thread (memory-embedder-worker.ts). This class starts the worker, tracks its state and returns null
 * while the model is not ready, so the callers use the word similarity at that time.
 * A failed load (for example no network at the first download) is logged. The next embed call after retryAfterMs starts a new try.
 * The text never leaves the machine and is never logged.
 */
import { Worker } from 'node:worker_threads';
import { MEMORY_EMBEDDING_DIMENSIONS, MEMORY_EMBEDDING_MODEL, type MemoryEmbedder } from '@line-agent/database';
import type { EmbedderWorkerData, EmbedderWorkerReply, EmbedderWorkerRequest } from './memory-embedder-worker.js';

import { MEMORY_EMBEDDING_SOURCE } from './memory-embedder-source.js';

/** `disposed` is final: after dispose() no worker starts again. */
export type EmbedderStatus = 'idle' | 'loading' | 'ready' | 'failed' | 'disposed';

/** The part of a Worker that this class uses. A test gives a fake. */
export interface EmbedderWorkerHandle {
  postMessage(request: EmbedderWorkerRequest): void;
  on(event: 'message', listener: (reply: EmbedderWorkerReply) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  terminate(): Promise<unknown>;
}

export interface LocalMemoryEmbedderOptions {
  /** The bundled worker file (dist/memory-embedder-worker.mjs, or the staged copy in resources). */
  workerFile: string;
  /** The folder for the model files, for example userData/models. */
  modelsDir: string;
  log?: (message: string, detail?: Record<string, unknown>) => void;
  /** Time before a failed load is tried again. Default 10 minutes. */
  retryAfterMs?: number;
  /** Time that one embed call waits for the worker. Default 30 seconds. */
  requestTimeoutMs?: number;
  now?: () => number;
  createWorker?: (file: string, data: EmbedderWorkerData) => EmbedderWorkerHandle;
}

export class LocalMemoryEmbedder implements MemoryEmbedder {
  readonly model = MEMORY_EMBEDDING_MODEL;
  private state: EmbedderStatus = 'idle';
  private worker: EmbedderWorkerHandle | null = null;
  private failedAt = 0;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (vector: readonly number[] | null) => void; timer: ReturnType<typeof setTimeout> }>();

  constructor(private readonly options: LocalMemoryEmbedderOptions) {}

  get status(): EmbedderStatus { return this.state; }

  /** Starts the worker when it is idle, or when a failed load is older than the retry time. It does not wait for the model. */
  start(): void {
    const now = (this.options.now ?? Date.now)();
    if (this.state === 'loading' || this.state === 'ready' || this.state === 'disposed') return;
    if (this.state === 'failed' && now - this.failedAt < (this.options.retryAfterMs ?? 600_000)) return;
    this.state = 'loading';
    const data: EmbedderWorkerData = { modelsDir: this.options.modelsDir, source: MEMORY_EMBEDDING_SOURCE, dimensions: MEMORY_EMBEDDING_DIMENSIONS };
    let worker: EmbedderWorkerHandle;
    try {
      worker = (this.options.createWorker ?? defaultCreateWorker)(this.options.workerFile, data);
    } catch (error) {
      this.fail(null, error);
      return;
    }
    this.worker = worker;
    worker.on('message', (reply) => this.onReply(worker, reply));
    worker.on('error', (error) => this.fail(worker, error));
    worker.on('exit', (code) => { if (this.worker === worker) this.fail(worker, new Error(`worker exit ${code}`)); });
  }

  /** The unit vector of the input, or null when the model is not ready or the call fails. The first call starts the model load. */
  async embed(input: string): Promise<readonly number[] | null> {
    if (this.state === 'disposed') return null;
    if (this.state !== 'ready') { this.start(); return null; }
    const worker = this.worker;
    if (!worker) return null;
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.options.log?.('memory embedder request timed out');
        resolve(null);
      }, this.options.requestTimeoutMs ?? 30_000);
      this.pending.set(id, { resolve, timer });
      worker.postMessage({ type: 'embed', id, input });
    });
  }

  /** Stops the worker for good. Open calls return null. Later start() does nothing and later embed() returns null at once. */
  async dispose(): Promise<void> {
    const worker = this.worker;
    this.worker = null;
    this.state = 'disposed';
    this.settleAll();
    await worker?.terminate().catch(() => undefined);
  }

  private onReply(worker: EmbedderWorkerHandle, reply: EmbedderWorkerReply): void {
    if (this.worker !== worker) return;
    if (reply.type === 'ready') {
      this.state = 'ready';
      this.options.log?.('memory embedder ready');
    } else if (reply.type === 'error') {
      this.fail(worker, new Error(reply.message));
    } else {
      const entry = this.pending.get(reply.id);
      if (!entry) return;
      this.pending.delete(reply.id);
      clearTimeout(entry.timer);
      if (reply.type === 'failure') this.options.log?.('memory embedder call failed', { message: reply.message });
      entry.resolve(reply.type === 'result' ? reply.vector : null);
    }
  }

  private fail(worker: EmbedderWorkerHandle | null, error: unknown): void {
    if (this.state === 'disposed') return;
    if (worker && this.worker !== worker) return;
    this.state = 'failed';
    this.failedAt = (this.options.now ?? Date.now)();
    this.worker = null;
    this.settleAll();
    this.options.log?.('memory embedder failed; word similarity stays in use', { message: error instanceof Error ? error.message : String(error) });
    void worker?.terminate().catch(() => undefined);
  }

  private settleAll(): void {
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.resolve(null); }
    this.pending.clear();
  }
}

function defaultCreateWorker(file: string, data: EmbedderWorkerData): EmbedderWorkerHandle {
  return new Worker(file, { workerData: data }) as unknown as EmbedderWorkerHandle;
}
