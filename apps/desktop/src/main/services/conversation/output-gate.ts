import type { Pool } from 'pg';
import { latestGeneration, outputBlockersAfter } from '@line-agent/database';

/** The whole wait of one check (design 14a, Output Gate). */
export const OUTPUT_GATE_TIMEOUT_MS = 5000;
/** The pause between two checks while a blocking message has no verdict yet and `settle` returns at once. */
const RECHECK_PAUSE_MS = 50;

export type OutputGateDecision = 'send' | 'drop';

/** The part of the Output Gate that DeliveryService and AgentService call. */
export interface OutputGatePort {
  check(jobId: string): Promise<OutputGateDecision>;
}

export interface OutputGateDeps {
  pool: Pick<Pool, 'connect' | 'query'>;
  /**
   * Resolves when the Interrupt Controller has no judge work for the Session, or after `timeoutMs`. The default resolves at once.
   * The Interrupt Controller supplies the real one (`whenSettled`).
   */
  settle?: (sessionId: string, timeoutMs: number) => Promise<void>;
  /** Test hooks. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Decides whether a segment or the final text of a Turn job may go to LINE.
 * - A job without a generation (no turn_id, or a job of the old path): `send`.
 * - After `settle`, a newest generation that is not `active` (replanned, cancelled, failed, completed): `drop`.
 * - A message that arrived after the absorbed version and has no verdict yet blocks the send: wait for `settle` again, inside the same 5 s.
 *   At the deadline the send goes on (the Interrupt Controller writes `queue` for the late message).
 */
export class OutputGate implements OutputGatePort {
  private readonly settle: (sessionId: string, timeoutMs: number) => Promise<void>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: OutputGateDeps) {
    this.settle = deps.settle ?? (async () => undefined);
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  }

  async check(jobId: string): Promise<OutputGateDecision> {
    const deadline = this.now() + OUTPUT_GATE_TIMEOUT_MS;
    const first = await latestGeneration(this.deps.pool, jobId);
    if (!first) return 'send';
    for (;;) {
      await this.settle(first.sessionId, Math.max(0, deadline - this.now()));
      const generation = await latestGeneration(this.deps.pool, jobId);
      if (!generation) return 'send';
      if (generation.status !== 'active') return 'drop';
      const client = await this.deps.pool.connect();
      let blocked: boolean;
      try { blocked = (await outputBlockersAfter(client, generation.sessionId, generation.absorbedVersion)).length > 0; } finally { client.release(); }
      if (!blocked) return 'send';
      const remaining = deadline - this.now();
      if (remaining <= 0) return 'send';
      await this.sleep(Math.min(RECHECK_PAUSE_MS, remaining));
    }
  }
}
