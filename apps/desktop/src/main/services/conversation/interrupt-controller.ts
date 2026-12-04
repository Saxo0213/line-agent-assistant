import type { PoolClient } from 'pg';
import {
  activeGeneration, consumeSuspendRequest, endGeneration, listSentSegments, listUnjudgedBlockers, queueMidTurnMessages, recordMidTurnDecision,
  type ConversationGeneration, type ConversationKey, type ConversationRepository, type ConversationSession,
} from '@line-agent/database';
import { decideMidTurnAction, JEV_MID_TURN_LIST_MAX, type JevMidTurnAction, type JevMidTurnInput, type JevMidTurnMessage, type JevMidTurnResult } from '../jev-mid-turn-judge.js';
import type { TurnInterruptPort } from '../agent-service.js';
import type { TurnMessageContent } from './conversation-service.js';
import { renderTurnPrompt } from './turn-prompt.js';

/**
 * The Agent side of the interrupt actions (design 14a). AgentService implements it.
 * `steer`: writes the new messages into the running turn of the job (only a resident process that has not read the `result` yet).
 * `interrupt`: stops the run of the job; it returns after the run stopped (2 s without `interrupted`: the process is reset).
 * `roomBusy`: true when the job shares its provider session with an Agent room that has a job running.
 */
export type { TurnInterruptPort };

/** The judge of the controller. JevMidTurnJudge fits this type. It never throws. */
export interface MidTurnJudgePort { judge(input: JevMidTurnInput): Promise<JevMidTurnResult> }

export interface InterruptControllerDeps {
  repository: ConversationRepository;
  /** The reply items of the job (ConversationReplyItemsRepository fits this type). */
  replyItems: { list(jobIds: readonly string[]): Promise<ReadonlyArray<{ text: string; status: string }>> };
  /** The stored content of messages (the order of the result does not matter; a missing message is skipped). */
  loadMessages(accountId: string, messageIds: readonly string[]): Promise<TurnMessageContent[]>;
  judge: MidTurnJudgePort;
  port: TurnInterruptPort;
  /**
   * Copies the attachments of the messages of an INSERT batch into the attachment folder of the job (the rule of the Turn prompt) and gives the file
   * paths of each message. `ready: false` (a file is not ready) makes the batch QUEUE. Without this dep, an INSERT writes the markers only.
   */
  prepareAttachments?(input: { jobId: string; accountId: string; chatId: string; messages: ReadonlyArray<{ messageId: string; kind: string }> }):
    Promise<{ ready: true; paths: Map<string, string[]> } | { ready: false }>;
  /**
   * The cancel rule of `/stop` (the `cancelJobs` dep of ConversationService): inside the caller's transaction, after the queue lock and the Session lock,
   * it locks the provider session rows, cancels the jobs of the chat (and the failover work that waits) and returns their ids.
   */
  cancelJobs(client: PoolClient, key: ConversationKey): Promise<string[]>;
  /** One `[conv]` line. It has no message text, no MID and no chat id. */
  log(line: string): void;
  /** The longest time of one judgment. Default 5000 ms. */
  judgeTimeoutMs?: number;
}

export const DEFAULT_INTERRUPT_JUDGE_TIMEOUT_MS = 5000;
/** One drain of a lane stops after this many batches (a guard against a loop that does not end). */
const MAX_BATCHES_PER_DRAIN = 20;
/** One drain stops after this many batches in a row that found their Session or generation changed. */
const MAX_STALE_IN_A_ROW = 3;

interface Lane {
  running: boolean;
  /** A message or a settle request came while the lane ran: the lane reads the Session again before it ends. */
  dirty: boolean;
  /** Set by whenSettled at its limit: the running judgment ends as a timeout and later batches are queued without a judgment. */
  forceQueue: boolean;
  /** Ends the open judgment as a timeout. Null when no judgment is open. */
  endJudgment: (() => void) | null;
  waiters: Array<() => void>;
}

/** What one batch read under the Session lock. */
interface Snapshot {
  session: ConversationSession;
  generation: ConversationGeneration;
  batch: Array<{ messageId: string; version: number }>;
  turnMessages: Array<{ messageId: string; kind: string }>;
  sentSegments: string[];
}

/** Why a batch got no verdict from the judge: `timeout` (5 s or the limit of whenSettled) or `error`. Undefined: the judge answered. */
type Fallback = { code: 'timeout' | 'error' } | undefined;

interface Decision {
  action: JevMidTurnAction;
  result: JevMidTurnResult | null;
  fallback: Fallback;
  /** The end of the 5 s of this judgment (ms). The action transaction drops the judged action after it and writes QUEUE. Undefined: no limit. */
  deadline?: number;
}

const short = (sessionId: string): string => sessionId.slice(0, 8);
const errorName = (error: unknown): string => error instanceof Error ? error.name : 'error';
const isRunningState = (state: string): boolean => state === 'processing' || state === 'responding';

/**
 * Mid-turn messages of a direct-chat Session (design 14, 14a). A message that comes while the Agent works (state processing or responding) is judged
 * together with the messages that came with it, and the judgment gives one action: IGNORE, QUEUE, INSERT (steer), REPLAN or CANCEL.
 *
 * One serialized lane per Session. A batch is the messages after `absorbed_version` of the active generation that are pending and have no verdict.
 * A message that comes during a judgment joins the next batch. A judgment that runs longer than the limit gives QUEUE and its late result is dropped.
 * A Session without an active generation (a legacy job, a job that did not start yet, Codex before segment mode) gives no batch: the messages stay
 * pending and become the next Turn (QUEUE behaviour). The controller never throws to its callers: a failure is logged and gives QUEUE.
 *
 * Every database change of an action is ONE transaction in the global lock order (queue lock, Session row, provider rows, job rows, pending turns).
 * The port is called after the commit.
 */
export class InterruptController {
  private readonly lanes = new Map<string, Lane>();
  private readonly timeoutMs: number;
  private disposed = false;
  /** Port calls after a commit (interrupt, steer and its queue fallback) that are still running. */
  private readonly portCalls = new Set<Promise<void>>();

  constructor(private readonly deps: InterruptControllerDeps) {
    this.timeoutMs = deps.judgeTimeoutMs ?? DEFAULT_INTERRUPT_JUDGE_TIMEOUT_MS;
  }

  /** A message was stored in a Session that is processing or responding. Never throws; the work runs in the lane. */
  onMessage(sessionId: string): void {
    try { this.kick(sessionId); } catch (error) { this.log(`interrupt start failed session=${short(sessionId)} ${errorName(error)}`); }
  }

  /**
   * Completes when the lane of the Session has no open judgment and no unjudged message of the active generation is left (the lane reads the Session
   * once, so a message that arrived while no lane ran is judged first). At `timeoutMs` the open judgment ends as `queue` and all unjudged messages of
   * the Session get `queue` without a judgment; the late result of the judge is dropped. Never rejects.
   */
  whenSettled(sessionId: string, timeoutMs: number): Promise<void> {
    if (this.disposed) return Promise.resolve();
    let lane: Lane;
    try { lane = this.kick(sessionId); } catch (error) {
      this.log(`interrupt settle failed session=${short(sessionId)} ${errorName(error)}`);
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      // Settled (the lane has committed its last action and has nothing to judge) or the limit: the first one completes the promise.
      // At the limit the lane also ends the open judgment and queues the unjudged messages; those writes follow at once and the call does not wait for them.
      const timer = setTimeout(() => { lane.forceQueue = true; lane.endJudgment?.(); resolve(); }, Math.max(0, timeoutMs));
      timer.unref?.();
      lane.waiters.push(() => { clearTimeout(timer); resolve(); });
    });
  }

  /** Runs a port call after a commit without holding the lane. The error is logged. dispose does not wait for it (the call is abandoned). */
  private track(sessionId: string, call: Promise<void>): void {
    const tracked = call.catch((error: unknown) => { this.log(`interrupt port call failed session=${short(sessionId)} ${errorName(error)}`); })
      .finally(() => { this.portCalls.delete(tracked); });
    this.portCalls.add(tracked);
  }

  /** Completes when no port call is running (for tests). */
  async whenPortCallsDone(): Promise<void> {
    while (this.portCalls.size > 0) await Promise.all([...this.portCalls]);
  }

  /** Ends the work: waiters complete, open judgments end, and no new lane starts. */
  dispose(): void {
    this.disposed = true;
    for (const lane of this.lanes.values()) { lane.forceQueue = true; lane.endJudgment?.(); }
  }

  // ---- lane ----

  private kick(sessionId: string): Lane {
    let lane = this.lanes.get(sessionId);
    if (!lane) {
      lane = { running: false, dirty: false, forceQueue: false, endJudgment: null, waiters: [] };
      this.lanes.set(sessionId, lane);
    }
    if (this.disposed) return lane;
    if (lane.running) { lane.dirty = true; return lane; }
    lane.running = true;
    void this.runLane(sessionId, lane);
    return lane;
  }

  private async runLane(sessionId: string, lane: Lane): Promise<void> {
    try {
      do {
        lane.dirty = false;
        await this.drain(sessionId, lane);
      } while (lane.dirty && !this.disposed);
    } catch (error) {
      this.log(`interrupt lane failed session=${short(sessionId)} ${errorName(error)}`);
    } finally {
      lane.running = false;
      lane.forceQueue = false;
      lane.endJudgment = null;
      if (this.lanes.get(sessionId) === lane) this.lanes.delete(sessionId);
      const waiters = lane.waiters.splice(0);
      for (const waiter of waiters) waiter();
    }
  }

  /** Judges batch after batch until the Session has no unjudged message of its active generation. */
  private async drain(sessionId: string, lane: Lane): Promise<void> {
    let stale = 0;
    for (let round = 0; round < MAX_BATCHES_PER_DRAIN && !this.disposed; round += 1) {
      let snapshot: Snapshot | null;
      try { snapshot = await this.snapshot(sessionId); } catch (error) {
        // Nothing is known about the batch. The messages stay as they are; the limit of whenSettled gives them `queue`.
        this.log(`interrupt snapshot failed session=${short(sessionId)} ${errorName(error)}`);
        return;
      }
      if (!snapshot) return;
      const outcome = await this.handleBatch(sessionId, lane, snapshot);
      if (outcome === 'failed') return;
      stale = outcome === 'stale' ? stale + 1 : 0;
      if (stale >= MAX_STALE_IN_A_ROW) return;
    }
  }

  /**
   * The batch of the Session, read under the Session lock. Null when there is nothing to judge: the Session is not processing or responding, it has
   * no active job, the job has no active generation (the controller writes nothing: the messages stay pending), or no unjudged message is left.
   */
  private async snapshot(sessionId: string): Promise<Snapshot | null> {
    return this.deps.repository.withSessionLock(sessionId, async (client, session) => {
      if (session.closedAt !== null || !isRunningState(session.state) || !session.activeJobId || !session.activeTurnId) return null;
      const generation = await activeGeneration(client, session.activeJobId);
      if (!generation) return null;
      const batch = await listUnjudgedBlockers(client, sessionId, generation.absorbedVersion);
      if (batch.length === 0) return null;
      const turnMessages = (await this.deps.repository.listTurnMessages(session.activeTurnId, client)).map((m) => ({ messageId: m.messageId, kind: m.kind }));
      const sentSegments = await listSentSegments(client, generation.jobId, JEV_MID_TURN_LIST_MAX);
      return { session, generation, batch, turnMessages, sentSegments };
    });
  }

  // ---- one batch ----

  private async handleBatch(sessionId: string, lane: Lane, snapshot: Snapshot): Promise<'done' | 'stale' | 'failed'> {
    const ids = snapshot.batch.map((m) => m.messageId);
    const jobId = snapshot.generation.jobId;
    let contents = new Map<string, TurnMessageContent>();
    try {
      contents = await this.loadContents(snapshot, ids);
    } catch (error) {
      this.log(`interrupt load failed session=${short(sessionId)} ${errorName(error)}`);
    }
    let decision: Decision;
    try { decision = await this.decide(lane, snapshot, ids, contents); } catch (error) {
      this.log(`interrupt judge failed session=${short(sessionId)} ${errorName(error)}`);
      decision = { action: 'QUEUE', result: null, fallback: { code: 'error' } };
    }
    try {
      if (decision.action === 'INSERT' && await this.safeRoomBusy(sessionId, jobId)) {
        this.log(`interrupt room busy session=${short(sessionId)}`);
        decision = { ...decision, action: 'QUEUE' };
      }
      // INSERT needs the attachments of the batch as local files (design 14). A file that is not ready makes the batch QUEUE.
      let attachmentPaths = new Map<string, string[]>();
      if (decision.action === 'INSERT' && this.deps.prepareAttachments) {
        const prepared = await this.deps.prepareAttachments({ jobId, accountId: snapshot.session.accountId, chatId: snapshot.session.chatId,
          messages: ids.map((id) => ({ messageId: id, kind: contents.get(id)?.kind ?? 'text' })) }).catch((error: unknown): { ready: false } => {
          this.log(`interrupt attachments failed session=${short(sessionId)} ${errorName(error)}`);
          return { ready: false };
        });
        if (prepared.ready) attachmentPaths = prepared.paths;
        else {
          this.log(`interrupt attachments not ready session=${short(sessionId)}`);
          decision = { ...decision, action: 'QUEUE' };
        }
      }
      return await this.act(sessionId, snapshot, ids, contents, decision, lane, attachmentPaths);
    } catch (error) {
      this.log(`interrupt action failed session=${short(sessionId)} action=${decision.action} ${errorName(error)}`);
      // A failed action gives QUEUE. A failure of this write is logged; the limit of whenSettled gives the messages `queue`.
      try { await this.queueOnly(sessionId, snapshot, ids); return 'done'; } catch (second) {
        this.log(`interrupt queue failed session=${short(sessionId)} ${errorName(second)}`);
        return 'failed';
      }
    }
  }

  private async safeRoomBusy(sessionId: string, jobId: string): Promise<boolean> {
    try { return await this.deps.port.roomBusy(jobId); } catch (error) {
      // An unknown room state gives QUEUE: the message waits for the next Turn.
      this.log(`interrupt roomBusy failed session=${short(sessionId)} ${errorName(error)}`);
      return true;
    }
  }

  /** The stored content of the newest Turn messages and of the batch. */
  private async loadContents(snapshot: Snapshot, ids: readonly string[]): Promise<Map<string, TurnMessageContent>> {
    const turnIds = snapshot.turnMessages.slice(-JEV_MID_TURN_LIST_MAX).map((m) => m.messageId);
    const loaded = await this.deps.loadMessages(snapshot.session.accountId, [...new Set([...turnIds, ...ids])]);
    return new Map(loaded.map((content) => [content.messageId, content]));
  }

  /** The judge input as design 14 defines it, the judgment under the limit, and the action of decideMidTurnAction. */
  private async decide(lane: Lane, snapshot: Snapshot, ids: readonly string[], contents: Map<string, TurnMessageContent>): Promise<Decision> {
    if (lane.forceQueue || this.disposed) return { action: 'QUEUE', result: null, fallback: { code: 'timeout' } };
    const view = (messageId: string, kind: string): JevMidTurnMessage => {
      const content = contents.get(messageId);
      return { kind, text: renderTurnPrompt([{ kind, text: content?.text ?? null, attachmentName: content?.attachmentName ?? null }]) };
    };
    const items = await this.deps.replyItems.list([snapshot.generation.jobId]);
    const kindOf = (messageId: string): string => contents.get(messageId)?.kind ?? 'text';
    const input: Omit<JevMidTurnInput, 'signal'> = {
      turnMessages: snapshot.turnMessages.slice(-JEV_MID_TURN_LIST_MAX).map((m) => view(m.messageId, m.kind)),
      planItems: items.map((item) => ({ text: item.text, status: item.status })),
      sentSegments: snapshot.sentSegments,
      newMessages: ids.map((id) => view(id, kindOf(id))),
    };
    if (lane.forceQueue) return { action: 'QUEUE', result: null, fallback: { code: 'timeout' } };
    const deadline = Date.now() + this.timeoutMs;
    const result = await this.judgeWithin(lane, input);
    if (!result) return { action: 'QUEUE', result: null, fallback: { code: 'timeout' } };
    return { action: decideMidTurnAction(result), result, fallback: undefined, deadline };
  }

  /** The judge call under the limit. Null on a timeout: the call is aborted and its late result is never read. */
  private async judgeWithin(lane: Lane, input: Omit<JevMidTurnInput, 'signal'>): Promise<JevMidTurnResult | null> {
    const controller = new AbortController();
    let end: () => void = () => undefined;
    const ended = new Promise<'timeout'>((resolve) => { end = () => resolve('timeout'); });
    const timer = setTimeout(end, this.timeoutMs);
    timer.unref?.();
    lane.endJudgment = end;
    try {
      const call = this.deps.judge.judge({ ...input, signal: controller.signal })
        .catch((): JevMidTurnResult => ({ kind: 'unavailable', code: 'judge_error' }));
      const raced = await Promise.race([call, ended]);
      if (raced === 'timeout') { controller.abort(); return null; }
      return raced;
    } finally {
      clearTimeout(timer);
      lane.endJudgment = null;
    }
  }

  // ---- actions ----

  /** Reads the Session and the generation again under the lock. True when the batch still belongs to the generation that was judged. */
  private async stillCurrent(client: PoolClient, session: ConversationSession, snapshot: Snapshot): Promise<boolean> {
    if (session.closedAt !== null || !isRunningState(session.state) || session.activeJobId !== snapshot.generation.jobId) return false;
    const generation = await activeGeneration(client, snapshot.generation.jobId);
    return generation?.id === snapshot.generation.id;
  }

  private payload(decision: Decision, messageIds: readonly string[]): Record<string, unknown> {
    const verdict = decision.result?.kind === 'verdict' ? decision.result.verdict : decision.fallback ? decision.fallback.code : 'unavailable';
    const probability = decision.result?.kind === 'verdict' ? decision.result.probability : null;
    return { verdict, probability, action: decision.action, messageIds,
      ...(decision.result?.kind === 'unavailable' ? { code: decision.result.code } : {}) };
  }

  private async writeJudged(client: PoolClient, session: ConversationSession, jobId: string, decision: Decision, messageIds: readonly string[]): Promise<void> {
    await this.deps.repository.appendEvent(client, { sessionId: session.sessionId, type: 'MID_TURN_JUDGED', payload: this.payload(decision, messageIds),
      idempotencyKey: `MID_TURN_JUDGED:${session.sessionId}:${messageIds[0]!}`, jobId, messageId: messageIds[0]! });
  }

  private async writeInterrupted(client: PoolClient, session: ConversationSession, jobId: string, action: 'INSERT' | 'REPLAN' | 'CANCEL', messageIds: readonly string[]): Promise<void> {
    await this.deps.repository.appendEvent(client, { sessionId: session.sessionId, type: 'RESPONSE_INTERRUPTED', payload: { action, messageIds },
      idempotencyKey: `RESPONSE_INTERRUPTED:${session.sessionId}:${messageIds[0]!}:${action}`, jobId, messageId: messageIds[0]! });
  }

  /** Runs the action of the decision. Each database change is one transaction; the port runs after the commit. */
  private async act(sessionId: string, snapshot: Snapshot, ids: readonly string[], contents: Map<string, TurnMessageContent>, judged: Decision, lane: Lane | null,
    attachmentPaths: ReadonlyMap<string, readonly string[]> = new Map()): Promise<'done' | 'stale'> {
    const jobId = snapshot.generation.jobId;
    const key: ConversationKey = { accountId: snapshot.session.accountId, chatId: snapshot.session.chatId };
    let decision: Decision = judged;
    // The job ids that the CANCEL cancelled in its transaction (the main job and the worker jobs of the chat).
    let cancelledJobIds: string[] = [];
    const committed = await this.deps.repository.withSessionLock(sessionId, async (client, session): Promise<{ messageIds: string[] } | null> => {
      if (!await this.stillCurrent(client, session, snapshot)) return null;
      // The locks may have taken a long time. A result that comes after the limit of its judgment (the 5 s, or the limit of whenSettled that set forceQueue)
      // is dropped: the messages are QUEUE, whatever the judge said.
      if (decision.action !== 'QUEUE' && lane && (lane.forceQueue || (decision.deadline !== undefined && Date.now() > decision.deadline))) {
        this.log(`interrupt late result dropped session=${short(sessionId)} action=${decision.action}`);
        decision = { action: 'QUEUE', result: null, fallback: { code: 'timeout' } };
      }
      let messageIds: string[];
      switch (decision.action) {
        case 'IGNORE':
          messageIds = await recordMidTurnDecision(client, sessionId, ids, { verdict: 'ack', state: 'ignored' });
          break;
        case 'INSERT':
          // The messages stay pending until the steer echo moves them into the Turn (the pump). Verdict `supplement` keeps them as blockers until then.
          messageIds = await recordMidTurnDecision(client, sessionId, ids, { verdict: 'supplement' });
          break;
        case 'REPLAN':
          messageIds = await recordMidTurnDecision(client, sessionId, ids, { verdict: 'redirect', state: 'in_turn', turnId: session.activeTurnId! });
          if (messageIds.length > 0) {
            await this.deps.repository.setState(client, sessionId, 'interrupting');
            await endGeneration(client, snapshot.generation.id, 'replanned', 'redirect');
          }
          break;
        case 'CANCEL':
          messageIds = await recordMidTurnDecision(client, sessionId, ids, { verdict: 'stop', state: 'ignored' });
          if (messageIds.length > 0) {
            // The one cancel rule of `/stop`: after the queue lock and the Session lock, provider rows, then job rows, then pending turns.
            cancelledJobIds = await this.deps.cancelJobs(client, key);
            await this.deps.repository.setState(client, sessionId, 'interrupting');
            // The person stopped the reply: that is not a YIELD (the same as `/stop`).
            await consumeSuspendRequest(client, sessionId);
            await endGeneration(client, snapshot.generation.id, 'cancelled', 'stop');
          }
          break;
        default:
          messageIds = await queueMidTurnMessages(client, sessionId, ids);
          break;
      }
      if (messageIds.length === 0) return null;
      await this.writeJudged(client, session, jobId, decision, messageIds);
      if (decision.action === 'REPLAN' || decision.action === 'CANCEL') await this.writeInterrupted(client, session, jobId, decision.action, messageIds);
      return { messageIds };
    }, { queueLock: true });
    if (!committed) return 'stale';
    this.log(`interrupt judged session=${short(sessionId)} action=${decision.action} messages=${committed.messageIds.length}`);
    // After the commit: the port.
    // The port call starts after the commit and runs outside the lane: it never holds the waiters of whenSettled or the next judgment
    // (interrupt resolves only after the run stopped, and the run loop that must handle that event can wait in whenSettled).
    // A CANCEL cancelled the worker rows of the chat in the transaction: their processes stop now (a job id that is no worker job changes nothing).
    if (decision.action === 'CANCEL' && cancelledJobIds.length > 0 && this.deps.port.stopWorkers) {
      const stopWorkers = this.deps.port.stopWorkers(cancelledJobIds);
      this.track(sessionId, Promise.resolve(stopWorkers).catch((error: unknown) => this.log(`interrupt workers failed session=${short(sessionId)} ${errorName(error)}`)));
    }
    if (decision.action === 'REPLAN' || decision.action === 'CANCEL') this.track(sessionId, this.interrupt(sessionId, jobId, decision.action));
    else if (decision.action === 'INSERT') this.track(sessionId, this.steer(sessionId, jobId, committed.messageIds, contents, attachmentPaths));
    return 'done';
  }

  private async interrupt(sessionId: string, jobId: string, action: 'REPLAN' | 'CANCEL'): Promise<void> {
    try { await this.deps.port.interrupt(jobId, action); } catch (error) {
      // The Session stays interrupting. The pump and the restart settle end that state.
      this.log(`interrupt port failed session=${short(sessionId)} action=${action} ${errorName(error)}`);
    }
  }

  /** INSERT after the commit: the port writes the messages into the running turn. Anything but `accepted` gives QUEUE. */
  private async steer(sessionId: string, jobId: string, messageIds: readonly string[], contents: Map<string, TurnMessageContent>,
    attachmentPaths: ReadonlyMap<string, readonly string[]>): Promise<void> {
    const text = renderTurnPrompt(messageIds.map((id) => {
      const content = contents.get(id);
      // Each steered message shows its short id, so that reply_item can quote it (replyTo). The copied attachment paths follow the marker.
      return { kind: content?.kind ?? 'text', text: content?.text ?? null, attachmentName: content?.attachmentName ?? null, id, attachmentPaths: attachmentPaths.get(id) ?? [] };
    }));
    let outcome: 'accepted' | 'too_late' | 'unsupported' | 'error';
    try {
      // A segment job (Codex) takes the messages as new points of its plan. Any result but `accepted` gives QUEUE, as for a steer.
      const addItems = this.deps.port.isSegmentJob?.(jobId) ? this.deps.port.addItems : undefined;
      outcome = addItems
        ? await addItems.call(this.deps.port, jobId, messageIds.map((id) => {
          const content = contents.get(id);
          const line = renderTurnPrompt([{ kind: content?.kind ?? 'text', text: content?.text ?? null, attachmentName: content?.attachmentName ?? null, id, attachmentPaths: attachmentPaths.get(id) ?? [] }]);
          return { messageId: id, text: content?.text ?? null, fullText: line };
        }))
        : await this.deps.port.steer(jobId, text, messageIds);
    } catch (error) {
      this.log(`interrupt steer failed session=${short(sessionId)} ${errorName(error)}`);
      outcome = 'error';
    }
    if (outcome === 'accepted') {
      await this.deps.repository.withSessionLock(sessionId, async (client, session) => {
        await this.writeInterrupted(client, session, jobId, 'INSERT', messageIds);
      });
      return;
    }
    this.log(`interrupt steer not accepted session=${short(sessionId)} result=${outcome}`);
    await this.deps.repository.withSessionLock(sessionId, async (client) => { await queueMidTurnMessages(client, sessionId, messageIds); });
  }

  /** The QUEUE write of a batch whose action failed. */
  private async queueOnly(sessionId: string, snapshot: Snapshot, ids: readonly string[]): Promise<void> {
    await this.act(sessionId, snapshot, ids, new Map(), { action: 'QUEUE', result: null, fallback: { code: 'error' } }, null);
  }

  private log(line: string): void {
    try { this.deps.log(`[conv] ${line}`); } catch { /* A diagnostic never changes the controller. */ }
  }
}
