import { randomUUID } from 'node:crypto';
import type { AgentProvider } from '@line-agent/contracts';
import type { AgentTask, AgentTaskRepository, AgentTaskWake, AgentTaskWakeMessage, TaskJobRequest } from '@line-agent/database';
import { taskMessageKey } from '@line-agent/database';
import { agentTaskAskOf, agentTaskAskText } from '@line-agent/contracts';
import type { AgentTaskAskNotice } from '@line-agent/database';
import { agentTaskWakePrompt } from './agent-task-prompt.js';
import { systemPrefixed } from './line-prompts.js';
import type { AgentSchedulePrimaryAdminChat, AgentScheduleSystemSender } from './agent-schedule-service.js';

export const AGENT_TASK_TICK_MS = 30_000;
/** The most open wakes that one tick submits. One task job runs at a time; the others wait in the job queue. */
export const AGENT_TASK_DISPATCH_LIMIT = 10;
export const AGENT_TASK_DEADLINE_CLOSE_NOTE = 'The deadline passed and the task was not closed.';

export type AgentTaskTickStore = Pick<AgentTaskRepository,
  'dueTriggers' | 'fireTrigger' | 'submittedWakes' | 'finishWake' | 'tasksPastDeadline' | 'closeTask' | 'openWakesToDispatch' | 'claimWake'
  | 'getTask' | 'getSession' | 'listTriggers' | 'listNotes' | 'loadWakeMessages' | 'primaryAdminMid' | 'listRelatedInfo' | 'markJudgmentsConsumed'
  | 'pendingAskNotices' | 'claimAskNotice' | 'finishAskNotice' | 'pendingReports' | 'claimReport' | 'failReport'>;

export interface AgentTaskServiceOptions {
  store: AgentTaskTickStore;
  /** Creates the task job (AgentService.submitTask) with the given job id. Called only after claimWake committed. */
  submit: (request: TaskJobRequest, jobId: string) => Promise<{ jobId: string }>;
  /** The Agent workspace that a task job gets, as a scheduled run gets it. */
  workspacePath: () => Promise<string>;
  /** Sends a system text through the Agent LINE send queue (the sender of the schedule service). Without it the notices stay pending. */
  sendSystemText?: AgentScheduleSystemSender;
  /** The app locale of the system prefix of the admin notices (default en). */
  locale?: string;
  /** The Agent account's direct chat with the Primary Admin; null when there is none. Without it the notices stay pending. */
  primaryAdminChat?: () => Promise<AgentSchedulePrimaryAdminChat | null>;
  now?: () => Date;
  tickMs?: number;
  onError?: (error: unknown) => void;
}

/**
 * Task wake dispatch (docs/design/agent-tasks.md section 3). Every 30 s one tick fires due triggers, ends the wakes whose job
 * ended, closes the tasks past their deadline and submits the open wakes as task jobs. Ticks never overlap.
 */
export class AgentTaskService {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;
  private readonly now: () => Date;

  constructor(private readonly options: AgentTaskServiceOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /** Ticks once and starts the interval timer. */
  async start(): Promise<void> {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => { void this.tick(); }, this.options.tickMs ?? AGENT_TASK_TICK_MS);
    this.timer.unref();
    await this.tick();
  }

  /** Stops the timer and waits for the tick in flight, so no job is submitted after this resolves. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => undefined);
  }

  /** Runs one pass. A call while a pass is running joins it instead of starting another. */
  tick(): Promise<void> {
    if (this.stopped) return this.running ?? Promise.resolve();
    if (this.running) return this.running;
    const pass = this.runPass().catch((error: unknown) => { this.options.onError?.(error); })
      .finally(() => { if (this.running === pass) this.running = undefined; });
    this.running = pass;
    return pass;
  }

  private report(error: unknown): void { this.options.onError?.(error); }

  private async runPass(): Promise<void> {
    await this.fireDue();
    await this.reconcile();
    await this.closePastDeadline();
    await this.dispatch();
    await this.notifyAdmin();
  }

  /**
   * e. Admin notices: the ask notices, then the close reports. Each notice is claimed first and sent after, so it is sent at most once.
   * Without a sender or an admin chat nothing is claimed. `unknown` is final: the message may have reached LINE.
   */
  private async notifyAdmin(): Promise<void> {
    const { store, sendSystemText } = this.options;
    if (!sendSystemText || !this.options.primaryAdminChat) return;
    let admin: AgentSchedulePrimaryAdminChat | null = null;
    try { admin = await this.options.primaryAdminChat(); } catch (error) { this.report(error); }
    if (!admin) return;
    const target = { accountId: admin.accountId, chatType: 'direct' as const, chatId: admin.chatId, title: admin.title };
    const send = async (text: string): Promise<'sent' | 'failed' | 'unknown'> => {
      try { return (await sendSystemText({ runId: randomUUID(), target, text: systemPrefixed(this.options.locale ?? 'en', text) })).status; } catch (error) { this.report(error); return 'failed'; }
    };
    for (const pending of await store.pendingAskNotices()) {
      if (this.stopped) return;
      try {
        const notice = await store.claimAskNotice(pending.eventId);
        if (!notice) continue;
        await store.finishAskNotice(notice.eventId, await send(agentTaskAskNoticeText(notice)));
      } catch (error) { this.report(error); }
    }
    for (const pending of await store.pendingReports()) {
      if (this.stopped) return;
      try {
        const task = await store.claimReport(pending.taskId);
        if (!task) continue;
        // A failed send marks the report failed. An unknown send keeps it sent: the message may have arrived.
        if (await send(agentTaskCloseNoticeText(task)) === 'failed') await store.failReport(task.taskId);
      } catch (error) { this.report(error); }
    }
  }

  /** a. Due triggers add wakes. One failing trigger does not stop the others. */
  private async fireDue(): Promise<void> {
    const store = this.options.store;
    const now = this.now();
    for (const trigger of await store.dueTriggers(now)) {
      if (this.stopped) return;
      try { await store.fireTrigger(trigger.triggerId, now); } catch (error) { this.report(error); }
    }
  }

  /** b. A submitted wake follows the status of its job: a missing job or a job that did not complete ends it as failed. */
  private async reconcile(): Promise<void> {
    const store = this.options.store;
    for (const { wake, jobStatus } of await store.submittedWakes()) {
      if (this.stopped) return;
      try {
        if (jobStatus === null) await store.finishWake(wake.wakeId, 'failed', 'job_missing');
        else if (jobStatus === 'completed') await store.finishWake(wake.wakeId, 'done');
        else if (jobStatus === 'failed' || jobStatus === 'cancelled' || jobStatus === 'interrupted') await store.finishWake(wake.wakeId, 'failed', jobStatus);
      } catch (error) { this.report(error); }
    }
  }

  /** c. A task past its deadline that the Agent did not close is closed by the system as blocked. The report stays pending. */
  private async closePastDeadline(): Promise<void> {
    const store = this.options.store;
    const now = this.now();
    for (const task of await store.tasksPastDeadline(now)) {
      if (this.stopped) return;
      try { await store.closeTask(task.taskId, { outcome: 'blocked', closeNote: AGENT_TASK_DEADLINE_CLOSE_NOTE }, { kind: 'system' }, now); }
      catch (error) { this.report(error); }
    }
  }

  /** d. Each open wake gets its prompt, is claimed, and then becomes a task job. */
  private async dispatch(): Promise<void> {
    const store = this.options.store;
    for (const wake of await store.openWakesToDispatch(AGENT_TASK_DISPATCH_LIMIT)) {
      if (this.stopped) return;
      let prompt: string;
      let task: AgentTask;
      let shownInfo: number[];
      try {
        const built = await this.buildPrompt(wake);
        if (!built) continue;
        ({ prompt, task, shownInfo } = built);
      } catch (error) { this.report(error); continue; }
      const jobId = randomUUID();
      let claimed;
      try { claimed = await store.claimWake(wake.wakeId, jobId, this.now()); } catch (error) { this.report(error); continue; }
      if (!claimed.claimed) continue;
      // The run has the information messages now: they are consumed. A failure keeps them for the next run.
      try { await store.markJudgmentsConsumed(shownInfo); } catch (error) { this.report(error); }
      try {
        const request: TaskJobRequest = { taskId: wake.taskId, wakeId: wake.wakeId, provider: task.provider as AgentProvider, prompt, workspacePath: await this.options.workspacePath() };
        await this.options.submit(request, jobId);
      } catch (error) {
        this.report(error);
        await store.finishWake(wake.wakeId, 'failed', 'enqueue_failed').catch((finishError: unknown) => { this.report(finishError); });
      }
    }
  }

  /** The prompt of one wake. Message text is read from the messages table now. Null when the task is gone or closed. */
  private async buildPrompt(wake: AgentTaskWake): Promise<{ prompt: string; task: AgentTask; shownInfo: number[] } | null> {
    const store = this.options.store;
    const task = await store.getTask(wake.taskId);
    if (!task || task.status === 'done' || task.status === 'canceled') return null;
    const session = await store.getSession(wake.taskId);
    const items = wake.payload.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null && !Array.isArray(item));
    const infoRows = await store.listRelatedInfo(wake.taskId);
    const refs = [...items.filter((item) => item['reason'] === 'message' || item['reason'] === 'drift').map((item) => ({
      accountId: String(item['accountId'] ?? ''), chatType: String(item['chatType'] ?? ''), chatId: String(item['chatId'] ?? ''), messageId: String(item['messageId'] ?? '') })),
      ...infoRows.map(({ accountId, chatType, chatId, messageId }) => ({ accountId, chatType, chatId, messageId }))];
    const [messages, adminMid, triggers, notes] = await Promise.all([store.loadWakeMessages(refs), store.primaryAdminMid(), store.listTriggers(wake.taskId),
      store.listNotes(wake.taskId)]);
    const relatedInfo = infoRows.map((row) => messages.get(taskMessageKey(row))).filter((message): message is AgentTaskWakeMessage => message !== undefined && !message.gone)
      .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
    const triggerSenders = new Map(triggers.map((trigger) => [trigger.triggerId, trigger.filter?.senders] as const));
    const prompt = agentTaskWakePrompt({
      task, wake: { reason: wake.reason, payload: wake.payload }, now: this.now(),
      // The session counts only when its provider is the task provider: a mismatch starts the session again before the run.
      hasSession: session !== null && session.externalSessionId !== null && session.provider === task.provider,
      messages, triggerSenders, adminMid, notes, relatedInfo });
    return { prompt, task, shownInfo: infoRows.map((row) => row.judgmentId) };
  }
}

const OUTCOME_WORDS: Record<string, string> = { done: '完成', refused: '拒絕', blocked: '受阻', canceled: '已取消' };

/**
 * The admin notice of an ask (plain text). The question is the ask of the Agent, or the system text of the wake limit. No text of a
 * person who wrote to the task is in it.
 */
export function agentTaskAskNoticeText(notice: Pick<AgentTaskAskNotice, 'number' | 'goal' | 'data'>): string {
  const ask = agentTaskAskOf(notice.data);
  const question = notice.data['limit'] === 'wakes' ? '這個任務已喚醒 200 次。要繼續嗎？'
    : ask ? agentTaskAskText(ask) : String(notice.data['text'] ?? '');
  return `[任務 #${notice.number}] 需要你的回覆\n目標：${notice.goal}\n問題：${question}\n請直接回覆選項編號或你的決定。`;
}

/**
 * The admin notice of a closed task (plain text): the outcome, the goal and the close note of the Agent. AgentLineSendService.sendSystemText
 * splits a long text into LINE messages, so the close note (up to 8000 characters) is sent whole.
 */
export function agentTaskCloseNoticeText(task: Pick<AgentTask, 'number' | 'goal' | 'closeOutcome' | 'closeNote'>): string {
  const head = `[任務 #${task.number}] 已結束：${OUTCOME_WORDS[task.closeOutcome ?? ''] ?? task.closeOutcome ?? ''}\n目標：${task.goal}`;
  return task.closeNote && task.closeNote.trim() ? `${head}\n\n${task.closeNote}` : head;
}
