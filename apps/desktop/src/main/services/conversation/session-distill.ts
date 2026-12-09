import type { Pool } from 'pg';
import { AGENT_MEMORY_LIMITS, DEFAULT_MEMORY_SCOPE, type AgentEvent, type AgentProvider } from '@line-agent/contracts';
import { AgentMemoryRepository, claimDistillItems, claimDistillRunEnd, createDistillRun, type DistillTarget, type MemoryEmbedder } from '@line-agent/database';
import { buildDistillPrompt, hasSubstantiveItems, isEmptyDistillOutput, parseMemoryDeltaTagged } from './distill-prompt.js';

export interface SessionDistillDeps {
  pool: Pool;
  /** The provider of the run: the same default Agent that schedules use. An AGY default runs the distill as an AGY job (no MCP, no tools). */
  provider(): Promise<AgentProvider>;
  workspace: { current(): Promise<string> };
  /** Starts the schedule queue after the commit (AgentService.kick of the schedule queue). */
  kick(): void;
  /** The Dice threshold of the duplicate check of the save. Absent: the default of the database package. */
  duplicateThreshold?: () => number | undefined | Promise<number | undefined>;
  /** The cosine threshold of the memory search of the repository, read at each search. Absent or undefined: the database default. */
  vectorMinMargin?: () => number | undefined | Promise<number | undefined>;
  /** The local embedder of the app. Absent: the save uses the word similarity only. */
  embedder?: MemoryEmbedder;
  /** One line for the audit: a distill failed (no retry follows). It has no message text and no MID. */
  audit(line: string): void;
  /** One `[conv]` line per event. It has no message text and no MID. */
  log(line: string): void;
}

/** The result of a distill request: `queued` a run was made; `nothing` there was nothing new (or no text); `skipped` the run could not be prepared. */
export type DistillOutcome = 'queued' | 'nothing' | 'skipped';

/**
 * The distill of the conversation runtime (port of CliTalkAgent distill_turns). It runs at the idle reap of a resident process (and the capacity
 * reap) and after `/new` closed the Session and reset the chat (for the old generation); never at failover, self-heal, reset or exit.
 *
 * `distill` reads the completed items of one resident process (its LINE Turns, and the room jobs while it is the shared admin chat resident)
 * that were not distilled yet, marks them as distilled, and makes one background run for each principal on the schedule queue: a read-only
 * one-shot without MCP tools (AgentService), in one schedule slot. `handleEvent` takes the end of
 * the run: the app parses the output and saves the facts (source `session-distill`, trust 0.5, the duplicate check of save_memory). A failed run
 * is audited and not retried: its Turns stay marked.
 */
export class SessionDistillService {
  private closed = false;
  /** The run ends in progress. */
  private readonly operations = new Set<Promise<void>>();

  constructor(private readonly deps: SessionDistillDeps) {}

  async distill(target: DistillTarget): Promise<DistillOutcome> {
    let provider: AgentProvider;
    let workspacePath: string;
    try { provider = await this.deps.provider(); workspacePath = await this.deps.workspace.current(); } catch (error) {
      // Nothing is claimed: the Turns stay undistilled for the next reap.
      this.deps.log(`[conv] distill skipped: prepare failed ${error instanceof Error ? error.name : 'error'}`);
      return 'skipped';
    }
    const client = await this.deps.pool.connect();
    let runs = 0;
    try {
      await client.query('BEGIN');
      // One claim for each principal: a run never mixes the Turns of two principals (two accounts with the same person are two runs).
      for (const claim of await claimDistillItems(client, target)) {
        // The items of a claim without text are marked distilled and no run is made (CliTalkAgent has_substantive_turns).
        if (!hasSubstantiveItems(claim.items)) continue;
        await createDistillRun(client, { provider, workspacePath, prompt: buildDistillPrompt(claim.items), principalId: claim.principalId, scope: DEFAULT_MEMORY_SCOPE });
        runs += 1;
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
    if (runs === 0) return 'nothing';
    this.deps.log(`[conv] distill queued kind=${target.kind} runs=${runs}`);
    try { this.deps.kick(); } catch { /* The queue also starts at the next kick. */ }
    return 'queued';
  }

  /** The end of an Agent job. A job that is not a distill run, or whose end was handled, changes nothing. */
  async handleEvent(jobId: string, event: AgentEvent): Promise<void> {
    if (event.type !== 'completed' && event.type !== 'failed' && event.type !== 'cancelled') return;
    if (this.closed) { this.deps.log('[conv] distill end ignored: the service is closed'); return; }
    const operation = this.handleEnd(jobId, event);
    this.operations.add(operation);
    try { await operation; } finally { this.operations.delete(operation); }
  }

  /**
   * Closes the service and waits for the run ends in progress (the code that writes memories). After this call no new run end starts: it
   * logs and returns. The app calls it after AgentService stopped and before the database pool closes. It never rejects.
   */
  async drain(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.operations]);
  }

  private async handleEnd(jobId: string, event: AgentEvent): Promise<void> {
    const run = await claimDistillRunEnd(this.deps.pool, jobId);
    if (!run) return;
    if (event.type !== 'completed') {
      this.deps.audit(`distill_failed:${event.type === 'failed' ? event.code : event.type}`);
      return;
    }
    const facts = parseMemoryDeltaTagged(event.finalText);
    if (facts.length === 0) {
      // An empty output or (none) is a valid answer: log only. Any other output with no parsed fact is a parse failure: audit, no retry.
      if (isEmptyDistillOutput(event.finalText)) this.deps.log('[conv] distill saved 0 facts');
      else { this.deps.audit('distill_failed:unparsed'); this.deps.log('[conv] distill parse failed 0 facts'); }
      return;
    }
    const memories = new AgentMemoryRepository(this.deps.pool, {
      ...(this.deps.embedder ? { embedder: this.deps.embedder } : {}),
      ...(this.deps.vectorMinMargin ? { vectorMinMargin: this.deps.vectorMinMargin } : {}),
    });
    // The threshold is read at each run end, so a settings change applies without a restart.
    const threshold = await Promise.resolve(this.deps.duplicateThreshold?.()).catch(() => undefined);
    let saved = 0;
    for (const { fact, tags } of facts) {
      try {
        const result = await memories.save({ principalId: run.principalId, scope: run.scope, source: 'session-distill',
          text: [...fact].slice(0, AGENT_MEMORY_LIMITS.memoryChars).join(''),
          tags: tags.map((tag) => [...tag].slice(0, AGENT_MEMORY_LIMITS.tagChars).join('')).slice(0, AGENT_MEMORY_LIMITS.tags),
          ...(threshold === undefined ? {} : { duplicateThreshold: threshold }) });
        if (!result.duplicate) saved += 1;
      } catch { this.deps.audit('distill_save_failed'); }
    }
    this.deps.log(`[conv] distill saved ${saved} of ${facts.length} facts`);
  }
}
