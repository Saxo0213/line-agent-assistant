export interface PeriodicTaskDeps {
  /** The name in the log line of a failure. */
  name: string;
  intervalMs: number;
  run(): Promise<unknown>;
  isClosing(): boolean;
  /** One line per failure. It has no message text, no MID and no chat id. */
  log(line: string): void;
}

/**
 * A task that runs once at `start()` and then every `intervalMs`, one run at a time: a tick skips while the run before it is not finished.
 * A failure is logged and the next tick tries again. Nothing runs before `start()`, after `stop()` or while the app closes.
 * The caller starts it after the restart gate is open and stops it at dispose.
 */
export function createPeriodicTask(deps: PeriodicTaskDeps): { start(): void; stop(): Promise<void>; tick(): Promise<void> } {
  let timer: ReturnType<typeof setInterval> | undefined;
  let running = false;
  /** The run in progress. It never rejects. */
  let current: Promise<void> | null = null;

  function tick(): Promise<void> {
    if (running || deps.isClosing()) return Promise.resolve();
    running = true;
    const run = (async () => {
      try { await deps.run(); } catch (error) {
        deps.log(`[conv] ${deps.name} failed ${error instanceof Error ? error.name : 'error'}`);
      } finally { running = false; current = null; }
    })();
    current = run;
    return run;
  }

  return {
    start() {
      if (timer) return;
      timer = setInterval(() => { void tick(); }, deps.intervalMs);
      timer.unref?.();
      void tick();
    },
    /** Ends the interval. The promise resolves when the run in progress ends (at once when no run is in progress). */
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      return current ?? Promise.resolve();
    },
    tick,
  };
}
