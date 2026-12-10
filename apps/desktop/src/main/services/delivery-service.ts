import { randomUUID } from 'node:crypto';
import type { LineWorkerCommand, LineWorkerEvent, OutgoingMention, WorkerBinding } from '@line-agent/contracts';
import { diagnosticFailure, OUTGOING_MENTIONS_MAX, type SafeDiagnostic } from '@line-agent/contracts';
import type { AgentJob, ChatMentionCandidates, ClaimedLineDelivery, DeliverySegment, ChatTailMessage } from '@line-agent/database';
import { mentionMidPattern, resolveAgentMentions } from './agent-mentions.js';
import { ChatSendQueue } from './chat-send-queue.js';

/** The key of the send queue of one chat. */
function chatSendKey(accountId: string, chatType: string, chatId: string): string {
  return JSON.stringify([accountId, chatType, chatId]);
}

const DEFAULT_LIMIT = 4900;
const RECOVERY_PAGE_SIZE = 32;
const MAX_RECOVERY_SCOPES = 4;
const MAX_QUEUED_RECOVERY_SCOPES = 64;
const MAX_SEND_SCOPES = 4;
const SHUTDOWN_DRAIN_MS = 5000;
const MAX_TEXT_UNITS = 5000;
/** The number of newest chat messages that the mention continuity check reads. */
const CHAT_TAIL_LIMIT = 50;

/** The first line of each part that begins at a length cut. The label and its line break count in the limit. */
export const CONTINUATION_LABEL = '【接續】\n';

/**
 * Cuts a text into parts of at most `limit` characters. A part that begins at a length cut starts with CONTINUATION_LABEL. A part that begins
 * at the start of the text or at a code fence boundary has no label. In a long fence that is cut, the label comes before the opening fence line.
 */
export function splitDeliveryText(text: string, limit = DEFAULT_LIMIT): string[] {
  if (limit < 24) throw new Error('Delivery limit is too small');
  if (!text) return [];
  const parts: string[] = [];
  const splitPlain = (value: string) => {
    for (let start = 0; start < value.length;) {
      const label = start > 0 ? CONTINUATION_LABEL : '';
      let end = Math.min(value.length, start + limit - label.length);
      if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1]!)) end--;
      parts.push(label + value.slice(start, end));
      start = end;
    }
  };
  const fences = /(^|\n)```([^\n]*)\n([\s\S]*?)\n```(?=\n|$)/g;
  let position = 0;
  for (const match of text.matchAll(fences)) {
    const start = match.index!;
    if (start > position) splitPlain(text.slice(position, start));
    const leading = match[1]!;
    const open = `\`\`\`${match[2]}\n`;
    const close = '\n```';
    const body = match[3]!;
    if (match[0].length <= limit) parts.push(match[0]);
    else {
      for (let offset = 0; offset < body.length;) {
        const prefix = (offset === 0 ? leading : CONTINUATION_LABEL) + open;
        const capacity = limit - prefix.length - close.length;
        if (capacity < 1) throw new Error('Delivery limit cannot fit the code fence');
        const end = Math.min(body.length, offset + capacity);
        parts.push(prefix + body.slice(offset, end) + close);
        offset = end;
      }
    }
    position = start + match[0].length;
  }
  if (position < text.length) splitPlain(text.slice(position));
  return parts;
}

interface DeliveryRepository {
  getJob(jobId: string): Promise<AgentJob | null>;
  listDeliveries(jobId: string): Promise<DeliverySegment[]>;
  claimLineDelivery(jobId: string, partIndex: number, expectedEpoch: number): Promise<ClaimedLineDelivery | null>;
  markDeliverySent(jobId: string, partIndex: number, lineMessageId: string): Promise<boolean>;
  markDeliveryUnknown(jobId: string, partIndex: number): Promise<boolean>;
  /**
   * Commits the send-attempt marker of the job (agent_jobs.send_tried_at). `sendInterim` calls it BEFORE the send, so a send that LINE accepted
   * before a crash still leaves the marker that the restart rerun check reads. AgentRepository provides it.
   */
  markJobSendTried?(jobId: string): Promise<void>;
  /** The community chat (m...) of a thread, or null when the thread is unknown. Needed for every send to a thread. */
  resolveThreadParent?(accountId: string, threadChatId: string): Promise<string | null>;
  /** Group members the Agent may mention (names as shown in the chat history) and the Agent's own MID. */
  listMentionCandidates?(accountId: string, chatType: string, chatId: string): Promise<ChatMentionCandidates>;
  /** The newest messages of the chat, newest first. The mention continuity check reads them. */
  listChatTail?(accountId: string, chatType: string, chatId: string, limit: number): Promise<ChatTailMessage[]>;
  /** The MID of the person who sent the message that started the job. */
  getJobSender?(jobId: string): Promise<string | null>;
  /** The inbound messages that the job answers, oldest first (its Turn, or its source message). The first is the default subject. */
  listJobMessageIds?(jobId: string): Promise<string[]>;
  listPendingLineDeliveryJobs?(accountId: string | undefined, afterJobId: string | undefined, limit: number): Promise<string[]>;
}

type SendCommand = Extract<LineWorkerCommand, { type: 'sendText' }>;
type SendResult = Extract<LineWorkerEvent, { type: 'sendResult' }>;
interface DeliveryWorker {
  binding(accountId: string): Promise<(WorkerBinding & { mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED' }) | null>;
  waitModeAck?(accountId: string, mode: 'ACTIVE_CONTROL', timeoutMs: number): Promise<boolean>;
  send(command: SendCommand, signal?: AbortSignal): Promise<SendResult>;
}

export class DeliveryService {
  private readonly controller = new AbortController();
  private readonly recoveries = new Map<string, { promise: Promise<void>; resolve(): void; reject(error: unknown): void; rerun: boolean }>();
  private readonly queuedRecoveries = new Map<string, { promise: Promise<void>; resolve(): void; reject(error: unknown): void; rerun: boolean }>();
  private readonly recoveryQueue: string[] = [];
  private readonly activeSendAccounts = new Set<string>();
  private readonly deferredAccounts = new Set<string>();
  private readonly activeJobs = new Map<string, Promise<void>>();
  private globalRecoveryNeeded = false;
  private deferredRecoveryInFlight = false;
  private stopping = false;
  constructor(private readonly repository: DeliveryRepository, private readonly worker: DeliveryWorker,
    private readonly canWriteLine: (accountId: string) => Promise<boolean> = async () => true,
    private readonly onDiagnostic?: (diagnostic: SafeDiagnostic, identity?: import('@line-agent/contracts').DiagnosticIdentity) => void,
    /** Applied to the text of each segment just before it is sent to LINE (the app paths are replaced by labels). */
    private readonly redactText?: (text: string, workspacePath: string | null) => Promise<string> | string,
    /** The Output Gate of the conversation runtime. Without it every interim text goes out (the old path). */
    private readonly outputGate?: { check(jobId: string): Promise<'send' | 'drop'> },
    /** The one ordered send queue per chat. A test can give one with its own gap. */
    private readonly sendQueue: ChatSendQueue = new ChatSendQueue()) {}

  private reportFailure(stage: SafeDiagnostic['stage'], error?: unknown, outcome: 'failed' | 'unknown' = 'failed', identity?: import('@line-agent/contracts').DiagnosticIdentity): void {
    try { this.onDiagnostic?.(diagnosticFailure('delivery', stage, error, outcome), identity); } catch { /* Preserve durable delivery behavior. */ }
  }

  private gateOpen = true;

  /** The current subject of a running job after a steer echo (memory only). A job without an entry has its default subject. */
  private readonly jobSubjects = new Map<string, string>();

  /** The steer echo made `messageId` the subject of the job: this segment and the later sends of the job answer it. */
  setJobSubject(jobId: string, messageId: string): void {
    this.jobSubjects.delete(jobId);
    this.jobSubjects.set(jobId, messageId);
    if (this.jobSubjects.size > 256) this.jobSubjects.delete(this.jobSubjects.keys().next().value!);
  }

  /** The subject of a send of the job: the explicit one, else the current one of the job, else the first message of its Turn (its source message without a Turn). */
  private async subjectOf(jobId: string, explicit?: string | null): Promise<string | null> {
    if (explicit) return explicit;
    const current = this.jobSubjects.get(jobId);
    if (current) return current;
    try { return (await this.repository.listJobMessageIds?.(jobId))?.[0] ?? null; } catch (error) {
      this.reportFailure('execute', error, 'failed', { jobId });
      return null;
    }
  }

  /** While the gate is closed (the restart pass is not finished) no delivery is claimed or sent; `openGate` scans all pending deliveries. */
  closeGate(): void { this.gateOpen = false; }

  openGate(): void {
    if (this.gateOpen) return;
    this.gateOpen = true;
    if (!this.stopping) void this.recoverPending().catch((error: unknown) => this.reportFailure('recover', error, 'failed', { background: true }));
  }

  recoverPending(accountId?: string): Promise<void> {
    if (this.stopping || !this.gateOpen || !this.repository.listPendingLineDeliveryJobs) return Promise.resolve();
    let scope = accountId ?? '*';
    const running = this.recoveries.get(scope);
    if (running) { running.rerun = true; return running.promise; }
    const queued = this.queuedRecoveries.get(scope);
    if (queued) return queued.promise;
    // Keep one reserved wildcard slot for overflow so omitted account scopes
    // are eventually rediscovered from durable pending rows.
    if (scope !== '*' && this.recoveryQueue.length >= MAX_QUEUED_RECOVERY_SCOPES) scope = '*';
    const wildcardRunning = this.recoveries.get(scope);
    if (wildcardRunning) { wildcardRunning.rerun = true; return wildcardRunning.promise; }
    const wildcardQueued = this.queuedRecoveries.get(scope);
    if (wildcardQueued) return wildcardQueued.promise;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
    this.queuedRecoveries.set(scope, { promise, resolve, reject, rerun: false });
    this.recoveryQueue.push(scope);
    this.pumpRecoveries();
    return promise;
  }

  private pumpRecoveries(): void {
    while (!this.stopping && this.recoveries.size < MAX_RECOVERY_SCOPES && this.recoveryQueue.length) {
      const scope = this.recoveryQueue.shift()!;
      const queued = this.queuedRecoveries.get(scope);
      if (!queued) continue;
      this.queuedRecoveries.delete(scope);
      this.recoveries.set(scope, queued);
      void (async () => {
        try {
          do {
            queued.rerun = false;
            await this.scanPending(scope === '*' ? undefined : scope);
          } while (!this.stopping && queued.rerun);
          queued.resolve();
        } catch (error) { queued.reject(error); }
        finally {
          if (this.recoveries.get(scope) === queued) this.recoveries.delete(scope);
          this.pumpRecoveries();
        }
      })();
    }
  }

  private async scanPending(accountId?: string): Promise<void> {
    const list = this.repository.listPendingLineDeliveryJobs;
    if (!list) return;
    let cursor: string | undefined;
    while (!this.stopping) {
      const jobIds = await list.call(this.repository, accountId, cursor, RECOVERY_PAGE_SIZE);
      if (this.stopping || !jobIds.length) return;
      for (const jobId of jobIds) {
        if (this.stopping) return;
        await this.deliverCompletedJob(jobId);
      }
      cursor = jobIds.at(-1);
      if (!cursor || jobIds.length < RECOVERY_PAGE_SIZE) return;
    }
  }

  private drainDeferredAccounts(): void {
    if (this.stopping || this.deferredRecoveryInFlight || this.activeSendAccounts.size >= MAX_SEND_SCOPES) return;
    const nextAccount = [...this.deferredAccounts].find((accountId) => !this.activeSendAccounts.has(accountId));
    if (nextAccount) {
      this.deferredAccounts.delete(nextAccount);
      this.deferredRecoveryInFlight = true;
      void this.recoverPending(nextAccount).catch((error: unknown) => this.reportFailure('recover', error, 'failed', { accountId: nextAccount, background: true })).finally(() => {
        this.deferredRecoveryInFlight = false;
        this.drainDeferredAccounts();
      });
      return;
    }
    if (this.globalRecoveryNeeded) {
      this.globalRecoveryNeeded = false;
      void this.recoverPending().catch((error: unknown) => this.reportFailure('recover', error, 'failed', { background: true }));
    }
  }

  deliverCompletedJob(jobId: string): Promise<void> {
    if (this.stopping || !this.gateOpen) return Promise.resolve();
    const active = this.activeJobs.get(jobId);
    if (active) return active;
    const operation = this.deliverJob(jobId).catch((error: unknown) => {
      if (!this.stopping) this.reportFailure('execute', error, 'failed', { jobId });
      throw error;
    });
    this.activeJobs.set(jobId, operation);
    void operation.finally(() => { if (this.activeJobs.get(jobId) === operation) this.activeJobs.delete(jobId); }).catch(() => undefined);
    return operation;
  }

  private async deliverJob(jobId: string): Promise<void> {
    const job = await this.repository.getJob(jobId);
    if (!job || job.sourceType !== 'line' || job.creationEpoch === null || this.stopping) return;
    if (!await this.canWriteLine(job.accountId)) return;
    const binding = await this.worker.binding(job.accountId);
    const acknowledged = !this.worker.waitModeAck || await this.worker.waitModeAck(job.accountId, 'ACTIVE_CONTROL', 0);
    if (!binding || binding.mode !== 'ACTIVE_CONTROL' || !acknowledged) return;
    if (this.activeSendAccounts.has(job.accountId) || this.activeSendAccounts.size >= MAX_SEND_SCOPES) {
      if (this.deferredAccounts.size < MAX_QUEUED_RECOVERY_SCOPES) this.deferredAccounts.add(job.accountId);
      else this.globalRecoveryNeeded = true;
      return;
    }
    this.activeSendAccounts.add(job.accountId);
    try {
      const segments = await this.repository.listDeliveries(jobId);
      const subject = await this.subjectOf(jobId);
      for (const segment of segments) {
        if (this.stopping || segment.status !== 'pending') continue;
        let confirmedSend = false;
        // The final text takes its turn in the send queue of the chat, behind the segments of the same job that are queued already.
        // The claim, the checks and the send all run at that turn. The reply quote is decided at that turn (the subject of the job).
        const step = await this.sendQueue.enqueue<'stop' | 'next'>({ chatKey: chatSendKey(job.accountId, job.chatType, job.chatId), jobId, kind: 'final',
          subjectMessageId: subject, confirmed: () => confirmedSend,
          send: async (replyTo) => {
        if (this.stopping) return 'stop';
        if (!await this.canWriteLine(job.accountId)) return 'stop';
        const claimed = await this.repository.claimLineDelivery(jobId, segment.partIndex, binding.controlEpoch);
        if (!claimed) return 'stop';
        const fresh = await this.worker.binding(claimed.accountId);
        if (!fresh || fresh.mode !== 'ACTIVE_CONTROL' || fresh.controlEpoch !== claimed.controlEpoch
          || fresh.workerInstanceId !== binding.workerInstanceId
          || (this.worker.waitModeAck && !await this.worker.waitModeAck(claimed.accountId, 'ACTIVE_CONTROL', 0))) {
          await this.repository.markDeliveryUnknown(jobId, segment.partIndex);
          return 'next';
        }
        const requestId = randomUUID();
        let text = claimed.text;
        if (this.redactText) {
          try { text = await this.redactText(claimed.text, job.workspacePath); } catch (error) { this.reportFailure('execute', error, 'failed', { accountId: claimed.accountId }); }
        }
        const planned = await this.mentionsFor(claimed.accountId, claimed.chatType, claimed.chatId, text, segment.partIndex === 0 ? jobId : null);
        text = planned.text;
        const mentions = planned.mentions;
        // A thread send needs the community chat of the thread. Without it nothing is sent.
        const parent = await this.threadParentFor(claimed.accountId, claimed.chatType, claimed.chatId);
        if (parent === 'missing') {
          this.reportFailure('execute', undefined, 'failed', { jobId, accountId: claimed.accountId, requestId, workerInstanceId: fresh.workerInstanceId });
          await this.repository.markDeliveryUnknown(jobId, segment.partIndex);
          return 'next';
        }
        try {
          const sendStartedAt = Date.now();
          const result = await this.worker.send({ type: 'sendText', accountId: claimed.accountId,
            chatType: claimed.chatType, chatId: claimed.chatId, workerInstanceId: fresh.workerInstanceId,
            controlEpoch: fresh.controlEpoch, requestId, text, replyToMessageId: replyTo,
            ...(parent === null ? {} : { parentChatId: parent }),
            ...(mentions.length > 0 ? { mentions } : {}) }, this.controller.signal);
          if (result.requestId === requestId && result.accountId === claimed.accountId
            && result.workerInstanceId === fresh.workerInstanceId && result.controlEpoch === fresh.controlEpoch
            && result.status === 'sent' && result.messageId) {
            confirmedSend = true;
            this.rememberAddressed(claimed.accountId, claimed.chatType, claimed.chatId, planned.addressee, sendStartedAt);
            await this.repository.markDeliverySent(jobId, segment.partIndex, result.messageId);
          } else {
            this.reportFailure('response', undefined, 'unknown', { jobId, accountId: claimed.accountId, requestId, workerInstanceId: fresh.workerInstanceId });
            await this.repository.markDeliveryUnknown(jobId, segment.partIndex);
          }
        } catch (error) {
          this.reportFailure('execute', error, 'unknown', { jobId, accountId: claimed.accountId, requestId, workerInstanceId: fresh.workerInstanceId });
          await this.repository.markDeliveryUnknown(jobId, segment.partIndex);
        }
        return 'next';
          } });
        if (step === 'stop') return;
      }
    } finally {
      this.jobSubjects.delete(jobId);
      this.activeSendAccounts.delete(job.accountId);
      this.drainDeferredAccounts();
    }
  }

  /**
   * Sends the text of one step of a RUNNING LINE job at once as its own message (an interim segment). It uses the send path of the
   * final reply: the same write check, binding check, redaction, mentions and worker command, and no quote (`replyToMessageId` null).
   * It sends nothing unless the job is still `running` in the control epoch of its creation. It keeps no delivery row: the caller
   * stores the segment. Returns true only when LINE confirmed the send. A failure is a diagnostic and never throws.
   */
  async sendInterim(jobId: string, text: string, firstOfRun: boolean, kind: 'answer' | 'progress' = 'progress'): Promise<boolean> {
    return (await this.sendInterimOutcome(jobId, text, firstOfRun, kind)) === 'sent';
  }

  /**
   * The same send as `sendInterim` with a result that tells a drop apart from a failure: `sent` (LINE confirmed), `dropped` (the Output Gate
   * refused the text, or the job ended before the turn of this send in the chat queue: nothing was sent, no marker, no delivery row) or `failed`.
   * The send waits in the one send queue of its chat (an `answer` goes before the queued `progress` sends).
   */
  async sendInterimOutcome(jobId: string, text: string, firstOfRun: boolean, kind: 'answer' | 'progress' = 'progress',
    subjectMessageId?: string): Promise<'sent' | 'dropped' | 'failed'> {
    if (this.stopping || !text.trim()) return 'failed';
    let chatKey: string;
    try {
      const job = await this.repository.getJob(jobId);
      if (!job || job.sourceType !== 'line' || job.status !== 'running' || job.creationEpoch === null) return 'failed';
      chatKey = chatSendKey(job.accountId, job.chatType, job.chatId);
    } catch (error) {
      this.reportFailure('execute', error, 'failed', { jobId });
      return 'failed';
    }
    try {
      // `subjectMessageId` (reply_item) names one message of the Turn; without it the send answers the current subject of the job.
      const subject = await this.subjectOf(jobId, subjectMessageId);
      return await this.sendQueue.enqueue<'sent' | 'dropped' | 'failed'>({ chatKey, jobId, kind, text, subjectMessageId: subject, confirmed: (outcome) => outcome === 'sent',
        send: (replyTo) => this.sendInterimNow(jobId, text, firstOfRun, replyTo) });
    } catch (error) {
      this.reportFailure('execute', error, 'failed', { jobId });
      return 'failed';
    }
  }

  /** The queued sends of a job that is interrupted or cancelled are not sent (the send in progress finishes). */
  dropQueuedSends(jobId: string): void { this.sendQueue.dropJob(jobId); }

  private async sendInterimNow(jobId: string, text: string, firstOfRun: boolean, replyTo: string | null): Promise<'sent' | 'dropped' | 'failed'> {
    if (this.stopping) return 'failed';
    try {
      const job = await this.repository.getJob(jobId);
      if (!job || job.sourceType !== 'line' || job.status !== 'running' || job.creationEpoch === null) return 'failed';
      if (!await this.canWriteLine(job.accountId)) return 'failed';
      const binding = await this.worker.binding(job.accountId);
      const acknowledged = !this.worker.waitModeAck || await this.worker.waitModeAck(job.accountId, 'ACTIVE_CONTROL', 0);
      if (!binding || binding.mode !== 'ACTIVE_CONTROL' || binding.controlEpoch !== job.creationEpoch || !acknowledged) return 'failed';
      // The Output Gate (design 14): a text of a replaced or stopped generation, or one that a new message still blocks, is not sent.
      if (this.outputGate && await this.outputGate.check(jobId) === 'drop') return 'dropped';
      let sendText = text;
      if (this.redactText) {
        try { sendText = await this.redactText(text, job.workspacePath); } catch (error) { this.reportFailure('execute', error, 'failed', { accountId: job.accountId }); }
      }
      const planned = await this.mentionsFor(job.accountId, job.chatType, job.chatId, sendText, firstOfRun ? jobId : null);
      const parent = await this.threadParentFor(job.accountId, job.chatType, job.chatId);
      if (parent === 'missing') { this.reportFailure('execute', undefined, 'failed', { jobId }); return 'failed'; }
      const requestId = randomUUID();
      // The job may have ended while the text was prepared: check again just before the send.
      if (this.stopping || (await this.repository.getJob(jobId))?.status !== 'running') return 'failed';
      // The marker is committed before the send. A marker that cannot be stored means no send (a send without a marker could repeat after a restart).
      try { await this.repository.markJobSendTried?.(jobId); } catch (error) { this.reportFailure('persist', error, 'failed', { jobId }); return 'failed'; }
      try {
        const sendStartedAt = Date.now();
        const result = await this.worker.send({ type: 'sendText', accountId: job.accountId, chatType: job.chatType, chatId: job.chatId,
          workerInstanceId: binding.workerInstanceId, controlEpoch: binding.controlEpoch, requestId, text: planned.text, replyToMessageId: replyTo,
          ...(parent === null ? {} : { parentChatId: parent }),
          ...(planned.mentions.length > 0 ? { mentions: planned.mentions } : {}) }, this.controller.signal);
        if (result.requestId === requestId && result.accountId === job.accountId && result.workerInstanceId === binding.workerInstanceId
          && result.controlEpoch === binding.controlEpoch && result.status === 'sent' && result.messageId) {
          this.rememberAddressed(job.accountId, job.chatType, job.chatId, planned.addressee, sendStartedAt);
          return 'sent';
        }
        this.reportFailure('response', undefined, 'unknown', { jobId, accountId: job.accountId, requestId, workerInstanceId: binding.workerInstanceId });
      } catch (error) {
        this.reportFailure('execute', error, 'unknown', { jobId, accountId: job.accountId, requestId, workerInstanceId: binding.workerInstanceId });
      }
    } catch (error) {
      this.reportFailure('execute', error, 'failed', { jobId });
    }
    return 'failed';
  }

  /**
   * LINE mentions for the `@name` text of one group or room segment. A lookup failure only means the text goes out unmentioned;
   * it never blocks or fails the delivery. One-to-one chats never mention. The mentions are derived from the segment text at
   * send time, so a segment is claimed and sent at most once and needs no stored copy.
   */
  /**
   * The community chat for a send: null for any chat that is not a thread (no field is sent), the community chat of a thread, or
   * 'missing' when a thread has no stored community chat (or the lookup fails): that send does not start.
   */
  private async threadParentFor(accountId: string, chatType: string, chatId: string): Promise<string | null | 'missing'> {
    if (chatType !== 'thread') return null;
    try { return await this.repository.resolveThreadParent?.(accountId, chatId) ?? 'missing'; } catch { return 'missing'; }
  }

  private async mentionsFor(accountId: string, chatType: string, chatId: string, text: string, replyJobId: string | null): Promise<{ text: string; mentions: OutgoingMention[]; addressee: string | null }> {
    const plain = { text, mentions: [] as OutgoingMention[], addressee: null as string | null };
    if ((chatType !== 'group' && chatType !== 'room' && chatType !== 'community' && chatType !== 'thread') || !this.repository.listMentionCandidates) return plain;
    const wantsSender = replyJobId !== null && !!this.repository.getJobSender;
    if (!wantsSender && !text.includes('@')) return plain;
    try {
      const { members, selfMid } = await this.repository.listMentionCandidates(accountId, chatType, chatId);
      const resolved = resolveAgentMentions(text, members, selfMid, chatType);
      // The addressee is the person of the mention that the Agent wrote at the start of the segment.
      const lead = resolved.find((mention) => mention.start === 0);
      if (lead) {
        if (!await this.isContinuous(accountId, chatType, chatId, selfMid, lead.userId)) return { text, mentions: resolved, addressee: lead.userId };
        // The Agent addressed the same person in the previous message: remove the leading mention and the space after it.
        const removed = lead.end + (/^\s*/.exec(text.slice(lead.end))?.[0].length ?? 0);
        const rest = text.slice(removed);
        if (!rest.trim()) return { text, mentions: resolved, addressee: lead.userId };
        const others = resolved.filter((mention) => mention !== lead && mention.start >= removed)
          .map((mention) => ({ ...mention, start: mention.start - removed, end: mention.end - removed }));
        // A mention that now starts the text is the addressee of the segment (no second continuity check).
        return { text: rest, mentions: others, addressee: others.find((mention) => mention.start === 0)?.userId ?? lead.userId };
      }
      if (!wantsSender) return { text, mentions: resolved, addressee: null };
      // The first part of a reply starts with a real mention of the person who sent the trigger message.
      let senderMid: string | null = null;
      try { senderMid = await this.repository.getJobSender!(replyJobId!); } catch (error) { this.reportFailure('execute', error, 'failed', { accountId }); }
      const name = members.find((member) => member.mid === senderMid)?.name.trim();
      if (!senderMid || !name || senderMid === selfMid || !mentionMidPattern(chatType).test(senderMid) || resolved.some((mention) => mention.userId === senderMid)) {
        return { text, mentions: resolved, addressee: null };
      }
      const prefix = `@${name} `;
      if (prefix.length + text.length > MAX_TEXT_UNITS) return { text, mentions: resolved, addressee: null };
      // The same person was addressed in the previous message and nobody else spoke since: no prefix.
      if (await this.isContinuous(accountId, chatType, chatId, selfMid, senderMid)) return { text, mentions: resolved, addressee: senderMid };
      const shifted = resolved.map((mention) => ({ ...mention, start: mention.start + prefix.length, end: mention.end + prefix.length }));
      return { text: prefix + text, mentions: [{ start: 0, end: 1 + name.length, userId: senderMid }, ...shifted].slice(0, OUTGOING_MENTIONS_MAX), addressee: senderMid };
    } catch (error) {
      this.reportFailure('execute', error, 'failed', { accountId });
      return plain;
    }
  }

  /** The last addressed message of the Agent per chat that LINE confirmed (memory only). It covers the gap before the DB stores the message. */
  private readonly lastAddressed = new Map<string, { userId: string; at: number }>();

  private rememberAddressed(accountId: string, chatType: string, chatId: string, addressee: string | null, sendStartedAt: number): void {
    if (!addressee) return;
    const key = chatSendKey(accountId, chatType, chatId);
    this.lastAddressed.delete(key);
    this.lastAddressed.set(key, { userId: addressee, at: sendStartedAt });
    if (this.lastAddressed.size > 512) this.lastAddressed.delete(this.lastAddressed.keys().next().value!);
  }

  /**
   * True when the newest addressed message of the Agent in the chat went to `addressee` and no other member spoke after it.
   * Any error or missing data gives false (the mention stays). It never throws.
   */
  private async isContinuous(accountId: string, chatType: string, chatId: string, selfMid: string | null, addressee: string): Promise<boolean> {
    try {
      if (!selfMid || !this.repository.listChatTail) return false;
      const recent = await this.repository.listChatTail(accountId, chatType, chatId, CHAT_TAIL_LIMIT);
      const foreign = (senderId: string | null): boolean => senderId !== null && senderId !== selfMid && senderId !== addressee;
      // Walk from the newest message to the oldest.
      let broken = false;
      let addressed: { userId: string; at: number } | null = null;
      for (const message of recent) {
        if (foreign(message.senderId)) { broken = true; break; }
        if (message.senderId !== selfMid) continue;
        const lead = message.mentionRanges.find((range) => range.start === 0);
        if (lead) { addressed = { userId: lead.userId, at: message.occurredAtMs }; break; }
      }
      const memory = this.lastAddressed.get(chatSendKey(accountId, chatType, chatId));
      if (memory && (!addressed || memory.at > addressed.at)) {
        // The tail must cover memory.at: the whole history was read, or its oldest message is not newer than the record.
        const covered = recent.length < CHAT_TAIL_LIMIT || (recent.at(-1)?.occurredAtMs ?? Infinity) <= memory.at;
        return covered && memory.userId === addressee && !recent.some((message) => foreign(message.senderId) && message.occurredAtMs > memory.at);
      }
      return !broken && addressed !== null && addressed.userId === addressee;
    } catch (error) {
      this.reportFailure('execute', error, 'failed', { accountId });
      return false;
    }
  }

  async shutdown(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.controller.abort();
    for (const queued of this.queuedRecoveries.values()) queued.resolve();
    this.queuedRecoveries.clear();
    this.recoveryQueue.length = 0;
    const active = [...this.recoveries.values()].map((entry) => entry.promise)
      .concat([...this.activeJobs.values()]);
    if (!active.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.allSettled(active), new Promise<void>((resolve) => { timer = setTimeout(resolve, SHUTDOWN_DRAIN_MS); })]);
    } finally { if (timer) clearTimeout(timer); }
  }
}
