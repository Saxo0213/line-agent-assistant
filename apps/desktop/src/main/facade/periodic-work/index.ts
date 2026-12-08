import type { Pool } from 'pg';
import { AgentMemoryRepository, AgentSkillRepository, type TodoRepository } from '@line-agent/database';
import type { LocalMemoryEmbedder } from '../../memory-embedder.js';
import { createPeriodicTask } from '../../services/conversation/periodic-task.js';
import { settleConversationTurns, type ConversationRuntimePortDeps } from '../../services/conversation/conversation-runtime-port.js';

export interface TodoPurgeDeps {
  todoRepository: Pick<TodoRepository, 'purgeClosed'>;
}

/** Purges the closed todos now and then every day. The caller registers `stopTodoPurge` with the startup cleanup and calls it in shutdown(). */
export function createTodoPurge(deps: TodoPurgeDeps): { stopTodoPurge: () => void } {
  const { todoRepository } = deps;
  const purgeTodos = () => { void todoRepository.purgeClosed().catch(() => undefined); };
  purgeTodos();
  const todoPurgeTimer = setInterval(purgeTodos, 24 * 3_600_000);
  todoPurgeTimer.unref();
  return { stopTodoPurge: () => clearInterval(todoPurgeTimer) };
}

export interface PeriodicWorkDeps {
  options: { pool: Pool };
  conversationPortDeps: ConversationRuntimePortDeps;
  memoryEmbedder: LocalMemoryEmbedder | undefined;
  isClosing: () => boolean;
}

/**
 * Owns the periodic work that uses the database pool: the conversation settle, the skill tidy and the memory backfill.
 * The caller starts it after the restart gate is open (`startConversationSettle`, `skillTidyTask.start`, `memoryBackfillTask.start`)
 * and registers `stopPeriodicWork` with the startup cleanup and the shutdown list.
 */
export function createPeriodicWork(deps: PeriodicWorkDeps) {
  const { options, conversationPortDeps, memoryEmbedder } = deps;
  // The periodic settle (restart: false) starts only after the restart gate is open. One run at a time: a tick skips while the run before it
  // is not finished. A failure is logged and the interval goes on.
  const CONVERSATION_SETTLE_INTERVAL_MS = 60_000;
  let conversationSettleRunning = false;
  /** The settle run in progress. It never rejects. stopPeriodicWork awaits it. */
  let conversationSettleRun: Promise<void> | undefined;
  let conversationSettleTimer: ReturnType<typeof setInterval> | undefined;
  /** True after stopPeriodicWork: the restart gate may open late, and it must not start the periodic work again. */
  let periodicWorkStopped = false;
  function runConversationSettle(): Promise<void> {
    if (deps.isClosing() ||conversationSettleRunning) return Promise.resolve();
    conversationSettleRunning = true;
    const run = (async () => {
      try { await settleConversationTurns(conversationPortDeps, { restart: false }); } catch (error) {
        console.warn(`[conv] settle failed ${error instanceof Error ? error.name : 'error'}`);
      } finally { conversationSettleRunning = false; conversationSettleRun = undefined; }
    })();
    conversationSettleRun = run;
    return run;
  }
  const startConversationSettle = (): void => {
    conversationSettleTimer = setInterval(() => { void runConversationSettle(); }, CONVERSATION_SETTLE_INTERVAL_MS);
    conversationSettleTimer.unref?.();
  };
  // After the gate is open: the skill tidy (every day). It runs once at the start, one run at a time; a failure is logged and the next tick
  // tries again.
  const skillTidyTask = createPeriodicTask({ name: 'skill tidy', intervalMs: 24 * 3_600_000, run: () => new AgentSkillRepository(options.pool).tidySkills(new Date()),
    isClosing: () => deps.isClosing(), log: (line) => console.warn(line) });
  // The backfill of the memory vectors (every 5 minutes, 50 rows at most per run). It does nothing when the embedder is not ready.
  const memoryBackfillTask = createPeriodicTask({ name: 'memory backfill', intervalMs: 5 * 60_000,
    run: async () => {
      if (!memoryEmbedder) return;
      const result = await new AgentMemoryRepository(options.pool, { embedder: memoryEmbedder }).backfillEmbeddings({ limit: 50 });
      if (!result.ready) return;
      if (result.embedded > 0) console.info(`[memory-embedder] backfill embedded=${result.embedded} remaining=${result.remaining}`);
    },
    isClosing: () => deps.isClosing(), log: (line) => console.warn(line) });
  // The one stop of all periodic work that uses the database pool (settle, skill tidy, memory backfill) and of the memory embedder. It stops
  // every timer, disposes the embedder for good (an open embed call returns null, so a backfill run ends fast), and awaits the run in
  // progress of each task. Both close paths (start-up failure and normal shutdown) await it before the pool closes.
  const stopPeriodicWork = async (): Promise<void> => {
    periodicWorkStopped = true;
    if (conversationSettleTimer) clearInterval(conversationSettleTimer);
    conversationSettleTimer = undefined;
    const ended = [skillTidyTask.stop(), memoryBackfillTask.stop(), conversationSettleRun ?? Promise.resolve()];
    await memoryEmbedder?.dispose();
    await Promise.allSettled(ended);
  };
  return { stopPeriodicWork, isStopped: () => periodicWorkStopped, startConversationSettle, skillTidyTask, memoryBackfillTask };
}
