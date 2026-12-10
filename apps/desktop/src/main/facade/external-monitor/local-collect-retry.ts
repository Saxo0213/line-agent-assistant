/**
 * Shared retry timer for the local official cache collection of new External Monitor attachments.
 * It holds one map of pending attachments and one timer for the earliest due time. It never starts a timer for each message.
 * It uses no network. The `run` callback owns the collection and may call `schedule` again for the next attempt.
 */
export interface LocalCollectRetryTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface LocalCollectRetryOptions {
  /** Delay of retry number `attempt + 1`, counted from the first run, indexed by the number of retries that are already done. */
  readonly delaysMs: readonly number[];
  readonly maxPending: number;
  /** Runs one retry. `attempt` is the retry number (1 for the first retry). `startedAt` is the time of the first run. It must not throw. */
  readonly run: (attachmentId: string, attempt: number, startedAt: number) => Promise<void>;
  readonly isClosing: () => boolean;
  readonly now?: () => number;
  readonly timers?: LocalCollectRetryTimers;
}

export interface LocalCollectRetry {
  /** `attempt` is the number of retries that are already done (0 after the first run). `startedAt` is the time of the first run (default: now). */
  schedule(attachmentId: string, attempt: number, startedAt?: number): void;
  dispose(): void;
}

export function createLocalCollectRetry(options: LocalCollectRetryOptions): LocalCollectRetry {
  const now = options.now ?? Date.now;
  const timers: LocalCollectRetryTimers = options.timers ?? {
    setTimeout: (callback, delayMs) => {
      const handle = setTimeout(callback, delayMs);
      handle.unref();
      return handle;
    },
    clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  };
  type Entry = { attempt: number; dueAt: number; startedAt: number };
  const pending = new Map<string, Entry>();
  let timer: unknown;
  let running = false;
  let disposed = false;

  const stopTimer = (): void => {
    if (timer === undefined) return;
    timers.clearTimeout(timer);
    timer = undefined;
  };

  const arm = (): void => {
    if (disposed || running) return;
    stopTimer();
    if (pending.size === 0) return;
    let earliest = Infinity;
    for (const entry of pending.values()) earliest = Math.min(earliest, entry.dueAt);
    timer = timers.setTimeout(() => { timer = undefined; void drain(); }, Math.max(0, earliest - now()));
  };

  const drain = async (): Promise<void> => {
    if (running || disposed) return;
    running = true;
    try {
      for (;;) {
        if (disposed || options.isClosing()) { pending.clear(); return; }
        const at = now();
        let next: [string, Entry] | undefined;
        for (const entry of pending) {
          if (entry[1].dueAt <= at && (!next || entry[1].dueAt < next[1].dueAt)) next = entry;
        }
        if (!next) return;
        pending.delete(next[0]);
        try { await options.run(next[0], next[1].attempt + 1, next[1].startedAt); } catch { /* A retry error ends that retry only. */ }
      }
    } finally {
      running = false;
      arm();
    }
  };

  return {
    schedule(attachmentId, attempt, startedAt = now()) {
      if (disposed || options.isClosing()) return;
      const delay = options.delaysMs[attempt];
      if (delay === undefined) return;
      if (pending.has(attachmentId) || pending.size >= options.maxPending) return;
      pending.set(attachmentId, { attempt, dueAt: startedAt + delay, startedAt });
      arm();
    },
    dispose() {
      disposed = true;
      pending.clear();
      stopTimer();
    },
  };
}
