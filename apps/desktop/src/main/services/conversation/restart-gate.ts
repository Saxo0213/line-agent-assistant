/** One step of the restart pass. */
export interface RestartGateStep { name: string; run(): Promise<unknown> }

export interface RestartGateDeps {
  /** The steps in order. A step that finished is not run again after a later step failed. */
  steps: readonly RestartGateStep[];
  /**
   * Runs once, when the last step succeeded: the job claims, the judges and the periodic settle start here. It must not fail: it only
   * switches flags and starts timers. A throw is logged and does not close the gate again.
   */
  onOpen(): void | Promise<void>;
  /**
   * Steps that run after the gate is open, in order (for example the scan of the queued jobs). A failed step is retried with the same timing
   * as the gate steps, from that step on, until it succeeds. The gate stays open and `onOpen` does not run again.
   */
  afterOpen?: readonly RestartGateStep[];
  isClosing(): boolean;
  /** Runs `run` after `delayMs`. The caller tracks the timer so that the shutdown can cancel it. */
  schedule(run: () => void, delayMs: number): void;
  /** One line per failure. It has no message text, no MID and no chat id. */
  log(line: string): void;
  random?: () => number;
}

/** After this many failures in a row the retry waits the slow delay. */
export const RESTART_GATE_FAST_TRIES = 5;
export const RESTART_GATE_FAST_MS = [3_000, 5_000] as const;
export const RESTART_GATE_SLOW_MS = 60_000;

/**
 * The restart pass of the conversation runtime as one gate. `run()` makes one attempt: it runs the steps that are not done, in order. When a
 * step fails, the failure is logged and the attempt is scheduled again (the first 5 retries after a random 3 to 5 s, then every 60 s) from the
 * failed step on. The gate opens (`onOpen`) only after the last step succeeded. Then the `afterOpen` steps run; a failed one is retried alone
 * with the same timing until it succeeds. `run()` never throws and never runs two attempts of one list at once.
 */
export function createRestartGate(deps: RestartGateDeps): { run(): Promise<void>; isOpen(): boolean } {
  const random = deps.random ?? Math.random;
  const after = deps.afterOpen ?? [];
  let done = 0;
  let open = false;
  let running = false;
  let failures = 0;
  let afterDone = 0;
  let afterRunning = false;
  let afterFailures = 0;

  const delayAfter = (count: number): number => {
    const [min, max] = RESTART_GATE_FAST_MS;
    return count <= RESTART_GATE_FAST_TRIES ? min + random() * (max - min) : RESTART_GATE_SLOW_MS;
  };

  async function runAfter(): Promise<void> {
    if (afterRunning || afterDone >= after.length || deps.isClosing()) return;
    afterRunning = true;
    try {
      while (afterDone < after.length) {
        await after[afterDone]!.run();
        afterDone += 1;
      }
    } catch (error) {
      afterFailures += 1;
      deps.log(`[conv] restart gate step ${after[afterDone]?.name ?? '?'} failed ${error instanceof Error ? error.name : 'error'} attempt=${afterFailures}`);
      afterRunning = false;
      if (!deps.isClosing()) deps.schedule(() => { void runAfter(); }, delayAfter(afterFailures));
      return;
    }
    afterRunning = false;
  }

  async function run(): Promise<void> {
    if (open || running || deps.isClosing()) return;
    running = true;
    try {
      while (done < deps.steps.length) {
        await deps.steps[done]!.run();
        done += 1;
      }
    } catch (error) {
      failures += 1;
      deps.log(`[conv] restart gate step ${deps.steps[done]?.name ?? '?'} failed ${error instanceof Error ? error.name : 'error'} attempt=${failures}`);
      running = false;
      if (deps.isClosing()) return;
      deps.schedule(() => { void run(); }, delayAfter(failures));
      return;
    }
    running = false;
    if (deps.isClosing()) return;
    open = true;
    try { await deps.onOpen(); } catch (error) {
      deps.log(`[conv] restart gate open failed ${error instanceof Error ? error.name : 'error'}`);
    }
    await runAfter();
  }

  return { run, isOpen: () => open };
}
