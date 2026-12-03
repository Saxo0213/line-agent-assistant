import type { AgentEvent, ReplyItemErrorCode, ReplyPlanItem } from '@line-agent/contracts';
import type { ConversationReplyItemsRepository } from '@line-agent/database';

/**
 * The reply plan of a direct-chat Agent job (phase P1 of the conversation runtime). The Agent lists the points of its reply
 * (reply_plan), sends the answer of each point at once as its own LINE message (reply_item), or gives a reason (reply_item_skip).
 * The service keeps the points in the database and the texts that it sent in memory, for the run of the job.
 * When the job ends, `finish` checks the points: an open point goes into ONE follow-up turn of the same chat.
 */

export type ReplyToolError = { error: { code: ReplyItemErrorCode; message: string } };

/** The part of the service that the MCP tools use. */
export interface McpReplyPlanAccess {
  plan(input: { jobId: string; accountId: string; chatId: string; items: readonly string[] }): Promise<ReplyPlanItem[]>;
  answer(input: { jobId: string; itemId: string; text: string }): Promise<{ sent: true } | ReplyToolError>;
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
}

export interface ReplyPlanServiceDeps {
  items: Pick<ConversationReplyItemsRepository, 'scopeJobIds' | 'isContinuation' | 'replacePlan' | 'get' | 'list' | 'markSendTried'
    | 'markAnswered' | 'markSkipped' | 'markCarried' | 'countSendTried'>;
  getJob(jobId: string): Promise<{ status: string } | null>;
  /** DeliveryService.sendInterim: true only when LINE confirmed the send; false when the job does not run. */
  sendInterim(jobId: string, text: string, firstOfRun: boolean): Promise<boolean>;
  appendEvent(jobId: string, event: AgentEvent): Promise<void>;
  /** A diagnostic of a failure that the tool does not report to the Agent. */
  report?(error: unknown, jobId: string): void;
  /** The log line writer. Default console.info. A line never has message text, a MID or a chat id. */
  log?(line: string): void;
}

interface RunState { planned: boolean; sent: string[]; sending: Set<string> }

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
    if (!run) { run = { planned: false, sent: [], sending: new Set() }; this.runs.set(jobId, run); }
    return run;
  }

  private log(line: string): void { (this.deps.log ?? ((text: string) => console.info(text)))(line); }

  async plan(input: { jobId: string; accountId: string; chatId: string; items: readonly string[] }): Promise<ReplyPlanItem[]> {
    const rows = await this.deps.items.replacePlan({ jobId: input.jobId, accountId: input.accountId, chatId: input.chatId, texts: input.items });
    this.state(input.jobId).planned = true;
    this.log(`[conv] plan job=${short(input.jobId)} items=${input.items.length}`);
    return rows.map((row) => ({ itemId: row.itemId, seq: row.seq, text: row.text, status: row.status }));
  }

  async answer(input: { jobId: string; itemId: string; text: string }): Promise<{ sent: true } | ReplyToolError> {
    const { jobId, itemId, text } = input;
    const job = await this.deps.getJob(jobId);
    if (!job || job.status !== 'running') return this.fail(jobId, 0, 'job_not_running', 'The job does not run.');
    const item = await this.deps.items.get(itemId);
    const scope = item ? await this.deps.items.scopeJobIds(jobId) : [];
    if (!item || !scope.includes(item.jobId)) return this.fail(jobId, 0, 'item_not_found', 'The point does not exist in the plan of this job.');
    if (item.status !== 'open') return this.fail(jobId, item.seq, 'item_not_open', `The point has the status ${item.status}.`);
    const run = this.state(jobId);
    if (run.sending.has(itemId)) return this.fail(jobId, item.seq, 'item_not_open', 'The answer of this point is in the send.');
    run.sending.add(itemId);
    try {
      // The marker is set before the send: a send that LINE did not confirm may still have reached the chat.
      if (!await this.deps.items.markSendTried(itemId)) return this.fail(jobId, item.seq, 'item_not_open', 'The point is not open.');
      const confirmed = await this.deps.sendInterim(jobId, text, run.sent.length === 0);
      if (!confirmed) {
        const after = await this.deps.getJob(jobId).catch(() => null);
        return after?.status === 'running'
          ? this.fail(jobId, item.seq, 'send_failed', 'LINE did not confirm the send.')
          : this.fail(jobId, item.seq, 'job_not_running', 'The job stopped before the send.');
      }
      run.sent.push(text);
      try { await this.deps.items.markAnswered(itemId); } catch (error) { this.deps.report?.(error, jobId); }
      try { await this.deps.appendEvent(jobId, { type: 'interim_text', text }); } catch (error) { this.deps.report?.(error, jobId); }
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

  discard(jobId: string): void { this.runs.delete(jobId); }
}
