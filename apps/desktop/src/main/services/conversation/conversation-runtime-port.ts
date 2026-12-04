import type { PoolClient } from 'pg';
import { MCP_OUTSIDE_EFFECT_TOOL_NAMES } from '@line-agent/contracts';
import { activeGeneration, endGeneration, latestGeneration, listUnjudgedBlockers, setMidTurnVerdict, startGeneration } from '@line-agent/database';
import type { ConversationRepository, ConversationSession, ConversationSessionState } from '@line-agent/database';
import type { ConversationTurnsPort } from '../agent-service.js';
import type { TurnEnd } from './conversation-service.js';

type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

/** The job reads that the port needs. AgentRepository fits this type. */
export interface ConversationRuntimeJobs {
  getJob(jobId: string): Promise<{ status: JobStatus } | null>;
  findContinuation(jobId: string): Promise<{ jobId: string; status: JobStatus } | null>;
  /** True when `jobId` is a later job of the continuation chain of `ancestorId` (it continues it, directly or through other jobs). */
  isDescendant(jobId: string, ancestorId: string): Promise<boolean>;
  hasFailoverWait(jobId: string, options: { rateLimit: boolean; windowMs: number }): Promise<boolean>;
  /**
   * The restart rerun (AgentRepository.rerunInterruptedTurnJob): in the caller's transaction, an interrupted Turn job goes back to queued with the
   * same job id when it is rerunnable and was not rerun before. `effectTools` are the tool names that count as an effect outside the job.
   */
  rerunInterruptedTurnJob(client: PoolClient, jobId: string, effectTools: readonly string[]): Promise<boolean>;
  /**
   * The restart continuation (AgentRepository.enqueueRestartContinuation): queues ONE continuation job for an interrupted Turn job that cannot
   * rerun. It runs outside the Session lock (it takes the queue lock of the chat itself). True when a job was queued.
   */
  enqueueRestartContinuation?(jobId: string): Promise<boolean>;
}

/** The part of ConversationService that the port calls. ConversationService fits this type. */
export interface ConversationRuntimeService {
  endTurnInLock(client: PoolClient, session: ConversationSession, jobId: string): Promise<TurnEnd | null>;
  /** Moves a Session out of an open Turn state without a job check (the Session has no active job). Same suspend rule as endTurnInLock. */
  leaveTurnInLock(client: PoolClient, session: ConversationSession): Promise<TurnEnd | null>;
  turnEndCommitted(sessionId: string, next: TurnEnd | null): void;
  /** The steer echo of a running Turn job (ConversationService.absorbSteered): one transaction. */
  absorbSteered(input: { sessionId: string; jobId: string; turnId: string; generationId: string | null; messageIds: readonly string[] }): Promise<string[]>;
  /** Renders the Turn again and stores it as the prompt of the running job (ConversationService.refreshRunningJobPrompt). */
  refreshRunningJobPrompt(client: PoolClient, session: ConversationSession, turnId: string, jobId: string): Promise<{ prompt: string; changed: boolean }>;
}

export interface ConversationRuntimePortDeps {
  repository: ConversationRepository;
  service: ConversationRuntimeService;
  /** Needed by `ended` (the check that no failover work waits) and by settleConversationTurns. */
  jobs: ConversationRuntimeJobs;
  /** True while the automatic failover is on: then a rate-limit failure keeps its Turn open until the retry timer ran or expired. */
  failoverEnabled?: () => Promise<boolean>;
  /** True while a pump of this process holds the job (AgentService.isJobActive). The periodic settle never ends the Turn of such a job. */
  isJobActive?: (jobId: string) => boolean;
  /**
   * Called once after the commit that ended a Turn (from `ended` and from settleConversationTurns). The facade wakes the tasks of the Turn here.
   * The Session is already moved. A throw is logged and changes nothing.
   */
  onTurnEnded?(turn: EndedTurn): void | Promise<void>;
  /** One `[conv]` line per event. It has no message text, no MID and no chat id. */
  log?(line: string): void;
  /** The Interrupt Controller (its `onMessage` entry): called after a generation starts when the Session has messages that no judgment saw. */
  interrupt?: { onMessage(sessionId: string): void };
}

/** Starts the judgment of the waiting messages of a Session. It never throws. */
function notifyPending(deps: ConversationRuntimePortDeps, sessionId: string): void {
  try { deps.interrupt?.onMessage(sessionId); } catch (error) { deps.log?.(`interrupt notify failed session=${sessionId.slice(0, 8)} ${error instanceof Error ? error.name : 'error'}`); }
}

/** The Turn that ended: the last job of the Turn and its final status. */
export interface EndedTurn { sessionId: string; turnId: string; jobId: string; accountId: string; chatId: string; status: 'completed' | 'failed' | 'cancelled' | 'interrupted' }

/** The final status of a job for the wake of the tasks. A job without a row, or one that is not final, counts as failed. */
function endedStatus(status: JobStatus | undefined, fallback: 'completed' | 'failed'): EndedTurn['status'] {
  return status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'interrupted' ? status : fallback;
}

/** Runs the onTurnEnded hook. A failure is one log line (no text, no MID). */
async function notifyEnded(deps: ConversationRuntimePortDeps, turn: EndedTurn): Promise<void> {
  if (!deps.onTurnEnded) return;
  try { await deps.onTurnEnded(turn); } catch (error) {
    deps.log?.(`[conv] onTurnEnded failed session=${short(turn.sessionId)} ${error instanceof Error ? error.name : 'error'}`);
  }
}

/**
 * How long failover work keeps a Turn open after its last change: the rate-limit retry timer (3 min) plus a margin.
 * A pending row or a rate-limit failure older than this has expired and the Turn ends.
 */
export const FAILOVER_WAIT_WINDOW_MS = 5 * 60_000;

const OPEN_TURN_STATES: readonly ConversationSessionState[] = ['queued', 'processing', 'responding', 'interrupting'];
const short = (sessionId: string): string => sessionId.slice(0, 8);

/** True while a job continues the job (queued or running) or failover work waits for it. The state is read from the database. */
async function hasOpenWork(deps: ConversationRuntimePortDeps, jobId: string): Promise<boolean> {
  if (await deps.jobs.findContinuation(jobId)) return true;
  const rateLimit = deps.failoverEnabled ? await deps.failoverEnabled().catch(() => false) : false;
  return deps.jobs.hasFailoverWait(jobId, { rateLimit, windowMs: FAILOVER_WAIT_WINDOW_MS });
}

/**
 * Ends the Turn in one transaction under the Session lock: the check that the job is the last work of the Turn, the event, and the
 * change of the Session (ConversationService.endTurnInLock). The judge starts after the commit. Returns true when the Turn ended.
 */
async function finishTurn(deps: ConversationRuntimePortDeps, input: { sessionId: string; turnId: string; jobId: string; status: JobStatus | undefined }): Promise<boolean> {
  const { repository, service } = deps;
  const next = await repository.withSessionLock(input.sessionId, async (client, session): Promise<TurnEnd | { detached: { accountId: string; chatId: string } } | null> => {
    // A `/stop` or a UI stop of a QUEUED Turn detached the Turn in its own transaction (the Session is idle, no active Turn). The late callback of the
    // cancelled job changes no Session state. It writes the end event once and tells the caller to wake the tasks of the Turn (as an ended Turn does).
    if (input.status === 'cancelled' && session.activeJobId !== input.jobId && session.activeTurnId !== input.turnId
      && await repository.eventExists(`RESPONSE_CANCELLED:${session.sessionId}:${input.jobId}:stop`, client)) {
      const written = await repository.appendEvent(client, { sessionId: session.sessionId, type: 'RESPONSE_CANCELLED', payload: { turnId: input.turnId, status: 'cancelled' },
        idempotencyKey: `RESPONSE_CANCELLED:${session.sessionId}:${input.jobId}`, jobId: input.jobId });
      return written ? { detached: { accountId: session.accountId, chatId: session.chatId } } : null;
    }
    if (session.closedAt !== null || session.activeTurnId !== input.turnId || !OPEN_TURN_STATES.includes(session.state)) return null;
    // The job that ends is the active job, or a newer job of the same chain (a continuation that never started). A job that is older than
    // the active job never ends the Turn and never becomes the active job again.
    if (session.activeJobId !== input.jobId && !(session.activeJobId && await deps.jobs.isDescendant(input.jobId, session.activeJobId))) return null;
    if (await hasOpenWork(deps, input.jobId)) return null;
    if (session.activeJobId !== input.jobId) await repository.setState(client, input.sessionId, session.state, input.jobId);
    return endLocked(deps, client, { ...session, activeJobId: input.jobId }, input.status);
  });
  if (!next) return false;
  if ('detached' in next) {
    await notifyEnded(deps, { sessionId: input.sessionId, turnId: input.turnId, jobId: input.jobId, accountId: next.detached.accountId, chatId: next.detached.chatId, status: 'cancelled' });
    return true;
  }
  // The log line of the end event comes from ConversationRepository.appendEvent.
  service.turnEndCommitted(input.sessionId, next);
  await notifyEnded(deps, { sessionId: input.sessionId, turnId: input.turnId, jobId: input.jobId, accountId: next.key.accountId, chatId: next.key.chatId,
    status: endedStatus(input.status, 'completed') });
  return true;
}

/** Writes the end event and ends the Turn in the caller's locked transaction. `session.activeJobId` is the job that ends. */
async function endLocked(deps: ConversationRuntimePortDeps, client: PoolClient, session: ConversationSession, status: JobStatus | undefined): Promise<TurnEnd | null> {
  const type = status === 'cancelled' ? 'RESPONSE_CANCELLED' : 'RESPONSE_COMPLETED';
  await deps.repository.appendEvent(client, { sessionId: session.sessionId, type, payload: { turnId: session.activeTurnId, status: status ?? 'completed' },
    idempotencyKey: `${type}:${session.sessionId}:${session.activeJobId}`, ...(session.activeJobId ? { jobId: session.activeJobId } : {}) });
  return deps.service.endTurnInLock(client, session, session.activeJobId!);
}

/** The newest job of the chain that starts at the job: follows queued or running continuations. Null when the job has none. */
async function newestContinuation(deps: ConversationRuntimePortDeps, jobId: string): Promise<{ jobId: string; status: JobStatus } | null> {
  let newest: { jobId: string; status: JobStatus } | null = null;
  let current = jobId;
  for (let step = 0; step < 32; step += 1) {
    const child = await deps.jobs.findContinuation(current);
    if (!child) break;
    newest = child;
    current = child.jobId;
  }
  return newest;
}

/**
 * One settle step for one Session, in one transaction under the Session lock. The active job is read again under the lock; when it is not
 * the job that the pass read before the lock, nothing happens (the next pass looks again). Only the active job of the lock is used.
 * Returns the change: `ended` (the Turn ended), `kept` (the Session was set to queued at restart) or null.
 */
async function settleOne(deps: ConversationRuntimePortDeps, expected: { sessionId: string; turnId: string; jobId: string }, options: { restart: boolean; noContinuation?: boolean }):
  Promise<{ ended: TurnEnd | null; changed: boolean; turn?: EndedTurn; needsContinuation?: boolean }> {
  const { repository, jobs } = deps;
  return repository.withSessionLock(expected.sessionId, async (client, session) => {
    const none = { ended: null, changed: false };
    if (session.closedAt !== null || !OPEN_TURN_STATES.includes(session.state) || session.activeTurnId !== expected.turnId) return none;
    const jobId = session.activeJobId;
    if (!jobId || jobId !== expected.jobId) return none;
    // A job that a pump of this process holds is never settled here, also in the restart pass (its pump ends the Turn after the follow-up
    // step). Such a job is not a job of the run before the restart.
    if (deps.isJobActive?.(jobId)) return none;
    const job = await jobs.getJob(jobId);
    if (job && job.status === 'running') return none;
    // While the app runs, an interrupted job keeps its Turn open (the restart decides).
    if (!options.restart && job && job.status === 'interrupted') return none;
    if (job && job.status === 'queued') {
      if (options.restart && session.state !== 'queued') { await repository.setState(client, session.sessionId, 'queued', jobId); return { ended: null, changed: true }; }
      return none;
    }
    const newest = await newestContinuation(deps, jobId);
    if (newest) {
      // The chain goes on. At restart the Session waits for the newest job of the chain; a job is never put back to an older one.
      if (options.restart && (session.state !== 'queued' || session.activeJobId !== newest.jobId)) {
        await repository.setState(client, session.sessionId, 'queued', newest.jobId);
        return { ended: null, changed: true };
      }
      return none;
    }
    if (await hasOpenWork(deps, jobId)) return none;
    // Restart rule (design 14): an interrupted job whose newest generation is `cancelled` (a stop that the Interrupt Controller took) ends the Turn
    // as cancelled, the same end as the `/stop` path (RESPONSE_CANCELLED). It is never rerun.
    if (options.restart && job?.status === 'interrupted' && (await latestGeneration(client, jobId))?.status === 'cancelled') {
      const ended = await endLocked(deps, client, session, 'cancelled');
      return { ended, changed: ended !== null, turn: { sessionId: session.sessionId, turnId: expected.turnId, jobId, accountId: session.accountId, chatId: session.chatId, status: 'cancelled' } };
    }
    // Restart rule (design 12-b): an interrupted job that is rerunnable goes back to queued with the same job id and the same turn_id, and the
    // Session waits in QUEUED. Any other interrupted job ends the Turn below. The queue lock of the chat is held (see withSessionLock below).
    if (options.restart && job?.status === 'interrupted' && await jobs.rerunInterruptedTurnJob(client, jobId, MCP_OUTSIDE_EFFECT_TOOL_NAMES)) {
      await repository.setState(client, session.sessionId, 'queued', jobId);
      return { ended: null, changed: true };
    }
    // An interrupted job that cannot rerun gets one continuation job. It is queued outside this lock (it takes the queue lock of the chat);
    // the caller then settles again with `noContinuation`, which finds the queued job or ends the Turn.
    if (options.restart && !options.noContinuation && job?.status === 'interrupted' && jobs.enqueueRestartContinuation) return { ...none, needsContinuation: true };
    const ended = await endLocked(deps, client, session, job?.status);
    return { ended, changed: ended !== null, turn: { sessionId: session.sessionId, turnId: expected.turnId, jobId, accountId: session.accountId, chatId: session.chatId,
      status: endedStatus(job?.status, 'failed') } };
  // The restart pass takes the queue lock of the chat first (the lock order of the claim: queue lock, Session row, job rows).
  }, { queueLock: options.restart });
}

/**
 * The Session side of a Turn job (the port that AgentService calls). The claim itself moves the Session from queued to processing
 * (AgentRepository.claimNext, in the claim transaction); `claimed` writes RESPONSE_STARTED. `ended` writes RESPONSE_COMPLETED
 * (RESPONSE_CANCELLED for a cancelled job) and ends the Turn, all under the Session lock. A job whose Turn is no longer the active Turn
 * (a late continuation, a retry after its Turn ended) changes no Session state.
 */
export function createConversationTurnsPort(deps: ConversationRuntimePortDeps): Required<ConversationTurnsPort> {
  const { repository } = deps;
  return {
    async claimed(job) {
      const sessionId = await repository.findTurnSessionId(job.turnId);
      if (!sessionId) return null;
      return repository.withSessionLock(sessionId, async (client, session) => {
        if (session.closedAt === null && session.activeTurnId === job.turnId && session.state === 'processing' && session.activeJobId === job.jobId) {
          // The log line of the event comes from ConversationRepository.appendEvent.
          await repository.appendEvent(client, { sessionId, type: 'RESPONSE_STARTED', payload: { turnId: job.turnId },
            idempotencyKey: `RESPONSE_STARTED:${sessionId}:${job.jobId}`, jobId: job.jobId });
        }
        const messages = await repository.listTurnMessages(job.turnId, client);
        return { messageIds: messages.map((message) => message.messageId) };
      });
    },

    async segmentSent(job, segment, meta) {
      const sessionId = await repository.findTurnSessionId(job.turnId);
      if (!sessionId) return;
      await repository.withSessionLock(sessionId, async (client, session) => {
        // Only the active job of the active Turn, while it runs. A Session that stopped, closed or moved on changes nothing.
        if (session.closedAt !== null || session.activeTurnId !== job.turnId || session.activeJobId !== job.jobId) return;
        if (session.state !== 'processing' && session.state !== 'responding') return;
        // The first confirmed segment moves PROCESSING to RESPONDING. Later segments keep RESPONDING.
        if (session.state === 'processing') await repository.setState(client, sessionId, 'responding', job.jobId);
        // Each confirmed segment writes one event (design 01). The payload holds the segment label only: no text, no MID.
        await repository.appendEvent(client, { sessionId, type: 'RESPONSE_STREAMING', payload: { turnId: job.turnId, segment },
          idempotencyKey: `RESPONSE_STREAMING:${sessionId}:${job.jobId}:${segment}`, jobId: job.jobId });
        // A part that adds a related topic (reply_item with initiated: true) writes one AGENT_INITIATED event. No text, no MID.
        if (meta?.initiated && meta.itemSeq !== undefined) {
          await repository.appendEvent(client, { sessionId, type: 'AGENT_INITIATED', payload: { turnId: job.turnId, itemSeq: meta.itemSeq },
            idempotencyKey: `AGENT_INITIATED:${sessionId}:${job.jobId}:${segment}`, jobId: job.jobId });
        }
      });
    },

    async ended(job) {
      const sessionId = await repository.findTurnSessionId(job.turnId);
      if (!sessionId) return;
      await finishTurn(deps, { sessionId, turnId: job.turnId, jobId: job.jobId, status: job.status });
    },

    // One generation per execution of a job. The Session row lock comes first (lock order), then the generation rows.
    async startGeneration(job) {
      const sessionId = await repository.findTurnSessionId(job.turnId);
      if (!sessionId) return null;
      let pending = false;
      const generation = await repository.withSessionLock(sessionId, async (client, session) => {
        if (session.closedAt !== null || session.activeTurnId !== job.turnId) return null;
        // An active generation of this job belongs to a run that a crash cut off (a restart rerun uses the same job id): it ends as failed.
        const stale = await activeGeneration(client, job.jobId);
        if (stale) await endGeneration(client, stale.id, 'failed', 'superseded');
        const messages = await repository.listTurnMessages(job.turnId, client);
        const baseVersion = messages.filter((message) => message.state === 'in_turn').reduce((max, message) => Math.max(max, message.version), 0);
        const started = { id: await startGeneration(client, { sessionId, jobId: job.jobId, turnId: job.turnId, baseVersion }), sessionId };
        pending = (await listUnjudgedBlockers(client, sessionId, baseVersion)).length > 0;
        return started;
      });
      // A message that came before the generation existed was not judged (no active generation): the controller judges it now.
      if (generation && pending) notifyPending(deps, sessionId);
      return generation;
    },

    // The REPLAN generation (same job, same execution). One transaction under the Session lock: Session INTERRUPTING -> PROCESSING, the next
    // generation (base_version = highest in_turn version; the REPLAN messages are in_turn already), the prompt of the job from the Turn, and the
    // tool actions of the job. Null when the Session is not INTERRUPTING for this job any more (a stop, a close): the caller does not run again.
    async replanGeneration(job) {
      const sessionId = await repository.findTurnSessionId(job.turnId);
      if (!sessionId) return null;
      let pending = false;
      const next = await repository.withSessionLock(sessionId, async (client, session) => {
        if (session.closedAt !== null || session.activeTurnId !== job.turnId || session.activeJobId !== job.jobId || session.state !== 'interrupting') return null;
        const stale = await activeGeneration(client, job.jobId);
        if (stale) await endGeneration(client, stale.id, 'failed', 'superseded');
        const messages = await repository.listTurnMessages(job.turnId, client);
        const baseVersion = messages.filter((message) => message.state === 'in_turn').reduce((max, message) => Math.max(max, message.version), 0);
        await repository.setState(client, sessionId, 'processing', job.jobId);
        const generation = { id: await startGeneration(client, { sessionId, jobId: job.jobId, turnId: job.turnId, baseVersion }), sessionId };
        const { prompt } = await deps.service.refreshRunningJobPrompt(client, session, job.turnId, job.jobId);
        const actions = await repository.listJobToolActions(client, job.jobId);
        pending = (await listUnjudgedBlockers(client, sessionId, baseVersion)).length > 0;
        return { generation, turnText: prompt,
          toolActions: actions.map((action) => action.resultCount === null ? action.toolName : `${action.toolName} (${action.resultCount} results)`) };
      });
      // Messages that came while the Session was INTERRUPTING had no active generation: the controller judges them now.
      if (next && pending) notifyPending(deps, sessionId);
      return next;
    },

    async endGeneration(generation, status, endReason) {
      await repository.withSessionLock(generation.sessionId, async (client) => { await endGeneration(client, generation.id, status, endReason); });
    },

    async latestGeneration(jobId) {
      return repository.latestJobGeneration(jobId);
    },

    async steerEchoed(job, generation, messageIds) {
      const sessionId = generation?.sessionId ?? await repository.findTurnSessionId(job.turnId);
      if (!sessionId) return;
      await deps.service.absorbSteered({ sessionId, jobId: job.jobId, turnId: job.turnId, generationId: generation?.id ?? null, messageIds });
    },

    async steerNotEchoed(job, messageIds) {
      const sessionId = await repository.findTurnSessionId(job.turnId);
      if (!sessionId) return;
      await repository.withSessionLock(sessionId, async (client) => { await setMidTurnVerdict(client, sessionId, messageIds, 'queue'); });
    },
  };
}

/**
 * Settles the open Sessions whose active job is final. Run it at app start (`restart: true`) and then now and then (about every minute).
 * - A Session whose job is queued or running keeps its Turn.
 * - A final job with a queued continuation (or the same job queued again) keeps the Turn. At restart the Session is set to queued with
 *   that job as active job. While the app runs, the Session stays as it is.
 * - A final job with failover work that waits (pending row, rate-limit retry) keeps the Turn until the wait ends or expires.
 * - A job that a pump of this process holds keeps the Turn open, also at restart. While the app runs (`restart: false`) an interrupted job
 *   keeps the Turn open too.
 * - At restart an interrupted job with no queued continuation is rerun once when it is rerunnable (AgentRepository.rerunInterruptedTurnJob:
 *   no send attempt, no stored output, no ALLOWED call of a tool in MCP_OUTSIDE_EFFECT_TOOL_NAMES): the same job id and turn_id go back to
 *   queued and the Session waits in QUEUED. Any other interrupted job gets ONE restart continuation job (enqueueRestartContinuation, queued
 *   outside the lock, then the Session waits in QUEUED for it); when none is queued (the job is itself a restart continuation, or a check
 *   failed) the Turn ends.
 * - Any other final job ends the Turn.
 * - A Session that has no active job becomes collecting or idle.
 * Run it after AgentRepository.recoverInterruptedState and PendingTurnRepository.recoverAfterRestart, then run ConversationService.recover().
 * Returns the number of Sessions that changed.
 */
export async function settleConversationTurns(deps: ConversationRuntimePortDeps, options: { restart: boolean }): Promise<number> {
  const { repository } = deps;
  let changed = 0;
  for (const state of OPEN_TURN_STATES) {
    for (const session of await repository.listOpenSessions(state)) {
      if (!session.activeJobId || !session.activeTurnId) {
        const left = await repository.withSessionLock(session.sessionId, async (client, locked) => {
          if (locked.activeJobId !== null) return null;
          return deps.service.leaveTurnInLock(client, locked);
        });
        deps.service.turnEndCommitted(session.sessionId, left);
        changed += 1;
        continue;
      }
      // The job id above was read without the lock. settleOne reads it again under the Session lock and uses only that value.
      const target = { sessionId: session.sessionId, turnId: session.activeTurnId, jobId: session.activeJobId };
      let result = await settleOne(deps, target, options);
      if (result.needsContinuation) {
        try { await deps.jobs.enqueueRestartContinuation!(target.jobId); } catch (error) {
          deps.log?.(`[conv] restart continuation failed session=${short(session.sessionId)} ${error instanceof Error ? error.name : 'error'}`);
        }
        // A queued continuation keeps the Turn (the Session waits in QUEUED); without one the Turn ends.
        result = await settleOne(deps, target, { ...options, noContinuation: true });
      }
      if (result.ended) {
        deps.log?.(`[conv] settle ended session=${short(session.sessionId)}`);
        deps.service.turnEndCommitted(session.sessionId, result.ended);
        if (result.turn) await notifyEnded(deps, result.turn);
      }
      if (result.changed) changed += 1;
    }
  }
  return changed;
}
