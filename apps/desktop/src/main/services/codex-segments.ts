import type { AgentEvent, AgentRunRequest } from '@line-agent/contracts';
import type { ConversationReplyItemsRepository, ReplyItemRow } from '@line-agent/database';
import { closingPrompt, itemPrompt, planInstruction, type SegmentDoneItem } from './conversation/segment-prompt.js';

/**
 * The segment runner of a direct-chat Codex job (spec 14, "Codex 逐段執行"). One job runs as several `codex exec` runs of one thread:
 *   1. plan segment: the normal prompt plus the plan instruction. No reply_plan call: the segment is a normal reply and its `completed` is the job's.
 *   2. item segments: one `codex exec resume <thread>` for each point of the plan, in list order. The Agent answers this point only.
 *   3. closing segment: only when open points remain after the item segments. Its text is the final text of the job.
 * The runner has no import of AgentService. It reads every service through `SegmentRunnerDeps`.
 * Events: the first `started` goes out; the `completed` and the NO_ASSISTANT_TEXT failure of a segment stay inside; the runner gives one `completed`.
 */

type Items = Pick<ConversationReplyItemsRepository, 'nextRunnable' | 'list' | 'dropOpen' | 'scopeJobIds' | 'isContinuation' | 'get'>;

/** The part of ReplyPlanService that the runner uses. */
export interface SegmentPlanPort {
  beginSegmentMode(jobId: string): void;
  closePlanSegment(jobId: string): void;
  setCurrentItem(jobId: string, item: { itemId: string; seq: number } | null): void;
  setClosingSegment(jobId: string): void;
  endSegmentMode(jobId: string): void;
  answerOf(jobId: string, seq: number): string | null;
  /** True when reply_plan was called in this run (the plan was not dropped after that). */
  planCalled(jobId: string): boolean;
}

export interface SegmentRunnerDeps {
  jobId: string;
  /** One provider run (bridge.run with the timeout of one segment). */
  run(request: AgentRunRequest): AsyncIterable<AgentEvent>;
  plan: SegmentPlanPort;
  items: Items;
  /** The full text of the message that a supplement point came from. Null or absent: the prompt has the point text only. */
  sourceMessageText?(jobId: string, messageId: string): Promise<string | null>;
  /** The status of the newest generation of the job, or null. */
  latestGenerationStatus(): Promise<'active' | 'completed' | 'replanned' | 'cancelled' | 'failed' | null>;
  /** The Output Gate wait. It can wait for a judgment that commits a REPLAN or a CANCEL. */
  outputGateCheck?(): Promise<unknown>;
  /** True when the job must not start another segment (a stop, a cancel or the deadline came first). */
  shouldStop(): boolean;
  /**
   * Called before each segment: sets the deadline of the segment. False when the time limit of the whole job is over;
   * the caller then ends the job on its timeout path and the runner ends without an event.
   */
  beforeSegment(): boolean | Promise<boolean>;
  /** Sets the subject (the message that the sends answer) of the job. A message id, or null for the default subject (the first Turn message). */
  setSubject?(messageId: string | null): void | Promise<void>;
  /** A diagnostic of a failure that the runner handles (a database read). */
  report?(error: unknown): void;
}

/**
 * The state of the runner for one job. AgentService owns it (live.segment): the thread id, the intake switch and the lock live as long as the job.
 * `accepting` is true until the runner reads the final list of points. `locked` runs one function at a time: step C uses it to add points.
 */
export class SegmentJobState {
  /** The Codex thread id of this job: set only from a `started` event of a run of this job. Null before that. */
  threadId: string | null = null;
  /** The time (ms) when the running segment started, and the interim count of the run at that time (set by AgentService per segment). */
  segmentStartedAt = 0;
  interimAtSegmentStart = 0;
  /** True until the runner starts its final read of the list. After that, a supplement is too late. */
  accepting = true;
  /** The number of segments that were started in this job (all runs of the runner). */
  segmentsRun = 0;
  /** The full prompt text of the messages that supplements added as points (message id to text, with marker and attachment paths). */
  readonly sourceTexts = new Map<string, string>();
  private tail: Promise<unknown> = Promise.resolve();
  private planSettled = false;
  private planPhase: Promise<boolean>;
  private planResolve!: (planned: boolean) => void;

  constructor() { this.planPhase = this.newPlanPhase(); }

  private newPlanPhase(): Promise<boolean> {
    this.planSettled = false;
    return new Promise<boolean>((resolve) => { this.planResolve = resolve; });
  }

  /** The runner starts a plan segment: a supplement that comes now waits for its end. */
  beginPlanPhase(): void { if (this.planSettled) this.planPhase = this.newPlanPhase(); }

  /** The plan segment ended. `planned`: a plan exists (reply_plan was called, or the job continues points). A normal reply has none. */
  endPlanPhase(planned: boolean): void {
    if (this.planSettled) return;
    this.planSettled = true;
    this.planResolve(planned);
  }

  /** Resolves when the plan segment has ended: true when a plan exists, false for a normal reply. */
  waitPlanPhase(): Promise<boolean> { return this.planPhase; }

  /** Runs `work` after the earlier calls finished. A throw of an earlier call does not stop the chain. */
  locked<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work);
    this.tail = next.catch(() => undefined);
    return next;
  }

  /** The state for a new thread (a self-heal): the next run starts again at the plan segment. */
  reset(): void {
    this.threadId = null;
    this.accepting = true;
    this.segmentsRun = 0;
    this.endPlanPhase(false);
    this.planPhase = this.newPlanPhase();
  }
}

/** The points of the job and of the job that it continues, for `scopeJobIds`. The oldest job comes first. */
const oldestFirst = (scope: readonly string[]): string[] => [...scope].reverse();

type FailedEvent = Extract<AgentEvent, { type: 'failed' }>;
type CompletedEvent = Extract<AgentEvent, { type: 'completed' }>;
type Outcome = { end: true } | { end: false; completed: CompletedEvent | null; noText: FailedEvent | null };
type SegmentKind = 'plan' | 'item' | 'closing';

export async function* runSegments(deps: SegmentRunnerDeps, state: SegmentJobState, request: AgentRunRequest): AsyncGenerator<AgentEvent> {
  const { jobId, plan } = deps;
  const tried = new Set<string>();
  let startedSent = false;
  let firstOfRun = true;
  const report = (error: unknown): void => deps.report?.(error);

  /** Drops the open points of the job and of the job that it continues (a stop ends the job: no point stays open). */
  const dropAllOpen = async (): Promise<void> => {
    try { for (const id of await deps.items.scopeJobIds(jobId)) await deps.items.dropOpen(id); } catch (error) { report(error); }
  };

  /** `go`: run the segment. `stop`: end without an event. `interrupted`: the generation is not active, the runner gave the event. */
  const preflight = async (): Promise<'go' | 'stop' | AgentEvent> => {
    if (deps.shouldStop()) return 'stop';
    if (!(await deps.beforeSegment())) return 'stop';
    try { await deps.outputGateCheck?.(); } catch (error) { report(error); }
    const status = await deps.latestGenerationStatus().catch((error: unknown) => { report(error); return null; });
    if (status === 'replanned') return { type: 'interrupted' };
    if (status === 'cancelled') {
      await dropAllOpen();
      return { type: 'interrupted' };
    }
    return 'go';
  };

  async function* runOne(kind: SegmentKind, prompt: string): AsyncGenerator<AgentEvent, Outcome> {
    state.segmentsRun += 1;
    // The thread of this job (from a `started` event of its runs). Only the plan segment or the first segment of the run may resume the stored
    // thread of the chat (the old resume check validates it); a later segment needs the thread of this job.
    const resumeSessionId = state.threadId ?? (kind === 'plan' || firstOfRun ? request.resumeSessionId : undefined);
    // The plan segment carries the Turn images (as on the old path). Another segment carries them only when it has no resume id (a fresh thread).
    const { imagePaths: _images, resumeSessionId: _resume, ...base } = request;
    void _resume;
    const segmentRequest: AgentRunRequest = { ...base, prompt,
      ...((kind === 'plan' || !resumeSessionId) && _images ? { imagePaths: _images } : {}),
      ...(resumeSessionId ? { resumeSessionId } : {}) };
    if (kind !== 'plan' && !resumeSessionId && !firstOfRun) {
      yield { type: 'failed', code: 'SEGMENT_THREAD_MISSING', message: 'The Codex thread of the job is unknown, so the next segment cannot resume it.', retryable: false };
      return { end: true };
    }
    let completed: CompletedEvent | null = null;
    let noText: FailedEvent | null = null;
    for await (const event of deps.run(segmentRequest)) {
      switch (event.type) {
        case 'started':
          if (state.threadId === null) state.threadId = event.externalSessionId;
          if (!startedSent) { startedSent = true; yield event; }
          break;
        case 'completed': completed = event; break;
        case 'failed':
          if (event.code === 'NO_ASSISTANT_TEXT') { noText = event; break; }
          yield event;
          return { end: true };
        case 'cancelled':
          // A stop (bridge.cancel) ends the job: no point stays open.
          await dropAllOpen();
          yield event;
          return { end: true };
        case 'interrupted':
          yield event;
          return { end: true };
        case 'interim_text':
          // Only the plan segment sends text of its steps. A later segment answers through reply_item.
          if (kind === 'plan') yield event;
          break;
        default: yield event;
      }
    }
    return { end: false, completed, noText };
  }

  /** The next point to run: the oldest job first, the lowest seq first. A point that was tried and is still open is skipped; the next runnable point goes on. */
  const findNext = async (): Promise<{ item: ReplyItemRow; dependencyReasons: Array<{ seq: number; status: 'skipped' | 'dropped'; reason: string | null }> } | null> => {
    for (const id of oldestFirst(await deps.items.scopeJobIds(jobId))) {
      const next = await deps.items.nextRunnable(id, [...tried]);
      if (next) return next;
    }
    return null;
  };
  /** The points that the Agent skipped in this run, with the reasons (the closing segment tells them to the person). */
  const skipped: Array<{ itemId: string; seq: number; text: string; reason: string | null }> = [];

  const openItems = async (): Promise<ReplyItemRow[]> =>
    (await deps.items.list(oldestFirst(await deps.items.scopeJobIds(jobId)))).filter((item) => item.status === 'open');

  try {
    plan.beginSegmentMode(jobId);
    // A run after a REPLAN takes supplements again: the previous run closed the intake.
    state.accepting = true;
    // A supplement that comes during the plan segment waits for its end (it joins the plan, or goes to the queue when there is no plan).
    state.beginPlanPhase();
    // Only the first run of the runner can skip the plan segment. After a REPLAN (segments ran already) the plan segment runs again.
    const continuation = state.segmentsRun === 0 && (await deps.items.isContinuation(jobId).catch(() => false))
      && (await openItems().catch(() => [])).length > 0;
    if (continuation) {
      plan.closePlanSegment(jobId);
      state.endPlanPhase(true);
    } else {
      const verdict = await preflight();
      if (verdict === 'stop') return;
      if (verdict !== 'go') { yield verdict; return; }
      const outcome = yield* runOne('plan', `${request.prompt}\n\n${planInstruction()}`);
      firstOfRun = false;
      if (outcome.end) return;
      // Only a reply_plan call of this run makes a plan (the points of a continued job do not).
      const planned = plan.planCalled(jobId);
      if (!planned) {
        // A normal reply: the segment is the whole job.
        state.endPlanPhase(false);
        if (outcome.completed) yield outcome.completed;
        else if (outcome.noText) yield outcome.noText;
        return;
      }
      plan.closePlanSegment(jobId);
      state.endPlanPhase(true);
    }

    // Item segments.
    let promptPrefix = continuation ? `${request.prompt}\n\n` : '';
    for (;;) {
      const verdict = await preflight();
      if (verdict === 'stop') return;
      if (verdict !== 'go') { yield verdict; return; }
      // The lock covers the read and the switch of intake: a supplement that came first is in the list; one that comes later is too late.
      const next = await state.locked(async () => {
        const found = await findNext();
        if (!found) state.accepting = false;
        return found;
      });
      if (!next) break;
      const { item } = next;
      tried.add(item.itemId);
      const own = await deps.items.list([jobId]);
      const doneItems: SegmentDoneItem[] = [];
      for (const row of own) {
        const sent = row.status === 'answered' ? plan.answerOf(jobId, row.seq) : null;
        if (sent !== null) doneItems.push({ seq: row.seq, text: row.text, sentText: sent });
      }
      const sourceText = item.sourceMessageId && deps.sourceMessageText
        ? await deps.sourceMessageText(item.jobId, item.sourceMessageId).catch((error: unknown) => { report(error); return null; }) : null;
      plan.setCurrentItem(jobId, { itemId: item.itemId, seq: item.seq });
      const prompt = promptPrefix + itemPrompt({ item, doneItems,
        dependencyResults: doneItems.filter((done) => item.dependsOn.includes(done.seq)),
        dependencyReasons: next.dependencyReasons, sourceMessageText: sourceText });
      promptPrefix = '';
      // The answer to an absorbed message marks that message (spec 11): the subject is the message of the point during the segment,
      // and the default subject (the first Turn message) after it.
      const marked = !!item.sourceMessageId && !!deps.setSubject;
      if (marked) await deps.setSubject!(item.sourceMessageId);
      let outcome: Outcome;
      try { outcome = yield* runOne('item', prompt); }
      finally { if (marked) await deps.setSubject!(null); }
      firstOfRun = false;
      plan.setCurrentItem(jobId, null);
      if (outcome.end) return;
      // A point that is still open after its segment (no tool call, or a failure that is NO_ASSISTANT_TEXT) is skipped: the other points go on
      // and the closing segment handles it. A point that the Agent skipped is kept with its reason for the closing segment.
      const after = await deps.items.get(item.itemId).catch(() => null);
      if (after?.status === 'skipped') skipped.push({ itemId: after.itemId, seq: after.seq, text: after.text, reason: after.reason });
    }

    // Closing segment: for open points, or for points that were skipped in this run. The intake is closed: the list below is final.
    const open = await openItems();
    let finalText = '';
    let partial = false;
    if (open.length > 0 || skipped.length > 0) {
      const verdict = await preflight();
      if (verdict === 'stop') return;
      if (verdict !== 'go') { yield verdict; return; }
      plan.setClosingSegment(jobId);
      const outcome = yield* runOne('closing', promptPrefix + closingPrompt(open, skipped));
      if (outcome.end) return;
      if (outcome.completed) { finalText = outcome.completed.finalText; partial = outcome.completed.partial === true; }
    }
    yield { type: 'completed', finalText, ...(partial ? { partial: true as const } : {}) };
  } finally {
    // A run that ends before its plan segment ended (a stop, a failure) leaves no plan: a waiting supplement goes to the queue.
    state.endPlanPhase(false);
    plan.endSegmentMode(jobId);
  }
}
