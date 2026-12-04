import { REPLY_PLAN_LIMITS, type AgentEvent, type ReplyItemErrorCode, type ReplyPlanInputItem, type ReplyPlanItem } from '@line-agent/contracts';
import type { ConversationReplyItemsRepository } from '@line-agent/database';
import { SHORT_MESSAGE_ID_LENGTH, shortMessageId } from './conversation/turn-prompt.js';

/**
 * The reply plan of a direct-chat Agent job (phase P1 of the conversation runtime). The Agent lists the points of its reply
 * (reply_plan), sends the answer of each point at once as its own LINE message (reply_item), or gives a reason (reply_item_skip).
 * The service keeps the points in the database and the texts that it sent in memory, for the run of the job.
 * When the job ends, `finish` checks the points: an open point goes into ONE follow-up turn of the same chat.
 */

export type ReplyToolError = { error: { code: ReplyItemErrorCode; message: string } };

/** The part of the service that the MCP tools use. */
export interface McpReplyPlanAccess {
  /** An item is a plain string or an object with `dependsOn` (1-based positions of earlier items in the same list). */
  plan(input: { jobId: string; accountId: string; chatId: string; items: readonly ReplyPlanInputItem[] }): Promise<ReplyPlanItem[]>;
  /** The refusal that reply_plan gets for this job now (segment mode after the plan segment: `plan_closed`), or null. */
  planRefusal?(jobId: string): ReplyToolError | null;
  /** `replyTo`: one message of the Turn (the full id, or the short id that the Turn prompt shows) that the answer quotes. */
  answer(input: { jobId: string; itemId: string; text: string; initiated?: boolean; replyTo?: string }): Promise<{ sent: true } | ReplyToolError>;
  skip(input: { jobId: string; itemId: string; reason: string }): Promise<{ skipped: true } | ReplyToolError>;
}

/** The part of the service that AgentService uses. */
export interface AgentReplyPlanPort {
  /** True when the job has a plan: the Agent called reply_plan in this run, or the job is a follow-up turn with points of the job that it continues. */
  hasPlan(jobId: string): Promise<boolean>;
  /** The texts of the answers that LINE confirmed in this run, in send order. */
  sentTexts(jobId: string): readonly string[];
  /** The number of answers that were sent or may have been sent. A job with such an answer is never replayed. */
  triedCount(jobId: string): Promise<number>;
  /**
   * The check at the end of a completed job. An open point is put into one follow-up turn: `enqueue` queues it and says whether it did.
   * A follow-up turn never makes another one. A point that has no follow-up gets the status carried.
   */
  finish(jobId: string, enqueue: (prompt: string) => Promise<boolean>): Promise<void>;
  /** Drops the run state of the job. */
  discard(jobId: string): void;
  /**
   * A REPLAN replaces the plan: the open points of the job become dropped and the job has no plan until reply_plan is called again.
   * Without it a replan leaves the points as they are.
   */
  dropOpenPoints?(jobId: string): Promise<number>;
  /** The texts of the points of this job that have an answer, in list order. */
  answeredPoints?(jobId: string): Promise<string[]>;
  /** Segment mode (the runner of codex-segments.ts). Without them the job runs without segments. */
  beginSegmentMode?(jobId: string): void;
  closePlanSegment?(jobId: string): void;
  setCurrentItem?(jobId: string, item: { itemId: string; seq: number } | null): void;
  setClosingSegment?(jobId: string): void;
  endSegmentMode?(jobId: string): void;
  answerOf?(jobId: string, seq: number): string | null;
  /** Segment mode: the seq of the running item segment, or null. */
  currentItemSeq?(jobId: string): number | null;
  /** Segment mode: true after the plan segment ended. */
  planClosed?(jobId: string): boolean;
  /** Segment mode: true when reply_plan was called in the current run of the runner. */
  planCalled?(jobId: string): boolean;
  /** Segment mode: the phase of the running segment and its point. */
  segmentInfo?(jobId: string): { phase: 'plan' | 'item' | 'closing' | 'between'; itemId: string | null } | null;
  /** Segment mode: adds a point for each message (the supplement). */
  addItemsFromMessages?(jobId: string, messages: ReadonlyArray<{ messageId: string; text: string | null }>, chat?: { accountId: string; chatId: string }): Promise<ReplyPlanItem[]>;
}

export interface ReplyPlanServiceDeps {
  items: Pick<ConversationReplyItemsRepository, 'scopeJobIds' | 'isContinuation' | 'replacePlan' | 'get' | 'list' | 'markSendTried'
    | 'markDropped' | 'markAnswered' | 'markSkipped' | 'markCarried' | 'countSendTried' | 'dropOpen' | 'appendItems'>;
  getJob(jobId: string): Promise<{ status: string } | null>;
  /** DeliveryService.sendInterimOutcome: true only when LINE confirmed the send; false when the job does not run; `dropped` when the Output Gate refused the text. */
  sendInterim(jobId: string, text: string, firstOfRun: boolean, subjectMessageId?: string): Promise<boolean | 'dropped'>;
  /** The messages of the Turn of the job (same account and chat), oldest first. Without it a `replyTo` value is refused. */
  turnMessageIds?(jobId: string): Promise<string[]>;
  appendEvent(jobId: string, event: AgentEvent): Promise<void>;
  /** Called after LINE confirmed the answer of one point. `segment` labels it (no text). The Session moves to RESPONDING at the first one. */
  segmentSent?(jobId: string, segment: string, meta?: { initiated?: boolean; itemSeq?: number }): Promise<void>;
  /** A diagnostic of a failure that the tool does not report to the Agent. */
  report?(error: unknown, jobId: string): void;
  /** The log line writer. Default console.info. A line never has message text, a MID or a chat id. */
  log?(line: string): void;
}

/** Segment mode of a job: the plan segment may call reply_plan; an item segment may answer only its current point. */
interface SegmentState { planClosed: boolean; currentItemId: string | null; currentSeq: number | null; closing: boolean }
interface RunState { planned: boolean; sent: string[]; sending: Set<string>; segment: SegmentState | null; answers: Map<number, string> }

/** The text of a point that a supplement message adds when the message has no text (an attachment only). */
export const ATTACHMENT_ONLY_ITEM_TEXT = '[附件]';

const short = (jobId: string): string => jobId.slice(0, 8);
export function followUpPrompt(open: ReadonlyArray<{ itemId: string; text: string }>): string {
  const lines = open.map((item, index) => `${index + 1}. ${item.text} (itemId: ${item.itemId})`).join(' ');
  return `[LINEJS: these points of your list have no answer: ${lines} Answer each with reply_item, or call reply_item_skip with the reason.]`;
}

export class ReplyPlanService implements McpReplyPlanAccess, AgentReplyPlanPort {
  private readonly runs = new Map<string, RunState>();

  constructor(private readonly deps: ReplyPlanServiceDeps) {}

  private state(jobId: string): RunState {
    let run = this.runs.get(jobId);
    if (!run) { run = { planned: false, sent: [], sending: new Set(), segment: null, answers: new Map() }; this.runs.set(jobId, run); }
    return run;
  }

  /** Starts segment mode for the job. The plan segment is open: reply_plan is allowed, no point is current. */
  beginSegmentMode(jobId: string): void {
    const run = this.state(jobId);
    run.segment = { planClosed: false, currentItemId: null, currentSeq: null, closing: false };
    // `planned` means: reply_plan was called in this run of the runner (a continuation job with points of its origin has none yet).
    run.planned = false;
  }

  /** True when reply_plan was called in the current run of the runner (the plan was not dropped after that). */
  planCalled(jobId: string): boolean { return this.runs.get(jobId)?.planned === true; }

  /** The running segment of a segment job: its phase and, for an item segment, the point. Null when the job is not in segment mode. */
  segmentInfo(jobId: string): { phase: 'plan' | 'item' | 'closing' | 'between'; itemId: string | null } | null {
    const segment = this.runs.get(jobId)?.segment;
    if (!segment) return null;
    if (!segment.planClosed) return { phase: 'plan', itemId: null };
    if (segment.closing) return { phase: 'closing', itemId: null };
    return segment.currentItemId ? { phase: 'item', itemId: segment.currentItemId } : { phase: 'between', itemId: null };
  }

  /** Ends the plan segment. After it, reply_plan gives `plan_closed`. A job without a plan segment (a continuation job) calls it at once. */
  closePlanSegment(jobId: string): void {
    const segment = this.state(jobId).segment;
    if (segment) segment.planClosed = true;
  }

  /** Sets the point of the running item segment (null between segments). Only this point accepts reply_item and reply_item_skip. */
  setCurrentItem(jobId: string, item: { itemId: string; seq: number } | null): void {
    const segment = this.state(jobId).segment;
    if (!segment) return;
    segment.currentItemId = item?.itemId ?? null;
    segment.currentSeq = item?.seq ?? null;
    segment.closing = false;
  }

  /** Starts the closing segment: every open point of the job accepts reply_item and reply_item_skip. */
  setClosingSegment(jobId: string): void {
    const segment = this.state(jobId).segment;
    if (!segment) return;
    segment.currentItemId = null;
    segment.currentSeq = null;
    segment.closing = true;
  }

  /** True after the plan segment ended (segment mode). */
  planClosed(jobId: string): boolean { return this.runs.get(jobId)?.segment?.planClosed === true; }

  /** The seq of the current point of the job, or null (no segment mode, or no running item segment). */
  currentItemSeq(jobId: string): number | null { return this.runs.get(jobId)?.segment?.currentSeq ?? null; }

  /** True while the job is in segment mode. */
  isSegmentMode(jobId: string): boolean { return !!this.runs.get(jobId)?.segment; }

  /** Ends segment mode for the job. The tools work as before. */
  endSegmentMode(jobId: string): void {
    const run = this.runs.get(jobId);
    if (run) { run.segment = null; }
  }

  /** The text that LINE confirmed for the answered point `seq` of this job in this run, or null. */
  answerOf(jobId: string, seq: number): string | null { return this.runs.get(jobId)?.answers.get(seq) ?? null; }

  /**
   * Adds the messages of a supplement to the plan as new points (after the last point; the 8-point cap of reply_plan does not apply).
   * The text of a point is the first 80 characters of the message text, or ATTACHMENT_ONLY_ITEM_TEXT for a message without text.
   * `chat` is needed only when the job has no point yet. Returns the new points.
   */
  async addItemsFromMessages(
    jobId: string,
    messages: ReadonlyArray<{ messageId: string; text: string | null }>,
    chat?: { accountId: string; chatId: string },
  ): Promise<ReplyPlanItem[]> {
    if (messages.length === 0) return [];
    const existing = await this.deps.items.list([jobId]);
    const target = chat ?? (existing[0] ? { accountId: existing[0].accountId, chatId: existing[0].chatId } : null);
    if (!target) throw new RangeError('The job has no point and no chat was given.');
    const before = new Set(existing.map((row) => row.seq));
    const rows = await this.deps.items.appendItems({
      jobId, accountId: target.accountId, chatId: target.chatId,
      items: messages.map((message) => {
        const text = Array.from((message.text ?? '').trim()).slice(0, REPLY_PLAN_LIMITS.itemChars).join('');
        return { text: text || ATTACHMENT_ONLY_ITEM_TEXT, sourceMessageId: message.messageId };
      }),
    });
    const added = rows.filter((row) => !before.has(row.seq));
    this.log(`[conv] plan appended job=${short(jobId)} items=${added.length}`);
    return added.map((row) => ({ itemId: row.itemId, seq: row.seq, text: row.text, status: row.status }));
  }

  planRefusal(jobId: string): ReplyToolError | null {
    return this.runs.get(jobId)?.segment?.planClosed
      ? { error: { code: 'plan_closed', message: 'reply_plan is available only in the plan segment.' } }
      : null;
  }

  /** The refusal for a point that is not the current point of the job in segment mode, or null. */
  private notCurrent(jobId: string, item: { itemId: string; seq: number }): ReplyToolError | null {
    const segment = this.runs.get(jobId)?.segment;
    if (!segment || segment.closing || segment.currentItemId === item.itemId) return null;
    return this.fail(jobId, item.seq, 'not_current_item', segment.currentSeq === null
      ? 'No point is current now. Do not call reply_item or reply_item_skip.'
      : `Answer only the current point (seq ${segment.currentSeq}).`);
  }

  private log(line: string): void { (this.deps.log ?? ((text: string) => console.info(text)))(line); }

  async plan(input: { jobId: string; accountId: string; chatId: string; items: readonly ReplyPlanInputItem[] }): Promise<ReplyPlanItem[]> {
    // The MCP tool checks planRefusal first and gives the Agent the code. This throw is the last guard for any other caller.
    if (this.planRefusal(input.jobId)) throw new Error('plan_closed: reply_plan is available only in the plan segment.');
    const rows = await this.deps.items.replacePlan({
      jobId: input.jobId, accountId: input.accountId, chatId: input.chatId,
      texts: input.items.map((item) => typeof item === 'string' ? item : item.text),
      dependsOn: input.items.map((item) => typeof item === 'string' ? undefined : item.dependsOn),
    });
    this.state(input.jobId).planned = true;
    this.log(`[conv] plan job=${short(input.jobId)} items=${input.items.length}`);
    return rows.map((row) => ({ itemId: row.itemId, seq: row.seq, text: row.text, status: row.status }));
  }

  async answer(input: { jobId: string; itemId: string; text: string; initiated?: boolean; replyTo?: string }): Promise<{ sent: true } | ReplyToolError> {
    const { jobId, itemId, text } = input;
    const job = await this.deps.getJob(jobId);
    if (!job || job.status !== 'running') return this.fail(jobId, 0, 'job_not_running', 'The job does not run.');
    // The quoted message must be a message of the Turn of this job. An unknown value is an error for the Agent; nothing is sent.
    let subject: string | undefined;
    if (input.replyTo !== undefined) {
      const known = await this.deps.turnMessageIds?.(jobId).catch(() => [] as string[]) ?? [];
      const wanted = input.replyTo.trim().replace(/^\[?#/, '').replace(/\]$/, '');
      const exact = known.find((id) => id === wanted);
      const matches = exact ? [exact] : known.filter((id) => wanted.length >= SHORT_MESSAGE_ID_LENGTH && shortMessageId(id) === wanted);
      if (matches.length !== 1) {
        return this.fail(jobId, 0, 'invalid_argument', matches.length > 1
          ? 'replyTo matches more than one message of this Turn. Use the full message id.'
          : 'replyTo is not a message of this Turn. Use an id shown as [#id] in the Turn text.');
      }
      subject = matches[0];
    }
    const item = await this.deps.items.get(itemId);
    const scope = item ? await this.deps.items.scopeJobIds(jobId) : [];
    if (!item || !scope.includes(item.jobId)) return this.fail(jobId, 0, 'item_not_found', 'The point does not exist in the plan of this job.');
    const notCurrent = this.notCurrent(jobId, item);
    if (notCurrent) return notCurrent;
    if (item.status !== 'open') return this.fail(jobId, item.seq, 'item_not_open', `The point has the status ${item.status}.`);
    // The closing segment answers a supplement point to the message of that point when the Agent names no other message.
    if (subject === undefined && this.runs.get(jobId)?.segment?.closing && item.sourceMessageId) subject = item.sourceMessageId;
    const run = this.state(jobId);
    if (run.sending.has(itemId)) return this.fail(jobId, item.seq, 'item_not_open', 'The answer of this point is in the send.');
    run.sending.add(itemId);
    try {
      // The marker is set before the send: a send that LINE did not confirm may still have reached the chat.
      if (!await this.deps.items.markSendTried(itemId)) return this.fail(jobId, item.seq, 'item_not_open', 'The point is not open.');
      const confirmed = await this.deps.sendInterim(jobId, text, run.sent.length === 0, subject);
      // The Output Gate refused the text (the generation was replaced or stopped): nothing went to LINE. The point becomes `dropped` and its
      // send marker is cleared, so it counts as a point that was never sent.
      if (confirmed === 'dropped') {
        try { await this.deps.items.markDropped(itemId); } catch (error) { this.deps.report?.(error, jobId); }
        return this.fail(jobId, item.seq, 'dropped', 'The reply was replaced by a newer plan. The text was not sent.');
      }
      if (!confirmed) {
        const after = await this.deps.getJob(jobId).catch(() => null);
        return after?.status === 'running'
          ? this.fail(jobId, item.seq, 'send_failed', 'LINE did not confirm the send.')
          : this.fail(jobId, item.seq, 'job_not_running', 'The job stopped before the send.');
      }
      run.sent.push(text);
      if (item.jobId === jobId) run.answers.set(item.seq, text);
      try { await this.deps.items.markAnswered(itemId); } catch (error) { this.deps.report?.(error, jobId); }
      try { await this.deps.appendEvent(jobId, { type: 'interim_text', text }); } catch (error) { this.deps.report?.(error, jobId); }
      try { await this.deps.segmentSent?.(jobId, `item:${itemId}`, input.initiated ? { initiated: true, itemSeq: item.seq } : undefined); } catch (error) { this.deps.report?.(error, jobId); }
      this.log(`[conv] item job=${short(jobId)} seq=${item.seq} result=sent`);
      return { sent: true };
    } finally {
      run.sending.delete(itemId);
    }
  }

  async skip(input: { jobId: string; itemId: string; reason: string }): Promise<{ skipped: true } | ReplyToolError> {
    const item = await this.deps.items.get(input.itemId);
    const scope = item ? await this.deps.items.scopeJobIds(input.jobId) : [];
    const refuse = (code: ReplyItemErrorCode, message: string): ReplyToolError => ({ error: { code, message } });
    if (!item || !scope.includes(item.jobId)) return refuse('item_not_found', 'The point does not exist in the plan of this job.');
    const notCurrent = this.notCurrent(input.jobId, item);
    if (notCurrent) return notCurrent;
    if (item.status !== 'open') return refuse('item_not_open', `The point has the status ${item.status}.`);
    if (!await this.deps.items.markSkipped(input.itemId, input.reason)) return refuse('item_not_open', 'The point is not open.');
    return { skipped: true };
  }

  private fail(jobId: string, seq: number, code: ReplyItemErrorCode, message: string): ReplyToolError {
    this.log(`[conv] item job=${short(jobId)} seq=${seq} result=failed:${code}`);
    return { error: { code, message } };
  }

  async hasPlan(jobId: string): Promise<boolean> {
    if (this.runs.get(jobId)?.planned) return true;
    try {
      const scope = await this.deps.items.scopeJobIds(jobId);
      return scope.length > 1 && (await this.deps.items.list(scope)).length > 0;
    } catch (error) { this.deps.report?.(error, jobId); return false; }
  }

  sentTexts(jobId: string): readonly string[] { return this.runs.get(jobId)?.sent ?? []; }

  async triedCount(jobId: string): Promise<number> { return this.deps.items.countSendTried(jobId); }

  async finish(jobId: string, enqueue: (prompt: string) => Promise<boolean>): Promise<void> {
    const scope = await this.deps.items.scopeJobIds(jobId);
    const all = await this.deps.items.list(scope);
    if (all.length === 0) return;
    const open = all.filter((item) => item.status === 'open');
    const count = (status: string) => all.filter((item) => item.status === status).length;
    let followUp = false;
    if (open.length > 0) {
      if (await this.deps.items.isContinuation(jobId)) await this.deps.items.markCarried(scope);
      else {
        let queued = false;
        try { queued = await enqueue(followUpPrompt(open)); } catch (error) { this.deps.report?.(error, jobId); }
        if (queued) followUp = true;
        else await this.deps.items.markCarried(scope);
      }
    }
    this.log(`[conv] check job=${short(jobId)} answered=${count('answered')} skipped=${count('skipped')} open=${open.length} followup=${followUp ? 'yes' : 'no'}`);
  }

  async dropOpenPoints(jobId: string): Promise<number> {
    // The open points of the whole scope go (the job and the job that it continues).
    let dropped = 0;
    for (const id of await this.deps.items.scopeJobIds(jobId)) dropped += await this.deps.items.dropOpen(id);
    // The plan is replaced: the next generation has no plan until it calls reply_plan again. The sent texts stay (they went out).
    const run = this.runs.get(jobId);
    if (run) run.planned = false;
    this.log(`[conv] plan dropped job=${short(jobId)} items=${dropped}`);
    return dropped;
  }

  async answeredPoints(jobId: string): Promise<string[]> {
    return (await this.deps.items.list([jobId])).filter((item) => item.status === 'answered').map((item) => item.text);
  }

  discard(jobId: string): void { this.runs.delete(jobId); }
}
