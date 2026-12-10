import {
  AGENT_SCHEDULE_REQUEST_PREFIX,
  agentScheduleShapeError,
  clearIneligibleResident,
  resolveScheduleMessagePlaceholders,
  scheduleForwardActions,
  type AgentProvider,
  type AgentSchedulePreviewNewMessagesOutput,
  type AgentSchedulePreviewNewMessagesRequest,
  type AgentScheduleNewMessagesTask,
  type AgentSchedule,
  type AgentScheduleCreateInput,
  type AgentScheduleRun,
  type AgentScheduleSendTarget,
  type AgentScheduleTarget,
  type AgentScheduleTargetOption,
  type AgentScheduleTask,
  type AgentScheduleUpdatePatch,
} from '@line-agent/contracts';
import { AgentScheduleError, isSessionDistillRequestId, type AgentScheduleClaim, type AgentScheduleClaimResult, type AgentScheduleRepository, type ScheduleForwardRepository } from '@line-agent/database';
import { composeForwardRunContext, composeScheduleRunContext, composeScheduledPrompt, computeScheduleWindow, type ScheduleTimeWindow } from './agent-schedule-prompt.js';
import type { AgentScheduleMessageContext, AgentScheduleMessageReader } from './agent-schedule-reader.js';
import { systemPrefixed } from './line-prompts.js';
import { NEW_MESSAGES_EMPTY_LINE, evaluateNewMessages, listedText, type NewMessagesEvaluation, type ScheduleOwnDelivery } from './agent-schedule-rules.js';

export const AGENT_SCHEDULE_TICK_MS = 30_000;

export type AgentScheduleStore = Pick<AgentScheduleRepository,
  'list' | 'get' | 'create' | 'update' | 'delete' | 'claimDue' | 'markSubmitted' | 'markFailed' | 'markSent' | 'markSendFailed' | 'markSendUnknown' | 'markNoMessages'
  | 'recoverStale' | 'listRuns' | 'previousSubmittedFor'> & Partial<Pick<AgentScheduleRepository, 'listExternalScoped' | 'updateExternalScoped' | 'deleteExternalScoped'>>;

export interface AgentScheduleSubmission { provider: AgentProvider; requestId: string; prompt: string; mcpAccountScope?: readonly string[] | null }

export type AgentScheduleTargetPurpose = 'read' | 'delivery';

/** Sends a system message through the Agent LINE send queue (AgentLineSendService.sendSystemText). `unknown` is never retried. */
export interface AgentScheduleSystemMessage {
  runId: string;
  target: AgentScheduleSendTarget;
  text: string;
}
export type AgentScheduleSystemSender = (input: AgentScheduleSystemMessage) => Promise<{ status: 'sent' | 'failed' | 'unknown' }>;

/**
 * Conversations a schedule may use. read: any chat the Agent can read through list_targets (communities included), never the local
 * Agent room. delivery: the Agent account's direct, group and room chats (the send-target lookup).
 */
export interface AgentScheduleTargetResolver {
  /** Returns the targets with a refreshed title; throws AgentScheduleError('SCHEDULE_INVALID_TARGET') for an unknown or forbidden one. */
  resolve(targets: readonly AgentScheduleTarget[], purpose?: AgentScheduleTargetPurpose): Promise<AgentScheduleTarget[]>;
  list(query: string | undefined, limit: number, purpose?: AgentScheduleTargetPurpose): Promise<AgentScheduleTargetOption[]>;
  validateForward?(shape:Pick<AgentScheduleCreateInput,'targets'|'task'|'delivery'>):Promise<void>;
}

/** The Agent account's direct chat with the current Primary Admin, as the delivery target of a primary_admin schedule. */
export interface AgentSchedulePrimaryAdminChat { accountId: string; chatId: string; title: string }

export interface AgentScheduleServiceOptions {
  store: AgentScheduleStore;
  /** Creates the isolated schedule job (AgentService.submitScheduled). Called only after the claim transaction committed. */
  submit: (input: AgentScheduleSubmission) => Promise<{ jobId: string }>;
  /** Sends the text of a system message schedule (no Agent job, no provider). Called only after the claim transaction committed. */
  sendSystemText?: AgentScheduleSystemSender;
  /** The app locale of the system prefix of the new-messages list (default en). */
  locale?: string;
  /** Reads the messages of a window for new_messages schedules (same scope, redaction and audit as a scheduled Agent run). */
  readMessages?: AgentScheduleMessageReader;
  targets?: AgentScheduleTargetResolver;
  /** Reads the captured source of a mention Agent job (request id `schedule:<id>:forward:<workId>`). */
  forwards?: Pick<ScheduleForwardRepository, 'forwardWorkById' | 'forwardMessage'>;
  /**
   * Resolves a stored send target (its accountId is an account reference) to the live account at the time of a send.
   * Null when the reference has no live account or the account has no such chat. Absent = the target is used as it is.
   */
  resolveSendTarget?: (target: AgentScheduleSendTarget) => Promise<AgentScheduleSendTarget | null>;
  /** Resolves an account reference to the live account id; null when there is none. Absent = the id is used as it is. */
  resolveAccountRef?: (accountRef: string) => Promise<string | null>;
  /** Resolves the Primary Admin direct chat at fire time; null when none. A failure counts as none. */
  primaryAdminChat?: () => Promise<AgentSchedulePrimaryAdminChat | null>;
  /** The summary rules (linejs-summary) with the chat rule of each given chat; null when unavailable. Used by summary runs. */
  summaryGuide?: (chats: readonly AgentScheduleTarget[]) => Promise<string | null>;
  /**
   * Called when the resident process of a schedule must be replaced (its epoch rose to `epoch`): the schedule was edited in a field that
   * the process depends on, disabled or deleted. The owner closes the process of each lower epoch (AgentService.retireScheduleResident).
   */
  onResidentRetire?: (scheduleId: string, epoch: number) => void;
  /** Tells subscribers that a schedule or a run changed. */
  publish?: () => void;
  now?: () => Date;
  tickMs?: number;
  onError?: (error: unknown) => void;
}

/** The job request id of one schedule slot; AgentRepository.enqueueScheduleJob de-duplicates on it. */
export const scheduleRequestId = (scheduleId: string, scheduledFor: Date): string =>
  `${AGENT_SCHEDULE_REQUEST_PREFIX}${scheduleId}:${scheduledFor.toISOString()}`;

/** The job request id of one mention Agent job: `schedule:<scheduleId>:forward:<workId>`. It starts with the schedule prefix, so the job cannot manage schedules. */
export const forwardRequestId = (scheduleId: string, workId: string): string => `${AGENT_SCHEDULE_REQUEST_PREFIX}${scheduleId}:forward:${workId}`;

const FORWARD_REQUEST_ID = /^schedule:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):forward:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
/** The schedule id and work id of a request id made by forwardRequestId; null for any other id. */
export function parseForwardRequestId(sourceRequestId: string | null | undefined): { scheduleId: string; workId: string } | null {
  const match = typeof sourceRequestId === 'string' ? FORWARD_REQUEST_ID.exec(sourceRequestId) : null;
  return match ? { scheduleId: match[1]!, workId: match[2]! } : null;
}

/** True for a job created by a schedule; such a job must not manage schedules. */
export const isScheduledRunRequestId = (sourceRequestId: string | null | undefined): boolean =>
  typeof sourceRequestId === 'string' && sourceRequestId.startsWith(AGENT_SCHEDULE_REQUEST_PREFIX);

/** The fields of a chat target that a run uses: the account, the chat type and the chat id. A new title does not change a run. */
const runTargetKey = (target: { accountId: string; chatType: string; chatId: string }): string => `${target.accountId}\u0000${target.chatType}\u0000${target.chatId}`;
const runDeliveryKey = (delivery: AgentSchedule['delivery']): string => delivery.mode === 'line_target' ? `line_target:${runTargetKey(delivery.target)}` : delivery.mode;

/** The fields of a schedule that its resident process depends on: a change of one of them (or a disable) ends the process and its conversation. */
function residentProcessChanged(before: AgentSchedule, after: AgentSchedule): boolean {
  if (!before.resident) return false;
  if (!after.enabled || !after.resident || after.residentRestartHours !== before.residentRestartHours) return true;
  return before.prompt !== after.prompt || before.provider !== after.provider || JSON.stringify(before.task) !== JSON.stringify(after.task)
    || before.targets.map(runTargetKey).join('\n') !== after.targets.map(runTargetKey).join('\n') || runDeliveryKey(before.delivery) !== runDeliveryKey(after.delivery);
}

/**
 * Scheduled Agent triggers (docs/architecture/agent-schedules.md). Every 30 s the service claims due schedules in one
 * database transaction, then, outside that transaction, submits each Agent claim as an isolated schedule job or sends each system
 * message claim directly through the Agent LINE send queue. Ticks never overlap.
 */
export class AgentScheduleService {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;
  private readonly now: () => Date;
  /** Epoch of the resident process of each schedule, in memory only (a restart of the app has no process, so every epoch starts at 0). */
  private readonly residentEpochs = new Map<string, number>();

  constructor(private readonly options: AgentScheduleServiceOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /** Marks leftover `submitting` runs as missed, ticks once and starts the interval timer. */
  async start(): Promise<void> {
    if (this.timer || this.stopped) return;
    const recovered = await this.options.store.recoverStale();
    if (recovered > 0) this.options.publish?.();
    this.timer = setInterval(() => { void this.tick(); }, this.options.tickMs ?? AGENT_SCHEDULE_TICK_MS);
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

  /** Runs one claim-and-submit pass. A call while a pass is running joins it instead of starting another. */
  tick(): Promise<void> {
    if (this.stopped) return this.running ?? Promise.resolve();
    if (this.running) return this.running;
    const pass = this.runPass().catch((error: unknown) => { this.options.onError?.(error); })
      .finally(() => { if (this.running === pass) this.running = undefined; });
    this.running = pass;
    return pass;
  }

  private async runPass(): Promise<void> {
    const result: AgentScheduleClaimResult = await this.options.store.claimDue(this.now());
    for (const claim of result.claims) {
      if (claim.task.type === 'message') { await this.sendSystemMessage(claim); continue; }
      if (claim.task.type === 'new_messages') { await this.runNewMessages(claim); continue; }
      try {
        const prompt = composeScheduledPrompt({
          title: claim.title, prompt: claim.prompt, task: claim.task, targets: await this.liveTargets(claim.targets),
          delivery: await this.liveDelivery(claim.delivery),
          window: computeScheduleWindow({ window: claim.window, recurrence: claim.recurrence, scheduledFor: claim.scheduledFor,
            previousSubmittedFor: claim.previousSubmittedFor }),
        });
        // The scope holds account references; the MCP token resolution turns them into live accounts.
        const accountScope = claim.externalAccountScope;
        const job = await this.options.submit({ provider: claim.provider, requestId: scheduleRequestId(claim.scheduleId, claim.scheduledFor), prompt,
          ...(accountScope != null ? { mcpAccountScope: accountScope } : {}) });
        await this.options.store.markSubmitted(claim.runId, job.jobId);
      } catch (error) {
        this.options.onError?.(error);
        await this.options.store.markFailed(claim.runId).catch((markError: unknown) => { this.options.onError?.(markError); });
      }
    }
    if (result.changed) this.options.publish?.();
  }

  /**
   * A system message run: Main sends the text itself (placeholders resolved for the slot time, Asia/Taipei). It never creates an
   * Agent job or touches a provider. `send_unknown` is final: the message may have reached LINE, so it is never retried.
   */
  private async sendSystemMessage(claim: AgentScheduleClaim): Promise<void> {
    const store = this.options.store;
    try {
      if (claim.task.type !== 'message') return;
      const target = await this.deliveryTarget(claim.delivery);
      if (!target || !this.options.sendSystemText) { await store.markSendFailed(claim.runId); return; }
      const result = await this.options.sendSystemText({ runId: claim.runId, target,
        text: resolveScheduleMessagePlaceholders(claim.task.text, claim.scheduledFor) });
      if (result.status === 'sent') await store.markSent(claim.runId);
      else if (result.status === 'unknown') await store.markSendUnknown(claim.runId);
      else await store.markSendFailed(claim.runId);
    } catch (error) {
      this.options.onError?.(error);
      await store.markSendFailed(claim.runId).catch((markError: unknown) => { this.options.onError?.(markError); });
    }
  }

  /** The LINE chat a program schedule sends to: the line_target chat, or the Primary Admin's direct chat; null when there is none. */
  private async deliveryTarget(delivery: AgentSchedule['delivery']): Promise<AgentScheduleSendTarget | null> {
    if (delivery.mode === 'line_target') return this.liveSendTarget(delivery.target);
    if (delivery.mode === 'primary_admin') {
      const admin = await this.primaryAdminChat();
      if (admin) return { accountId: admin.accountId, chatType: 'direct', chatId: admin.chatId, title: admin.title };
    }
    return null;
  }

  /**
   * The delivery chat as the chat of the own lists (the messages that the schedule sent are not new messages). Null when there is no
   * delivery chat. A lookup error goes to onError and counts as none; the send step looks up the target again and handles its own error.
   */
  private async ownDelivery(delivery: AgentSchedule['delivery'] | null | undefined): Promise<ScheduleOwnDelivery | null> {
    if (!delivery) return null;
    try {
      const target = await this.deliveryTarget(delivery);
      return target ? { accountId: target.accountId, chatType: target.chatType, chatId: target.chatId } : null;
    } catch (error) {
      this.options.onError?.(error);
      return null;
    }
  }

  /** Reads the window and applies the rules of a new_messages task. A read error is thrown with its real error. */
  private async evaluateNewMessages(task: AgentScheduleNewMessagesTask, targets: readonly AgentScheduleTarget[], window: ScheduleTimeWindow,
    ownDelivery: ScheduleOwnDelivery | null, context?: AgentScheduleMessageContext): Promise<{ evaluation: NewMessagesEvaluation; incomplete: boolean }> {
    const reader = this.options.readMessages;
    if (!reader) throw new Error('The schedule message reader is not available.');
    const read = await reader({ from: window.from, to: window.to, targets, ...(context ? { context } : {}) });
    return { evaluation: evaluateNewMessages({ task, messages: read.messages, window, ownDelivery }), incomplete: read.incomplete };
  }

  /**
   * A new_messages run. Main reads the window and applies the rules. Chats with action list are sent as one text through the Agent LINE
   * send queue; chats with action llm start one Agent job (only when there are some). With nothing to send and no llm chat the run ends as
   * no_messages (or sends one line when sendWhenEmpty). `send_unknown` is final. A read error ends the run as failed.
   */
  private async runNewMessages(claim: AgentScheduleClaim): Promise<void> {
    const store = this.options.store;
    const task = claim.task;
    if (task.type !== 'new_messages') return;
    const window = computeScheduleWindow({ window: claim.window, recurrence: claim.recurrence, scheduledFor: claim.scheduledFor,
      previousSubmittedFor: claim.previousSubmittedFor });
    const accountScope = claim.externalAccountScope;
    let result: { evaluation: NewMessagesEvaluation; incomplete: boolean };
    try {
      result = await this.evaluateNewMessages(task, claim.targets, window, await this.ownDelivery(claim.delivery),
        { sourceType: 'schedule', accountScope });
    } catch (error) {
      this.options.onError?.(error);
      await store.markFailed(claim.runId).catch((markError: unknown) => { this.options.onError?.(markError); });
      return;
    }
    try {
      const llmChats = result.evaluation.chats.filter((chat) => chat.action === 'llm');
      let text = listedText(result.evaluation.chats, result.incomplete);
      if (text.length === 0 && llmChats.length === 0) {
        if (!task.sendWhenEmpty) { await store.markNoMessages(claim.runId); return; }
        text = NEW_MESSAGES_EMPTY_LINE;
      }
      if (text.length > 0) {
        let status: 'sent' | 'failed' | 'unknown' = 'failed';
        try {
          const target = await this.deliveryTarget(claim.delivery);
          // The new-messages list is app-written, so it gets the system prefix (the text of a message schedule is the user's own and stays exact).
          if (target && this.options.sendSystemText) status = (await this.options.sendSystemText({ runId: claim.runId, target,
            text: systemPrefixed(this.options.locale ?? 'en', text) })).status;
        } catch (error) {
          this.options.onError?.(error);
        }
        if (status === 'unknown') { await store.markSendUnknown(claim.runId); return; }
        if (status !== 'sent') { await store.markSendFailed(claim.runId); return; }
      }
      if (llmChats.length === 0) { await store.markSent(claim.runId); return; }
      const prompt = composeScheduledPrompt({
        title: claim.title, prompt: claim.prompt, task, targets: await this.liveTargets(claim.targets), delivery: await this.liveDelivery(claim.delivery), window,
        llmChats: llmChats.map((chat) => ({ accountId: chat.accountId, chatType: chat.chatType, chatId: chat.chatId, title: chat.title })),
      });
      const job = await this.options.submit({ provider: claim.provider, requestId: scheduleRequestId(claim.scheduleId, claim.scheduledFor), prompt,
        ...(accountScope !== null ? { mcpAccountScope: accountScope } : {}) });
      await store.markSubmitted(claim.runId, job.jobId);
    } catch (error) {
      this.options.onError?.(error);
      await store.markFailed(claim.runId).catch((markError: unknown) => { this.options.onError?.(markError); });
    }
  }

  /**
   * The hidden run-time instructions of a schedule-sourced job (request id `schedule:<id>:<scheduledFor>`), rebuilt from the schedule
   * row at job start. Returns null when the request id is not a schedule's or the schedule no longer exists.
   */
  async runContext(sourceRequestId: string, jobId?: string): Promise<string | null> {
    if (!isScheduledRunRequestId(sourceRequestId)) return null;
    // A Session distill job is queued on the schedule queue but is not a schedule: its prompt holds everything it needs.
    if (isSessionDistillRequestId(sourceRequestId)) return '';
    const forward = parseForwardRequestId(sourceRequestId);
    if (forward) return this.forwardRunContext(forward.scheduleId, forward.workId);
    const match = /^schedule:([0-9a-f-]{36}):(.+)$/i.exec(sourceRequestId);
    const scheduledFor = match ? new Date(match[2]!) : null;
    if (!match || !scheduledFor || Number.isNaN(scheduledFor.getTime())) return null;
    const schedule = await this.options.store.get(match[1]!);
    if (!schedule) return null;
    const previousSubmittedFor = await this.options.store.previousSubmittedFor(schedule.scheduleId, scheduledFor);
    const mapped = { targets: await this.liveTargets(schedule.targets), delivery: await this.liveDelivery(schedule.delivery) };
    const adminChat = schedule.delivery.mode === 'primary_admin' ? await this.primaryAdminChat() : null;
    const window = computeScheduleWindow({ window: schedule.window, recurrence: schedule.recurrence, scheduledFor, previousSubmittedFor });
    // new_messages: evaluate the rules again for this slot; the Agent reads only the chats whose rule says llm.
    const llmChats = schedule.task.type === 'new_messages'
      ? (await this.evaluateNewMessages(schedule.task, schedule.targets, window, await this.ownDelivery(schedule.delivery), jobId
        ? { sourceType: 'job', jobId, generation: 0, accountId: null }
        : { sourceType: 'schedule', accountScope: null })).evaluation.chats.filter((chat) => chat.action === 'llm')
        .map((chat) => ({ accountId: chat.accountId, chatType: chat.chatType, chatId: chat.chatId, title: chat.title }))
      : undefined;
    const summaryChats = schedule.task.type === 'summary' ? mapped.targets : schedule.task.type === 'new_messages' ? llmChats ?? [] : null;
    let summaryGuide: string | null = null;
    if (summaryChats && this.options.summaryGuide) {
      try { summaryGuide = await this.options.summaryGuide(summaryChats); } catch (error) { this.options.onError?.(error); }
    }
    return composeScheduleRunContext({
      title: schedule.title, prompt: schedule.prompt, task: schedule.task, targets: mapped.targets, delivery: mapped.delivery, adminChat, window,
      ...(llmChats ? { llmChats } : {}),
      ...(summaryGuide ? { summaryGuide } : {}),
    });
  }

  /**
   * The resident plan of the job with this request id (`schedule:<id>:<scheduledFor ISO>`): the schedule id, the epoch of its process and the
   * restart hours. Null for any other request id, and for a schedule that is not resident, is disabled or is gone (the job then runs one-shot).
   */
  async residentPlan(sourceRequestId: string): Promise<{ scheduleId: string; epoch: number; restartHours: number } | null> {
    if (!isScheduledRunRequestId(sourceRequestId) || isSessionDistillRequestId(sourceRequestId) || parseForwardRequestId(sourceRequestId)) return null;
    const match = /^schedule:([0-9a-f-]{36}):(.+)$/i.exec(sourceRequestId);
    if (!match || Number.isNaN(new Date(match[2]!).getTime())) return null;
    const schedule = await this.options.store.get(match[1]!);
    if (!schedule || !schedule.enabled || !schedule.resident || schedule.residentRestartHours === null) return null;
    return { scheduleId: schedule.scheduleId, epoch: this.residentEpochs.get(schedule.scheduleId) ?? 0, restartHours: schedule.residentRestartHours };
  }

  /** Raises the epoch of a schedule and tells the owner to close the processes of the lower epochs. A running job keeps its process until it ends. */
  private retireResident(scheduleId: string, forget = false): void {
    const epoch = (this.residentEpochs.get(scheduleId) ?? 0) + 1;
    this.residentEpochs.set(scheduleId, epoch);
    try { this.options.onResidentRetire?.(scheduleId, epoch); } catch (error) { this.options.onError?.(error); }
    if (forget) this.residentEpochs.delete(scheduleId);
  }

  /** The hidden context of a mention Agent job. Null when the rule is gone or has no Agent action. A missing work row or message gives a short context. */
  private async forwardRunContext(scheduleId: string, workId: string): Promise<string | null> {
    const schedule = await this.options.store.get(scheduleId);
    if (!schedule || schedule.task.type !== 'message_forward') return null;
    const agent = scheduleForwardActions(schedule.task).agent;
    if (!agent) return null;
    const work = await this.options.forwards?.forwardWorkById(scheduleId, workId) ?? null;
    const message = work ? await this.options.forwards?.forwardMessage(work) ?? null : null;
    const match = schedule.task.match;
    // A role reference never reaches a send instruction: with no live account or chat the context cannot be built.
    const live = await this.liveSendTarget(agent.target);
    if (!live && agent.target.accountId.startsWith('role:')) {
      throw new AgentScheduleError('SCHEDULE_INVALID_TARGET', `Unknown or unavailable chat: ${agent.target.chatType}/${agent.target.chatId}`);
    }
    return composeForwardRunContext({
      prompt: agent.prompt, agentTarget: live ?? agent.target, work, message,
      mention: match.mode === 'mention' ? { admin: match.admin, members: match.members, all: match.all } : null,
      imageText: match.mode === 'image_text' ? { keywords: match.keywords, near: (work?.ocrDetail ?? '').split(',').filter((keyword) => keyword.length > 0) } : null,
    });
  }

  /** The live send target of a stored send target (accountId is a reference); null when it has no live account or chat. */
  private async liveSendTarget(target: AgentScheduleSendTarget): Promise<AgentScheduleSendTarget | null> {
    const resolve = this.options.resolveSendTarget;
    // A stored role reference must never leave this service unresolved: a send to it would fail without a clear error.
    if (!resolve && target.accountId.startsWith('role:')) throw new Error('AGENT_SCHEDULE_ROLE_TARGET_UNRESOLVED: resolveSendTarget is not configured');
    return resolve ? resolve(target) : target;
  }

  /** The stored read targets with live account ids, for a prompt. A target with no live account is left out. */
  private async liveTargets(targets: readonly AgentScheduleTarget[]): Promise<AgentScheduleTarget[]> {
    const resolve = this.options.resolveAccountRef;
    if (!resolve) {
      if (targets.some((target) => target.accountId.startsWith('role:'))) throw new Error('AGENT_SCHEDULE_ROLE_TARGET_UNRESOLVED: resolveAccountRef is not configured');
      return [...targets];
    }
    const live: AgentScheduleTarget[] = [];
    for (const target of targets) {
      const accountId = await resolve(target.accountId);
      if (accountId !== null) live.push({ ...target, accountId });
    }
    return live;
  }

  /**
   * The delivery of a stored schedule with a live line_target account, for a prompt. A target with no live account stays as stored,
   * except a role reference: it never reaches a send instruction, so the prompt gets record_only (no chat delivery).
   */
  private async liveDelivery(delivery: AgentSchedule['delivery']): Promise<AgentSchedule['delivery']> {
    if (delivery.mode !== 'line_target') return delivery;
    const target = await this.liveSendTarget(delivery.target);
    if (target) return { ...delivery, target };
    return delivery.target.accountId.startsWith('role:') ? { mode: 'record_only' } : delivery;
  }

  /**
   * The live send target of a stored Agent send target at the time of a send (forward rules). Throws SCHEDULE_INVALID_TARGET when the
   * reference has no live account or the account has no such chat.
   */
  async resolveAgentSendTarget(target: AgentScheduleSendTarget): Promise<AgentScheduleSendTarget> {
    const live = await this.liveSendTarget(target);
    if (!live) throw new AgentScheduleError('SCHEDULE_INVALID_TARGET', `Unknown or unavailable chat: ${target.chatType}/${target.chatId}`);
    return live;
  }

  private changed(): void {
    this.options.publish?.();
    void this.tick();
  }

  list(): Promise<AgentSchedule[]> { return this.options.store.list(); }
  listExternal(accountIds: readonly string[]): Promise<AgentSchedule[]> { return this.options.store.listExternalScoped?.(accountIds) ?? Promise.resolve([]); }
  listRuns(scheduleId: string, limit = 20): Promise<AgentScheduleRun[]> { return this.options.store.listRuns(scheduleId, limit); }
  listTargets(query: string | undefined, limit = 20, purpose: AgentScheduleTargetPurpose = 'read'): Promise<AgentScheduleTargetOption[]> {
    return this.options.targets ? this.options.targets.list(query, limit, purpose) : Promise.resolve([]);
  }

  /**
   * Preview of a new_messages form: reads and evaluates the latest window that ends now. A delivery of the form (resolved to the live account) removes the own lists, as a real run does; with none, no message is removed as own. It never sends, never creates a job and never
   * writes a run.
   */
  async previewNewMessages(input: AgentSchedulePreviewNewMessagesRequest): Promise<AgentSchedulePreviewNewMessagesOutput> {
    const targets = await this.resolveTargets(input.targets);
    const to = this.now();
    const window = computeScheduleWindow({ window: input.window, recurrence: input.recurrence ?? { kind: 'daily', time: '00:00' }, scheduledFor: to,
      previousSubmittedFor: null });
    const { evaluation, incomplete } = await this.evaluateNewMessages(input.task, targets, window, await this.ownDelivery(input.delivery ?? null));
    return {
      from: window.from.toISOString(), to: window.to.toISOString(),
      chats: evaluation.chats.map((chat) => ({ accountId: chat.accountId, chatType: chat.chatType, chatId: chat.chatId, title: chat.title,
        messageCount: chat.messageCount, senderCount: chat.senderCount, action: chat.action, text: chat.text })),
      messageCount: evaluation.messageCount, chatCount: evaluation.chatCount, listedChars: evaluation.listedChars, incomplete,
    };
  }

  /** The Primary Admin's direct chat with the Agent account now, or null (also when the lookup fails). */
  async primaryAdminChat(): Promise<AgentSchedulePrimaryAdminChat | null> {
    try { return await this.options.primaryAdminChat?.() ?? null; } catch (error) { this.options.onError?.(error); return null; }
  }

  private async resolveTargets(targets: readonly AgentScheduleTarget[], purpose: AgentScheduleTargetPurpose = 'read'): Promise<AgentScheduleTarget[]> {
    if (targets.length === 0 || !this.options.targets) return [...targets];
    return this.options.targets.resolve(targets, purpose);
  }

  /** A message_forward task with its Agent action target checked as an Agent send target; other tasks are returned as they are. */
  private async resolveForwardTask(task: AgentScheduleTask): Promise<AgentScheduleTask> {
    if (task.type !== 'message_forward' || !task.actions?.agent) return task;
    return { ...task, actions: { ...task.actions, agent: { ...task.actions.agent, target: await this.resolveSendTarget(task.actions.agent.target) } } };
  }

  private async resolveSendTarget(target: AgentScheduleSendTarget): Promise<AgentScheduleSendTarget> {
    const resolved = this.options.targets ? (await this.options.targets.resolve([target], 'delivery'))[0]! : target;
    if (resolved.chatType !== 'direct' && resolved.chatType !== 'group' && resolved.chatType !== 'room' && resolved.chatType !== 'community') {
      throw new AgentScheduleError('SCHEDULE_INVALID_TARGET', `Unknown or unavailable chat: ${resolved.chatType}/${resolved.chatId}`);
    }
    return { ...resolved, chatType: resolved.chatType };
  }

  async create(input: AgentScheduleCreateInput): Promise<AgentSchedule> {
    return this.createWithAccountScope(input, null);
  }

  async createExternal(input: AgentScheduleCreateInput, accountScope: readonly string[], signal?: AbortSignal): Promise<AgentSchedule> {
    const scope = [...new Set(accountScope)];
    const required = await this.liveAccountIds(this.scheduleTargetAccounts(input.targets, input.delivery, input.task));
    if (input.task.type === 'message_forward' && input.targets.length === 0) throw this.emptyForwardScopeError();
    if (required.some((accountId) => !scope.includes(accountId))) {
      throw new AgentScheduleError('SCHEDULE_INVALID_TARGET', 'Schedule target is outside its authorized account scope.');
    }
    return this.createWithAccountScope(input, scope, signal);
  }

  private async createWithAccountScope(input: AgentScheduleCreateInput, accountScope: readonly string[] | null, signal?: AbortSignal): Promise<AgentSchedule> {
    const invalid = agentScheduleShapeError({ prompt: input.prompt, targets: input.targets, task: input.task, delivery: input.delivery,
      recurrence: input.recurrence, provider: input.provider, resident: input.resident, residentRestartHours: input.residentRestartHours });
    if (invalid) throw new AgentScheduleError('SCHEDULE_INVALID', invalid);
    const resolved: AgentScheduleCreateInput = {
      ...input,
      task: await this.resolveForwardTask(input.task),
      targets: await this.resolveTargets(input.targets),
      delivery: input.delivery.mode === 'line_target' ? { mode: 'line_target', target: await this.resolveSendTarget(input.delivery.target) } : input.delivery,
    };
    await this.options.targets?.validateForward?.(resolved);
    if (signal?.aborted) throw signal.reason ?? new Error('Schedule request cancelled before database mutation.');
    const schedule = await this.options.store.create(resolved, this.now(), accountScope);
    this.changed();
    return schedule;
  }

  async update(scheduleId: string, rawPatch: AgentScheduleUpdatePatch): Promise<AgentSchedule> {
    const current = await this.options.store.get(scheduleId);
    if (!current) throw new AgentScheduleError('SCHEDULE_NOT_FOUND', 'Schedule not found.');
    // A patch that does not name `resident` and makes a resident schedule not eligible (Codex, a program task, `once`) clears the option.
    const patch = clearIneligibleResident(current, rawPatch);
    const resident = patch.resident ?? current.resident;
    const invalid = agentScheduleShapeError({
      prompt: patch.prompt ?? current.prompt, targets: patch.targets ?? current.targets, task: patch.task ?? current.task,
      delivery: patch.delivery ?? current.delivery, recurrence: patch.recurrence ?? current.recurrence, provider: patch.provider ?? current.provider, resident,
      residentRestartHours: resident ? patch.residentRestartHours ?? current.residentRestartHours : patch.residentRestartHours ?? null });
    if (invalid) throw new AgentScheduleError('SCHEDULE_INVALID', invalid);
    const resolved: AgentScheduleUpdatePatch = { ...patch };
    if (patch.task) resolved.task = await this.resolveForwardTask(patch.task);
    if (patch.targets) resolved.targets = await this.resolveTargets(patch.targets);
    if (patch.delivery?.mode === 'line_target') {
      resolved.delivery = { mode: 'line_target', target: await this.resolveSendTarget(patch.delivery.target) };
    }
    await this.options.targets?.validateForward?.({targets:resolved.targets??current.targets,task:resolved.task??current.task,delivery:resolved.delivery??current.delivery});
    const schedule = await this.options.store.update(scheduleId, resolved, this.now());
    if (residentProcessChanged(current, schedule)) this.retireResident(scheduleId);
    this.changed();
    return schedule;
  }

  async updateExternal(scheduleId: string, patch: AgentScheduleUpdatePatch, allowedAccountIds: readonly string[], signal?: AbortSignal): Promise<AgentSchedule> {
    const required = await this.liveAccountIds(this.scheduleTargetAccounts(patch.targets, patch.delivery, patch.task));
    if (required.some((accountId) => !allowedAccountIds.includes(accountId))) {
      throw new AgentScheduleError('SCHEDULE_INVALID_TARGET', 'Schedule target is outside its authorized account scope.');
    }
    const resolved: AgentScheduleUpdatePatch = { ...patch };
    if (patch.task) resolved.task = await this.resolveForwardTask(patch.task);
    if (patch.targets) resolved.targets = await this.resolveTargets(patch.targets);
    if (patch.delivery?.mode === 'line_target') {
      resolved.delivery = { mode: 'line_target', target: await this.resolveSendTarget(patch.delivery.target) };
    }
    const current=await this.options.store.get(scheduleId);
    if (current && (resolved.task ?? current.task).type === 'message_forward' && (resolved.targets ?? current.targets).length === 0) throw this.emptyForwardScopeError();
    if(current) await this.options.targets?.validateForward?.({targets:resolved.targets??current.targets,task:resolved.task??current.task,delivery:resolved.delivery??current.delivery});
    if (!this.options.store.updateExternalScoped) throw new AgentScheduleError('SCHEDULE_NOT_FOUND', 'Schedule not found.');
    if (signal?.aborted) throw signal.reason ?? new Error('Schedule request cancelled before database mutation.');
    const schedule = await this.options.store.updateExternalScoped(scheduleId, resolved, allowedAccountIds, required, this.now());
    if (current && residentProcessChanged(current, schedule)) this.retireResident(scheduleId);
    this.changed();
    return schedule;
  }

  async delete(scheduleId: string): Promise<boolean> {
    const deleted = await this.options.store.delete(scheduleId);
    if (deleted) { this.retireResident(scheduleId, true); this.options.publish?.(); }
    return deleted;
  }

  async deleteExternal(scheduleId: string, allowedAccountIds: readonly string[], signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) throw signal.reason ?? new Error('Schedule request cancelled before database mutation.');
    const deleted = await this.options.store.deleteExternalScoped?.(scheduleId, allowedAccountIds) ?? false;
    if (deleted) { this.retireResident(scheduleId, true); this.changed(); }
    return deleted;
  }

  /** An external rule with no source chats would read every chat, so it needs explicit source chats inside its authorized scope. */
  private emptyForwardScopeError(): AgentScheduleError {
    return new AgentScheduleError('SCHEDULE_INVALID_TARGET', 'A forwarding rule of an external caller needs explicit source chats inside its authorized account scope.');
  }

  /** Account references or live ids of a caller become live ids for the compare with an authorized scope. A reference with no live account stays as it is. */
  private async liveAccountIds(accountIds: readonly string[]): Promise<string[]> {
    const resolve = this.options.resolveAccountRef;
    if (!resolve) return [...accountIds];
    return [...new Set(await Promise.all(accountIds.map(async (accountId) => await resolve(accountId) ?? accountId)))];
  }

  private scheduleTargetAccounts(targets: readonly AgentScheduleTarget[] | undefined, delivery: AgentSchedule['delivery'] | undefined, task?: AgentScheduleTask): string[] {
    const agentTarget = task?.type === 'message_forward' ? task.actions?.agent?.target : undefined;
    return [...new Set([...(targets ?? []).map((target) => target.accountId), ...(delivery?.mode === 'line_target' ? [delivery.target.accountId] : []),
      ...(agentTarget ? [agentTarget.accountId] : [])])];
  }
}
