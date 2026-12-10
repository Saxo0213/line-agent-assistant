import { randomUUID } from 'node:crypto';
import { diagnosticFailure, toolApprovalMode, type ResumeSessionValidationResult, type SafeDiagnostic } from '@line-agent/contracts';
import { runSegments, SegmentJobState, type SegmentPlanPort, type SegmentRunnerDeps } from './codex-segments.js';
import { AGENT_ROOM_KEY, AGENT_SCHEDULE_QUEUE_KEY, AGENT_TASK_QUEUE_KEY, AGENT_WORKER_LIMITS, AGENT_WORKER_QUEUE_KEY, isAgentScheduleQueueKey, isAgentTaskQueueKey, isAgentWorkerQueueKey, type AgentTaskStatus, AGENT_STATUS_ROTATION_INTERVAL_SECONDS_MAX, AGENT_STATUS_ROTATION_INTERVAL_SECONDS_MIN, AgentProviderSchema, type AgentAttachmentUpload, type AgentEvent, type AgentProvider, type AgentRunRequest, type ReplyConversationKey } from '@line-agent/contracts';
import { fileDownloadedPrompt } from './attachment-follow-up.js';
import { AgentAttachmentError, DEFAULT_ATTACHMENT_PROMPT, attachmentPromptSection, removeJobAttachments, resolveStoredAttachments, storeAttachments, validateUploads, type ResolvedAttachment } from './agent-attachments.js';
import { projectFolderPromptSection } from './project-folder-prompt.js';
import type { AgentReplyPlanPort } from './reply-plan-service.js';
import { unansweredPrompt, type TurnReviewInput } from './conversation/turn-review.js';
import { ReplySectionStream } from './reply-section-stream.js';
import { ChatStatusMarker, type StatusOutcome } from './chat-status-marker.js';
import { AGENT_TASK_SESSION_LOST_LINE } from './agent-task-prompt.js';
import { FREE_MODE_NO_REPLY, isSessionDistillRequestId, memoryPrincipalId, routeKeyFor, type AgentRepository, type AgentTaskSession, type TaskJobRequest, type AgentJob, type AgentJobStatusProjection, type ClaimedAgentJob, type AgentQueueKey, type PendingFailureInput, type PendingTurn, type RouteDecision, type SessionKey } from '@line-agent/database';
import type { WorkspaceAuthority } from './workspace-authority.js';
import { splitDeliveryText } from './delivery-service.js';
import { personaPromptSection } from './agent-persona.js';
import type { ReplyContext, ReplyContextResolver } from './agent-reply-context.js';
import { NO_LOCAL_FILE_MEMORY_RULE, effectiveRunAccess, extensionServerNames, type ResidentReaped, type ResidentSteerResult, type ResidentSubagentEvent, type ResidentTurnOptions } from '@line-agent/agent-bridge';
import { decideSelfHeal, emptyReplyFailure, isBlankCompletion, markAfterSelfHeal, needsLineSendCheck, type FailedAgentEvent, type SelfHealContext } from './agent-self-heal.js';
import { formatAskerLine, formatIdentityBlock, withAgentRoomHistoryHint, withIdentityBlock, withMcpSkill, withOutputChannel, type JobIdentityView } from './mcp-skill.js';
import { buildTranscript, withTranscriptPreamble } from './agent-transcript.js';
import { agentUpgradeNoticeText, type AgentUpgradeNotice } from './agent-upgrade-notice.js';
import { buildResidentPrompt, parseResidentKey, parseScheduleResidentKey, residentIdentity, residentKey, scheduleResidentKey, type ResidentIdentity, type ResidentProvider } from './agent-resident.js';
import { isScheduledRunRequestId } from './agent-schedule-service.js';
import { REQUESTER_LINES, type AgentJobEnvironment, type AgentJobPlan } from './agent-job-environment.js';
import { formatSpeakerBlock } from './speaker-block.js';
import { AgentFailoverTurns, ALL_SOURCES_EXHAUSTED_TEXT, NO_AVAILABLE_SOURCE_TEXT, type FailoverTurnContext, type FailoverTurnStore } from './agent-failover-turns.js';
import { renderReplanPrompt, STALLED_TURN_LINE } from './conversation/turn-prompt.js';
import { executeMemoryCommand, type MemoryCommand } from './memory-command.js';
/** Plan texts T6 and T7 (CliTalkAgent ChatAvailabilityCode user messages); defined in agent-failover-turns.ts. */
export { ALL_SOURCES_EXHAUSTED_TEXT, NO_AVAILABLE_SOURCE_TEXT };
/** The tool policy of a distill run: read only, no file tool, no web tool, no approval prompt. */
const DISTILL_RUN_TOOLS: AgentRunRequest['tools'] = { localTools: false, fileRead: false, fileWrite: false, linkedReadDirs: [], projectDirs: [],
  workspaceRootDir: null, level: 'read_only', webTools: false, interactiveApproval: false, approvalMode: 'none' };
const SCHEDULE_CONTEXT_UNAVAILABLE = '（排程資料讀取失敗：請依上列卡片盡力完成，並在回覆說明缺少什麼。）';

/** Main-owned source of per-job LINEJS MCP capabilities for built-in Agents. */
export interface InternalMcpLauncher {
  /** Mints a per-job capability bound to the live listener, or null when the listener is unavailable. */
  mint(job: {
    jobId: string; accountId: string | null; generation: number;
    /** Set for operator jobs (human card) and member jobs (`mode: 'policy'`); enables the internal permission prompt tool. */
    approval: { sessionKey: string; workspaceRoot: string; mode?: 'operator' | 'policy' } | null;
  }): { endpoint: string; token: string } | null;
  /** Synchronously closes admission and aborts in-flight requests for the job. A resident token stays. */
  release(jobId: string): void;
  /**
   * Binds a job to the token of a resident process. fresh: new token. Not fresh: the old token stays ("rebound").
   * Null when the listener is unavailable, or a not-fresh bind has no slot for the current listener instance.
   */
  bindResident?(input: {
    residentKey: string; fresh: boolean; jobId: string; accountId: string | null; generation: number;
    approval: { sessionKey: string; workspaceRoot: string; mode?: 'operator' | 'policy' } | null;
  }): { endpoint: string; token: string } | { endpoint: string; rebound: true } | null;
  /** Deletes the token of a resident process and aborts its current capability. */
  releaseResident?(residentKey: string): void;
  /** The URL of the running internal MCP listener, or null when it is not running. */
  endpoint?(): string | null;
  /** App-owned Skill guidance text, or null when unavailable. */
  skill(): Promise<string | null>;
  /** Hidden run-time instructions of a schedule-sourced job (request id `schedule:...`), or null when unavailable. */
  scheduleContext?(sourceRequestId: string, jobId: string): Promise<string | null>;
}

/** Stable identity of a provider session generation (key order independent). */
export function approvalSessionKey(sessionKey: object, sessionGeneration: number): string {
  const sorted = Object.fromEntries(Object.entries(sessionKey).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return JSON.stringify({ sessionKey: sorted, sessionGeneration });
}

export const MCP_STATUS_MESSAGES = {
  configured: '已設定，等待工具載入',
  available: 'MCP 可用',
  not_loaded: 'MCP 未載入',
} as const;
export const MCP_OBSERVATION_TIMEOUT_MS = 10_000;
// The system line before the messages of a job that the turn gate released with the mark `stalled`. One definition, shared with the conversation runtime.
export { STALLED_TURN_LINE };

/** Longest time between the release of a turn and the claim of its job. After this time the turn messages are not shown to a later job. */
export const TURN_MESSAGES_TTL_MS = 120_000;

/** The CLI account source that a run uses (the `account` field of the run request). */
export type AgentAccountRef = NonNullable<AgentRunRequest['account']>;

/** Reads of the CLI account sources (AccountSourceRepository satisfies it). */
export interface AgentAccountSources {
  get(sourceId: string): Promise<{ sourceId: string; kind: 'system' | 'managed' } | null>;
  effectiveDefault(provider: AgentProvider): Promise<{ sourceId: string; kind: 'system' | 'managed' }>;
}

/** The router and the pending-turn store of the automatic failover (P5, plan D21 to D26). */
export interface AgentFailover {
  routing: {
    enabled(): Promise<boolean>;
    routeFor(input: { job: AgentJob; sessionKey?: SessionKey; sessionGeneration: number; excluded: readonly string[] }): Promise<RouteDecision>;
  };
  pendingTurns: {
    findByJob(jobId: string): Promise<PendingTurn | null>;
    recordFailure(input: PendingFailureInput): Promise<PendingTurn | null | 'cancelled'>;
    markExhausted(pendingId: string): Promise<boolean>;
  };
  /** Sends a notice text to the LINE chat of the job (provider switch, no source). A failure never fails the job. */
  sendNotice?: (job: ClaimedAgentJob, text: string) => Promise<void>;
  /**
   * What happens after a turn fails on quota, logout or a transient rate limit (P5 B3b). Without it the turns end as before.
   * `store` is the PendingTurnRepository; `currentBinding` gives the worker binding that a continuation of a LINE job must match.
   */
  turns?: { store: FailoverTurnStore; currentBinding?: (job: AgentJob) => Promise<{ workerInstanceId: string; controlEpoch: number } | null> };
}

export interface AgentRunner {
  /**
   * `options.timeoutMs` is a per-run time limit that only a Codex or AGY one-shot run uses (a partial reply is kept at the limit).
   * `options.systemPrompt` is the text that an AGY run appends to the AGY system prompt.
   * `options.judge` makes an AGY run a judge-type run: no MCP, every permission request refused, no partial text at a timeout.
   */
  run(request: AgentRunRequest, options?: { timeoutMs?: number; systemPrompt?: string; judge?: boolean }): AsyncIterable<AgentEvent>;
  queryQuota?(provider: AgentProvider, account?: AgentAccountRef): Promise<unknown>;
  /** Resolves only after the owned process tree has exited. */
  cancel(jobId: string): Promise<void>;
  /** Called with +1 before and -1 after every MCP tool call of the job. */
  noteToolActivity?(jobId: string, delta: 1 | -1): void;
  /** One turn on a resident Claude process (one process per session key). */
  runResident?(request: AgentRunRequest, turn: ResidentTurnOptions): AsyncIterable<AgentEvent>;
  hasResident?(key: string): boolean;
  /** Writes a user line (with the uuid) into the running resident turn of the job. See ResidentHost.steer. */
  steerResident?(key: string, jobId: string, text: string, uuid: string): ResidentSteerResult;
  /** Writes the interrupt request into the running resident turn of the job. False when the job runs no turn on a live process. */
  interruptResident?(key: string, jobId: string): boolean;
  /** Kills and removes the resident process of one key. The job status does not change. */
  resetResident?(key: string): void;
  /** True when a Codex member job can start its permission hook. Absent means false: such a job is treated as chat-only. */
  hasCodexPermissionHook?(): boolean;
  /** Kills and removes each resident that the predicate accepts. */
  resetResidents?(predicate: (key: string) => boolean): number;
  /** Marks each accepted resident stale: an idle one closes now, a busy one at the end of its turn. */
  markResidentsStale?(predicate: (key: string) => boolean): number;
  /** Subscribes to the close of a resident process (reap, reset, exit). Returns the unsubscribe function. */
  onResidentClosed?(listener: (event: { key: string }) => void): (() => void) | void;
  /** Subscribes to a resident spawn at the limit when no resident can be reaped. Returns the unsubscribe function. */
  onResidentCapacityExceeded?(listener: (event: { key: string; live: number; max: number }) => void): (() => void) | void;
  /** Subscribes to the idle reap of a resident process (Auto-Slim input). Returns the unsubscribe function. */
  onResidentReaped?(listener: (event: ResidentReaped) => void): (() => void) | void;
  /** The snapshots of the live resident processes whose key the predicate accepts (checkpoint_session reads the Turn count). */
  residentInfos?(predicate: (key: string) => boolean): Array<{ key: string; turnsCompleted: number; currentJobId: string | undefined; openSubagents?: number; spawnedAt?: number }>;
  /** Sets the checkpoint flag of a live resident process (in memory). False when the process is not live. */
  armResidentCheckpoint?(key: string, nowMs: number): boolean;
  /** Subscribes to the result of a resident turn that no job started. The texts are ready to deliver. */
  onAutonomousReply?(listener: (event: { key: string; texts: string[] }) => void): (() => void) | void;
  /** Sets the check that tells if a resident key has a chat to deliver an autonomous reply to. */
  setRelayTarget?(hasTarget: (key: string) => boolean): void;
  /** Subscribes to the background sub-agents of resident Claude processes (started, ended, interrupted). Returns the unsubscribe function. */
  onSubagentEvent?(listener: (event: ResidentSubagentEvent) => void): (() => void) | void;
}

/** The part of AgentWorkerRepository that the Claude sub-agent registration uses. */
export interface AgentWorkerStore {
  register(input: { parentJobId: string; externalId: string; title: string; task: string }): Promise<{ workerId: string; kind: string; status: string }>;
  finishByExternalId(parentJobId: string, externalId: string, status: 'completed' | 'failed', failureCode: string | null): Promise<{ workerId: string; kind: string; status: string } | null>;
  interruptOpenByParent(parentJobId: string): Promise<number>;
}

/**
 * What the run of an app worker job (agent_workers, source_type 'worker') tells the worker service. AgentWorkerService implements it.
 * Both calls never throw into the job.
 */
export interface AgentWorkerRunHooks {
  /** The worker job was claimed: its row becomes running. */
  started(jobId: string): Promise<void>;
  /** ANY job ended (the pump calls it at the end of every job, with its final status). A worker job closes its worker row; any other job changes nothing. */
  ended(jobId: string, status: AgentJob['status']): Promise<void>;
  /** Settles every worker report that waits (the chain rule of the file follow-up). The pump calls it after `ended` of every job, and the start of the app calls it. */
  settle(): Promise<void>;
}

/** The reads and writes of a task run on the task rows (AgentTaskRepository satisfies it). */
export interface AgentTaskStore {
  getTask(taskId: string): Promise<{ status: AgentTaskStatus } | null>;
  getSession(taskId: string): Promise<AgentTaskSession | null>;
  resetSessionForProvider(taskId: string, provider: AgentProvider): Promise<boolean>;
  bindSession(taskId: string, provider: AgentProvider, externalSessionId: string, generation: number): Promise<boolean>;
  clearSession(taskId: string, expectedExternalSessionId: string): Promise<boolean>;
  finishWakeForJob(jobId: string, state: 'done' | 'failed', error?: string): Promise<boolean>;
}

/** The part of TurnReviewService that AgentService uses. */
export interface AgentTurnReviewPort {
  /** Reviews one Turn after the earlier reviews of its Session. Resolves to the unanswered points (empty on a failure). Never throws. */
  review(input: TurnReviewInput): Promise<readonly string[]>;
  /** Stops new reviews and waits for the reviews in progress (bounded). */
  drain(): Promise<void>;
}

/** Options of the resident Claude path. */
export interface AgentServiceResidentOptions {
  /** The agent_workers rows (docs/architecture/agent-workers.md). Without it a Claude sub-agent is not registered. */
  workers?: AgentWorkerStore;
  /** The app worker runs (docs/architecture/agent-workers.md). Without it a worker job still runs; its row and its report are not handled. */
  workerRuns?: AgentWorkerRunHooks;
  /** The app.log line writer of the `[worker]` lines. Default console.info. A line never has task text, a MID or a chat id. */
  workerLog?: (line: string) => void;
  /** The automatic attachment attempt limit (settings). A failed attachment settles for the download-complete continuation when its retries reach it. Default 3. */
  attachmentAutoAttemptLimit?: () => number;
  /** The task rows. Without it a task job fails with TASK_UNAVAILABLE. */
  tasks?: AgentTaskStore;
  /** Timeout of one resident turn. Default 900 000 ms. */
  residentTurnTimeoutMs?: number;
  /** Stall time of one resident turn (no CLI output). 0 = off. Default 120 000 ms. */
  residentStallMs?: number;
  /**
   * The resident plan of a schedule job (request id `schedule:<id>:<scheduledFor ISO>`): the schedule id, the epoch of its process
   * and the restart hours. Null when the schedule is not resident, is disabled or is gone. Without it every schedule job is a one-shot run.
   */
  scheduleResident?: { plan(sourceRequestId: string): Promise<{ scheduleId: string; epoch: number; restartHours: number } | null> };
  /**
   * The number of committed LINE sends of a job (decision D1: no self-heal after a LINE side effect).
   * Without it, or when it throws, a failed first attempt is final.
   */
  committedLineSends?: (jobId: string) => Promise<number>;
  /**
   * The Claude model alias that the chat of a job chose with /model; null follows the bridge default (opus).
   * A change of the model changes the arguments hash, so the bridge replaces the process with --resume.
   */
  resolveClaudeModel?: (job: ClaimedAgentJob) => Promise<'haiku' | 'sonnet' | 'opus' | null>;
  /** The Codex model ID that the chat of a job chose with /model; null follows the Codex default. A resolver error means no model. */
  resolveCodexModel?: (job: ClaimedAgentJob) => Promise<string | null>;
  /**
   * The CLI account sources (P4). A chat session binds the default source on its first run and keeps it (CliTalkAgent chat.rs 3128-3166);
   * a schedule run uses the effective default. Without it every job runs on the system source of its provider.
   */
  accountSources?: AgentAccountSources;
  /** The automatic failover. Without it, or with the switch off, a job keeps the P4 source binding and no route is chosen. */
  failover?: AgentFailover;
  /**
   * The one-time upgrade notice. The first job that resumes a provider session that existed before an app version change gets the
   * notice at the start of its run message (never in the stored job prompt). A schedule run has no session and never takes it.
   */
  upgradeNotice?: AgentUpgradeNotice;
  /**
   * The list of waiting external sessions (docs/design/external-session-reply.md) for a job of the Primary Admin in the direct chat of
   * the Agent account: text to add after the job prompt in the run request, or an empty string when no session waits. A throw adds nothing.
   */
  waitingSessionsSection?: (accountId: string) => Promise<string>;
  /**
   * The work note of the chat of a LINE job (docs/design/chat-work-notes.md): a data block to add after the job prompt, or an empty string
   * when the chat has no note. A throw adds nothing. A task, schedule or Agent room job never takes it.
   */
  chatNotesSection?: (chat: { accountId: string; chatType: string; chatId: string }) => Promise<string>;
  /**
   * Sends the text of one step of a running LINE job at once as its own message (an interim segment). True only when LINE confirmed
   * the send. It never throws into the job. Without it no interim segment is sent.
   */
  sendInterimText?: (input: { jobId: string; text: string; firstOfRun: boolean; kind?: 'answer' | 'progress' }) => Promise<boolean>;
  /** The queued sends of a job that is interrupted or cancelled are not sent (the send in progress finishes). */
  dropQueuedSends?: (jobId: string) => void;
  /** A steer echo makes the absorbed message the subject (the message that the sends answer) of the job: this segment and the later sends. */
  setJobSubject?: (jobId: string, messageId: string) => void;
  /** The Output Gate (design 14): checked before the final text of a Turn job makes delivery rows. `drop` makes none. */
  outputGate?: { check(jobId: string): Promise<'send' | 'drop'> };
  /** True when the job is a free-mode job. A free-mode job sends no interim segment. A throw counts as true. */
  isFreeModeJob?: (jobId: string) => Promise<boolean>;
  /**
   * The reply plan of a direct-chat LINE job (reply_plan, reply_item). A job that sent an answer with reply_item has a LINE side effect:
   * it is never replayed (self-heal and failover). At the end of a completed job the answers that were sent are taken out of the final
   * text and the open points go into one follow-up turn. After a plan exists the job sends no interim segment.
   */
  replyPlan?: AgentReplyPlanPort;
  /**
   * The Turn review (Dialogue State Manager). After a completed direct-chat job that has a Turn, it runs in the background: it writes the
   * Dialogue State and returns the points of the message that the reply did not answer. It never throws and never blocks the job or the queue.
   */
  turnReview?: AgentTurnReviewPort;
  /**
   * The Session side of a job made from a conversation Turn (agent_jobs.turn_id). `claimed` runs when the job starts, `ended` once when
   * the Turn is over (the job is final and no continuation job is queued or running). Without it a Turn job still runs from its Turn;
   * no Session state changes. A throw is a diagnostic; it never changes the job. conversation/conversation-runtime-port.ts implements it.
   */
  conversationTurns?: ConversationTurnsPort;
  /**
   * Segment mode (spec 14): the setting `conversation_segment_mode`, read once at the start of a job. Without it no job runs in segments.
   * A throw counts as 'codex'. Only a Codex job runs in segments ('all' does not change that: the Claude resident process has no segment rule).
   */
  segmentMode?: () => Promise<'codex' | 'all'>;
  /** The points of the reply plan, for the segment runner. Needed together with `segmentMode` and the segment methods of `replyPlan`. */
  segmentItems?: SegmentRunnerDeps['items'];
  /** The full text of the message that a supplement point came from (segment mode). */
  itemSourceText?: (accountId: string, messageId: string) => Promise<string | null>;
}

/** One job of a conversation Turn, as the Session side needs it. */
export interface ConversationTurnJob { jobId: string; turnId: string; accountId: string; chatId: string }
export interface ConversationTurnsPort {
  claimed(job: ConversationTurnJob): Promise<{ messageIds: string[] } | null>;
  /** `status` is the final status of the last job of the Turn. */
  ended(job: ConversationTurnJob & { status?: 'completed' | 'failed' | 'cancelled' | 'interrupted' }): Promise<void>;
  /**
   * LINE confirmed one reply segment of the job (an interim segment or a reply_item answer). `segment` labels it (no text). The first segment moves
   * the Session from PROCESSING to RESPONDING; every segment writes RESPONSE_STREAMING. A failure is a diagnostic; it never changes the job.
   */
  segmentSent?(job: ConversationTurnJob, segment: string, meta?: { initiated?: boolean; itemSeq?: number }): Promise<void>;
  /**
   * Starts the active generation of the job (one per execution of the job). base_version is the highest version of the in_turn messages of the Turn.
   * An active generation that a run before a crash left is ended as failed first. Null when the Turn is not the active Turn of an open Session.
   */
  startGeneration?(job: ConversationTurnJob): Promise<TurnGenerationRef | null>;
  /**
   * The next generation of a REPLAN (same job, same execution): Session INTERRUPTING to PROCESSING, a new active generation, the job prompt
   * refreshed from the Turn. `turnText` is the whole Turn as text; `toolActions` are the allowed tool calls of the job. Null when the Session is not
   * interrupting for this job (a stop or a close came first): the job does not run again.
   */
  replanGeneration?(job: ConversationTurnJob): Promise<{ generation: TurnGenerationRef; turnText: string; toolActions: string[] } | null>;
  /** Ends the generation. Nothing changes when it is not active any more (the Interrupt Controller ended it). `endReason` is the cause code. */
  endGeneration?(generation: TurnGenerationRef, status: 'completed' | 'failed' | 'cancelled', endReason: string | null): Promise<void>;
  /** The status of the newest generation of the job, or null when it has none. */
  latestGeneration?(jobId: string): Promise<{ status: 'active' | 'completed' | 'replanned' | 'cancelled' | 'failed' } | null>;
  /** The Agent read the steered messages into its turn (steer echo): they are in the Turn now and absorbed_version rises. One transaction. */
  steerEchoed?(job: ConversationTurnJob, generation: TurnGenerationRef | null, messageIds: readonly string[]): Promise<void>;
  /** The steered messages got no echo: verdict `queue`; they stay pending and become the next Turn. */
  steerNotEchoed?(job: ConversationTurnJob, messageIds: readonly string[]): Promise<void>;
}

/** The active generation of a Turn job, as the pump keeps it. */
export interface TurnGenerationRef { id: string; sessionId: string }

/** What the Interrupt Controller calls on the running job (docs: 14a Turn Interrupt Port). */
export interface TurnInterruptPort {
  steer(jobId: string, text: string, messageIds: readonly string[]): Promise<'accepted' | 'too_late' | 'unsupported'>;
  /** Resolves after the run of the job stopped. 2 s without `interrupted` resets the resident process. The job status does not change. */
  interrupt(jobId: string, action?: 'REPLAN' | 'CANCEL'): Promise<void>;
  /** After a CANCEL committed: stops the worker jobs among the cancelled job ids (the database cancelled their rows in the same transaction). */
  stopWorkers?(jobIds: readonly string[]): Promise<void>;
  /** True when the chat of the job shares the provider session with the Agent room and a room job runs. */
  roomBusy(jobId: string): Promise<boolean>;
  /** True when the job runs in segment mode now (a Codex direct-chat job): an INSERT adds points to its plan instead of a steer. */
  isSegmentJob?(jobId: string): boolean;
  /**
   * Segment mode INSERT: adds one point for each message to the plan of the running job and moves the messages into the Turn (the steer echo effects).
   * `text` is the message text (the point takes its first 80 characters; null for an attachment only). `fullText` is the full prompt text of the
   * message (marker, attachment paths) that the item segment shows. `too_late`: the runner read its final list already. A throw gives QUEUE.
   */
  addItems?(jobId: string, messages: ReadonlyArray<{ messageId: string; text: string | null; fullText: string }>): Promise<'accepted' | 'too_late' | 'unsupported'>;
}

/** The line before a steered message. */
export const STEER_LINE = '[LINEJS: new message during your reply]';
/** Time between the interrupt request and the reset of the resident process. */
export const INTERRUPT_RESET_MS = 2000;
/** Longest wait for the stop of the run after the reset of the resident process. */
export const INTERRUPT_STOP_WAIT_MS = 5000;

/** True when the promise resolved within `ms`; false at the time limit. The timer never keeps the process alive. */
async function settlesWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); timer.unref?.(); })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

/** The most characters of one interim message. There is no limit on the number of messages: the send queue of the chat spaces them. */
export const INTERIM_MAX_CHARS = 1000;
interface InterimState {
  /** The number of segments that were handed to the send (sent or not). It blocks the self-heal replay. */
  tried: number;
  /** The number of interim segments of the current generation. A segment_completed text does not count. */
  counted: number;
  /** The text of each segment that LINE confirmed, in order. */
  sent: string[];
  free: boolean | undefined;
  /** A steer echo came: the next segment of the job is an answer and goes before the queued progress segments. */
  answerNext?: boolean;
}
/** The sections of the current step that LINE confirmed, and whether a section of the step was not sent (the later ones wait). */
interface SectionStep {
  sent: string[];
  blocked: boolean;
}

/**
 * The text to send as an interim segment, or undefined when there is nothing to send: empty, only whitespace, or the NO_REPLY marker.
 * A longer text is cut at the last line end inside the limit (at the limit when no line end exists).
 */
export function interimSegmentText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed || trimmed === FREE_MODE_NO_REPLY) return undefined;
  if (trimmed.length <= INTERIM_MAX_CHARS) return trimmed;
  let head = trimmed.slice(0, INTERIM_MAX_CHARS);
  if (/[\uD800-\uDBFF]/.test(head.at(-1)!)) head = head.slice(0, -1);
  const lineEnd = head.lastIndexOf('\n');
  return (lineEnd > 0 ? head.slice(0, lineEnd) : head).trimEnd();
}

/** The final text without the segments that were already sent. A segment is removed only where the final text starts with it. */
export function withoutInterimSegments(finalText: string, sent: readonly string[]): string {
  let rest = finalText.trimStart();
  for (const segment of sent) {
    const head = segment.trim();
    if (head && rest.startsWith(head)) rest = rest.slice(head.length).trimStart();
  }
  return rest.trim();
}

/**
 * The live state of a running Turn job (memory only, live job only): the resident key of its run, the steers that wait for their echo
 * (uuid to message ids), its active generation and the waiters of interruptTurn. The entry exists from the start of the run to the end of the job.
 */
interface LiveTurn {
  /** The resident key of a Claude resident run; null for a run that is not resident (Codex): steer is unsupported. */
  residentKey: string | null;
  steers: Map<string, string[]>;
  generation: TurnGenerationRef | null;
  /** True while an attempt iterates the events of the run. */
  running: boolean;
  /** True after interruptTurn reset the resident process: the failure that this causes is the interrupt, not a failure of the job. */
  resetForInterrupt: boolean;
  stopWaiters: Array<() => void>;
  /** The code of the failure that ended the run (the end reason of the generation). */
  failureCode: string | null;
  /** Segment mode: the state of the segment runner (thread id, intake switch, lock). Null when the job does not run in segments. */
  segment: SegmentJobState | null;
  /** The interim segment counters of the run (tried > 0: the plan segment sent text). Set for a segment job only. */
  interim?: { tried: number };
}
export const RESIDENT_TURN_TIMEOUT_MS = 900_000;
export const RESIDENT_STALL_MS = 120_000;

/** A prompt from the shared Agent room; it has no LINE account or chat. */
export interface UiSubmission {
  provider: AgentProvider;
  requestId: string;
  prompt: string;
  workspacePath?: string;
  /** Files chosen in the composer: bytes only, never paths. Written by Main before the job row exists. */
  attachments?: readonly AgentAttachmentUpload[];
}

/** A scheduled Agent run; it has no LINE account or chat and runs in a brand-new provider session. */
export interface ScheduleSubmission {
  provider: AgentProvider;
  requestId: string;
  prompt: string;
  mcpAccountScope?: readonly string[] | null;
}

export type AgentReaction = 'NICE' | 'AMAZING' | 'FUN' | 'LOVE' | 'SAD' | 'OMG' | 'UNDO';
/** Display phase a reaction reports; provider-neutral. `queued` and a queued job's `cancelled` have no active execution. */
export type AgentReactionPhase = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
export type AgentReactionSink = (jobId: string, key: ReplyConversationKey, messageId: string,
  reaction: AgentReaction, phase: AgentReactionPhase) => Promise<void>;

interface ActiveExecution {
  jobId: string;
  key: AgentQueueKey;
  messageId: string | null;
  deadlineAt: number;
  nextHeartbeatAt: number;
  deadlineExceeded: boolean;
  deadlineCancellation?: Promise<void>;
  heartbeatPhase: number;
  /** True for a LINE job that is not a free-mode job: it shows the status of its chat on the status message of the chat. */
  statusChat: boolean;
  /** How the job ended; the pump finally block decides the status of the chat from it. */
  outcome?: StatusOutcome;
  terminalPending: boolean;
  terminal: boolean;
  mcpPhase?: 'configured' | 'available' | 'not_loaded';
  mcpObserveAt?: number;
  /** The prepared run directory and file-read grant. Set after the workspace plan is ready. */
  fileAccess?: { workspacePath: string; fileRead: boolean };
}

/** Interval between running-reaction rotations. The single scheduler timer also serves deadlines and MCP observation. */
export const HEARTBEAT_INTERVAL_MS = 10_000;
const LINE_MESSAGE_ID = /^(?:0|[1-9][0-9]*)$/;
const HEARTBEAT_REACTIONS: readonly AgentReaction[] = ['NICE', 'AMAZING', 'FUN'];

const identity = (key: AgentQueueKey) => JSON.stringify([key.accountId, key.chatType, key.chatId]);
/** Concurrent scheduled runs. Raising it also needs the one-running index of migration 072 and the claim query changed. */
export const SCHEDULE_MAX_CONCURRENT_RUNS = 1;
/** Concurrency slot: a LINE account's, the shared Agent room's own, or the scheduled runs' own (neither belongs to an account). */
const slotOf = (key: AgentQueueKey): string => key.accountId ?? (isAgentScheduleQueueKey(key) ? 'agent-schedule\u0000' : isAgentTaskQueueKey(key) ? 'agent-task\u0000'
  : isAgentWorkerQueueKey(key) ? 'agent-worker\u0000' : 'agent-room\u0000');
const SCHEDULE_IDENTITY = identity(AGENT_SCHEDULE_QUEUE_KEY);
/** Concurrent task runs. Raising it also needs the one-running index of migration 126 and the claim query changed. */
export const TASK_MAX_CONCURRENT_RUNS = 1;
const TASK_IDENTITY = identity(AGENT_TASK_QUEUE_KEY);
/** Concurrent app worker runs (the limit of the claim query of the worker queue). */
export const WORKER_MAX_CONCURRENT_RUNS = AGENT_WORKER_LIMITS.running;
const WORKER_IDENTITY = identity(AGENT_WORKER_QUEUE_KEY);
/** The pump of the worker queue has one lane for each concurrent run. A lane has its own pump and its own entry in activeJobs. */
const workerLaneId = (lane: number): string => `${WORKER_IDENTITY}#${lane}`;
const isWorkerLaneId = (id: string): boolean => id.startsWith(`${WORKER_IDENTITY}#`);
/** A queue with its own slot: scheduled runs, task runs and worker runs neither wait for nor take a provider slot of the room or a LINE chat. */
const hasOwnSlot = (key: AgentQueueKey): boolean => isAgentScheduleQueueKey(key) || isAgentTaskQueueKey(key) || isAgentWorkerQueueKey(key);
/** The most runs that one queue with its own slot allows at the same time. */
const ownSlotLimit = (key: AgentQueueKey): number => isAgentWorkerQueueKey(key) ? WORKER_MAX_CONCURRENT_RUNS : isAgentTaskQueueKey(key) ? TASK_MAX_CONCURRENT_RUNS : SCHEDULE_MAX_CONCURRENT_RUNS;
const jobFence = (key: AgentQueueKey, jobId: string) => JSON.stringify([identity(key), jobId]);

export class AgentService {
  private readonly pumps = new Map<string, Promise<void>>();
  private readonly activeJobs = new Map<string, string>();
  private readonly executions = new Map<string, ActiveExecution>();
  private schedulerTimer: ReturnType<typeof setTimeout> | undefined;
  private statusRotationIntervalMs = HEARTBEAT_INTERVAL_MS;
  private readonly activeAccountSlots = new Map<string, number>();
  private readonly reservedAccountSlots = new Map<string, number>();
  private reservedProviderSlots = 0;
  private refillPromise: Promise<void> | undefined;
  private refillPending = false;
  /**
   * The chat-level hold of the starts (`/stop`, a reset, the direct turn gate). It only stops the admission of new claims of the chat: the pump
   * checks it before it claims. It never cancels a job that was claimed already.
   */
  private readonly stopping = new Map<string, number>();
  /**
   * The cancellation set, keyed by job id (job id to the time of the mark). Every path that cancels a job in the database (reset, `/stop`,
   * `stopJob`, shutdown) marks the job ids here after the database change and before the physical cancel. The pump checks the mark of its own job
   * in the preparation and, without an await in between, immediately before the provider launch: a marked job never launches.
   */
  private readonly cancelledJobs = new Map<string, number>();
  /**
   * The completion promise of each job that a pump claimed, keyed by job id. It resolves when the execution of that job in the pump ends: the
   * job launched and finished, or it was skipped as cancelled. `resetChat`, `stopChat` and `stopJob` wait for exactly the jobs they stopped with
   * it. The pump promise is not used for that: the same pump goes on to claim a newer job, and waiting for the pump would wait for that job.
   */
  private readonly jobCompletions = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  /** Chats whose next claim folds all queued followers of the lead (the direct turn gate released a held turn). */
  private readonly foldNextClaim = new Set<string>();
  /** Chats whose next claim gets the stalled line (the direct turn gate released a turn where the person stopped in the middle). */
  private readonly stalledNextClaim = new Set<string>();
  /** Per chat: the held messages without a job that the next claim of the chat shows to its job (the direct turn gate). The entry ends at the claim or after `TURN_MESSAGES_TTL_MS`. */
  private readonly turnMessagesNextClaim = new Map<string, { ids: readonly string[]; at: number }>();
  /** Per job: the turn messages of the job. The entry ends when the job ends. */
  private readonly turnMessagesByJob = new Map<string, readonly string[]>();
  private readonly shutdownAbortController = new AbortController();
  private shuttingDown = false;
  /** The Turn reviews in progress (they run in the background). */
  private readonly reviews = new Set<Promise<unknown>>();
  /** Per resident key: the last completed LINE job that ran on it. An autonomous reply goes to the chat of this job. A room job never sets it. */
  private readonly relayAnchors = new Map<string, string>();
  /** Per Turn job that runs now: the live state for steer, interrupt and the generation. */
  private readonly liveTurns = new Map<string, LiveTurn>();
  private readonly retrying = new Set<string>();
  /** The tail of the sub-agent registration writes. applySubagentEvent never rejects. */
  private workerEvents: Promise<void> = Promise.resolve();
  /** The turn lifecycle after a quota, logout or rate-limit failure; set only when the failover has a turn store. */
  private readonly failoverTurns: AgentFailoverTurns | undefined;
  /** The LINE send count of a job for the replay rules: committedLineSends plus the answers of reply_item. */
  private readonly committedSends: ((jobId: string) => Promise<number>) | undefined;
  /** The status message of each chat and the lane of the status reactions (docs/architecture/agent-status-reactions.md). */
  private readonly statusMarker: ChatStatusMarker;
  constructor(
    private readonly agents: AgentRepository,
    private readonly workspace: Pick<WorkspaceAuthority, 'current'>,
    private readonly bridge: AgentRunner,
    private readonly onEvent: ((jobId: string, event: AgentEvent) => void | Promise<void>) | undefined,
    private readonly onCompleted: ((jobId: string) => Promise<void>) | undefined,
    private readonly maxConcurrentExecutions = 2,
    private readonly maxExecutionMs = 30 * 60 * 1000,
    private readonly maxShutdownWaitMs = 5000,
    private readonly maxConcurrentPerAccount = 1,
    private readonly onReaction: AgentReactionSink | undefined,
    private readonly resolvePromptContext: ((job: {
      jobId: string;
      sourceType: 'line' | 'ui';
      prompt: string;
    }) => Promise<{ enrichedPrompt: string } | null>) | undefined,
    private readonly onLifecycle: ((projection: AgentJobStatusProjection) => void | Promise<void>) | undefined,
    private readonly mcpLauncher: InternalMcpLauncher | undefined,
    /** Required: where a job runs and which provider tools it gets. There is no default, so nothing fails open. */
    private readonly environment: AgentJobEnvironment,
    private readonly onDiagnostic?: (diagnostic: SafeDiagnostic, jobId?: string) => void,
    /** The persona description in force for a LINE chat (docs/architecture/agent-persona.md); blank adds nothing to the prompt. */
    private readonly resolvePersonaDescription?: (chat: { accountId: string; chatType: string; chatId: string }) => Promise<string>,
    /** The quoted message of a LINE reply and its ready files (run request only); null when the trigger message is no reply. */
    private readonly resolveReplyContext?: ReplyContextResolver,
    private readonly residentOptions: AgentServiceResidentOptions = {},
  ) {
    this.statusMarker = new ChatStatusMarker(onReaction);
    // The count of LINE sends of a job: the sends of the tools plus the answers of reply_item (sent or maybe sent).
    const baseSends = residentOptions.committedLineSends;
    const replyPlan = residentOptions.replyPlan;
    this.committedSends = baseSends ? async (jobId) => (await baseSends(jobId)) + (replyPlan ? await replyPlan.triedCount(jobId) : 0) : undefined;
    const failover = residentOptions.failover;
    if (failover?.turns) {
      this.failoverTurns = new AgentFailoverTurns({
        enabled: () => failover.routing.enabled(),
        routeFor: (input) => failover.routing.routeFor(input),
        store: failover.turns.store,
        enqueueContinuation: (input) => this.enqueueContinuation(input),
        getJob: (jobId) => this.agents.getJob(jobId),
        ...(failover.turns.currentBinding ? { currentBinding: failover.turns.currentBinding } : {}),
        notify: (job, text) => this.sendFailoverNotice(job, text),
        publish: (projection) => this.publishLifecycle(projection),
        kick: (queueKey) => this.kick(queueKey),
        isShuttingDown: () => this.shuttingDown,
        ...(this.committedSends ? { committedLineSends: this.committedSends } : {}),
        report: (error, jobId) => this.reportFailure('execute', error, jobId),
      });
    }
  }

  /** CTA resume_recoverable_pending_turns: replays the exhausted pending turns (limit 8). Returns the number of continuations that started. */
  async recoverFailoverTurns(limit = 8): Promise<number> { return this.failoverTurns ? this.failoverTurns.recoverExhausted(limit) : 0; }

  /** Sends a failover notice to the LINE chat of a job in the background. A failure is a diagnostic; it never changes the job. */
  private sendFailoverNotice(job: ClaimedAgentJob, text: string): void {
    const send = this.residentOptions.failover?.sendNotice;
    if (!send) return;
    void Promise.resolve().then(() => send(job, text)).catch((error: unknown) => this.reportFailure('publish', error, job.jobId));
  }

  /**
   * An interim segment: the text of a step that a tool call follows, sent at once to the chat of a LINE job as its own message.
   * Only a LINE job that is not a free-mode job takes part; a task, schedule or Agent room job never sends one. There is no limit on the
   * number of segments: the send goes into the one send queue of the chat and waits for its turn and for the send result. A failure never
   * fails the job. A confirmed segment is stored in the event log of the job and in the run state, so the final reply does not repeat it
   * and the stored output holds it.
   */
  private async sendInterimSegment(job: ClaimedAgentJob, rawText: string, state: InterimState): Promise<string | undefined> {
    const send = this.residentOptions.sendInterimText;
    if (!send || job.sourceType !== 'line' || this.shuttingDown) return undefined;
    const text = interimSegmentText(rawText);
    if (text === undefined) return undefined;
    try {
      if (state.free === undefined) state.free = await (this.residentOptions.isFreeModeJob?.(job.jobId) ?? Promise.resolve(false)).catch(() => true);
      if (state.free) return undefined;
      // After a plan exists each answer goes out with reply_item; a text before a tool call is not sent a second time.
      if (await this.residentOptions.replyPlan?.hasPlan(job.jobId)) return undefined;
      return await this.deliverInterim(job, text, state) ? text : undefined;
    } catch (error) { this.reportFailure('execute', error, job.jobId); return undefined; }
  }

  /** The kind of the next send of the job: the first one after a steer echo is an answer. The flag is used up here. */
  private takeSendKind(state: InterimState): 'answer' | 'progress' {
    const kind = state.answerNext ? 'answer' : 'progress';
    state.answerNext = false;
    return kind;
  }

  /** The send of one message through the send queue of the chat. True when LINE confirmed. */
  private async deliverInterim(job: ClaimedAgentJob, text: string, state: InterimState): Promise<boolean> {
    const send = this.residentOptions.sendInterimText;
    if (!send) return false;
    state.tried++;
    state.counted++;
    if (!await send({ jobId: job.jobId, text, firstOfRun: state.tried === 1, kind: this.takeSendKind(state) })) return false;
    state.sent.push(text);
    const event: AgentEvent = { type: 'interim_text', text };
    await this.agents.appendEvent(job.jobId, event);
    await this.onEvent?.(job.jobId, event);
    await this.notifyTurnSegment(job, `interim:${state.tried}`);
    return true;
  }

  /** The queued sends of the job are not sent (the job is interrupted or cancelled). */
  private dropQueuedSends(jobId: string): void {
    try { this.residentOptions.dropQueuedSends?.(jobId); } catch (error) { this.reportFailure('execute', error, jobId); }
  }

  /**
   * The text of a `segment_completed` event (the result of a turn that ended no job: a steer had no echo yet): sent once through the same delivery
   * path as an interim segment (the send queue of the chat). A reply plan does not skip it. A long text goes out in parts
   * (splitDeliveryText), never cut. A free-mode job sends nothing. A failure never fails the job.
   */
  private async sendCompletedSegment(job: ClaimedAgentJob, rawText: string, state: InterimState, sectionStream?: ReplySectionStream, sectionStep?: SectionStep): Promise<void> {
    // The result is a boundary: the section split of the step starts again after it (the step text is in this result).
    sectionStream?.reset();
    if (sectionStep) { sectionStep.sent = []; sectionStep.blocked = false; }
    const send = this.residentOptions.sendInterimText;
    if (!send || job.sourceType !== 'line' || this.shuttingDown) return;
    // Only the part that LINE did not confirm yet goes out: the sections and segments that were sent are removed (the rule of the final text).
    const trimmed = withoutInterimSegments(rawText.trim(), [...state.sent, ...(this.residentOptions.replyPlan?.sentTexts(job.jobId) ?? [])]);
    if (!trimmed || trimmed === FREE_MODE_NO_REPLY) return;
    try {
      if (state.free === undefined) state.free = await (this.residentOptions.isFreeModeJob?.(job.jobId) ?? Promise.resolve(false)).catch(() => true);
      if (state.free) return;
      for (const part of splitDeliveryText(trimmed)) {
        if (this.shuttingDown) return;
        state.tried++;
        if (!await send({ jobId: job.jobId, text: part, firstOfRun: state.tried === 1, kind: this.takeSendKind(state) })) return;
        state.sent.push(part);
        const event: AgentEvent = { type: 'interim_text', text: part };
        await this.agents.appendEvent(job.jobId, event);
        await this.onEvent?.(job.jobId, event);
        await this.notifyTurnSegment(job, `segment:${state.tried}`);
      }
    } catch (error) { this.reportFailure('execute', error, job.jobId); }
  }

  /**
   * Sends the complete sections of a step in order, each one through sendInterimSegment. It stops at the first section that LINE did not
   * confirm (too long, plan, failure): that section and the later ones stay in the text of the step, so the order is kept and
   * the later interim_text and the final text send them. A section that was held counts as accepted.
   */
  private async sendSections(job: ClaimedAgentJob, sections: readonly string[], step: SectionStep, state: InterimState): Promise<void> {
    for (const section of sections) {
      if (step.blocked) return;
      const accepted = section.length <= INTERIM_MAX_CHARS ? await this.sendInterimSegment(job, section, state) : undefined;
      if (accepted === undefined) { step.blocked = true; return; }
      step.sent.push(accepted);
    }
  }

  /**
   * The check at the end of a completed LINE job that has a reply plan. A point without an answer goes into ONE follow-up turn for the
   * same chat: a continuation row of this job (same sender, same grants). A follow-up turn never makes another one. A failure here never
   * changes the completed job.
   */
  private async checkReplyPlan(job: ClaimedAgentJob, queueKey: AgentQueueKey): Promise<void> {
    const plan = this.residentOptions.replyPlan;
    if (!plan || job.sourceType !== 'line') return;
    try {
      await plan.finish(job.jobId, async (prompt) => {
        const queued = await this.enqueueContinuation({ originJobId: job.jobId, prompt, followUp: true });
        if (!queued) return false;
        this.publishLifecycle(queued);
        this.kick(queueKey);
        return true;
      });
    } catch (error) { this.reportFailure('execute', error, job.jobId); }
  }

  /** Registers the attachments that a job still waits for (agent_attachment_waits). A failure is a diagnostic and never changes the job. */
  async registerAttachmentWaits(jobId: string, attachmentIds: readonly string[]): Promise<void> {
    try { await this.agents.registerAttachmentWaits(jobId, attachmentIds); }
    catch (error) { this.reportFailure('persist', error, jobId); }
  }

  /**
   * The download-complete continuation. It lists the open waits whose attachment is settled (ready, expired, or failed with the automatic retries used
   * up; all waits, or the waits of one attachment or one job). For the waits of one job it follows the continuation chain of the job to its last job:
   * - The last job is completed or failed: ONE continuation job of the last job (enqueueContinuation, kind 'attachment', prompt `[LINEJS: file downloaded]`).
   *   The job and the wait rows (handled_at, continuation_job_id) are written in one transaction, so a wait is handled once, also after a restart.
   * - The last job is cancelled: the waits are dropped.
   * - The last job has not ended (queued, running, interrupted) and is not the job of the waits: the waits move to the last job and settle when it ends.
   * - The job of the waits has not ended: the waits stay open until it ends.
   * When the queue refuses the continuation (authority, a new job in the chain, no open row) the waits are dropped, unless the chain grew meanwhile
   * (then it tries again, three times at most). A failed last job that has failover work waiting (failoverWaiting) keeps its slot: the waits stay open.
   * An error leaves the waits open. It never throws.
   */
  async settleAttachmentWaits(filter: { jobId?: string; attachmentId?: string } = {}): Promise<void> {
    if (this.shuttingDown) return;
    try {
      const settled = await this.agents.listSettledAttachmentWaits(filter, this.residentOptions.attachmentAutoAttemptLimit?.() ?? 3);
      const byJob = new Map<string, typeof settled>();
      for (const wait of settled) byJob.set(wait.jobId, [...(byJob.get(wait.jobId) ?? []), wait]);
      for (const [waitJobId, waits] of byJob) {
        try { await this.settleWaitsOfJob(waitJobId, waits); }
        catch (error) { this.reportFailure('execute', error, waitJobId); }
      }
    } catch (error) { this.reportFailure('execute', error); }
  }

  /**
   * The end of a job for the worker service: a worker job closes its row; then the waiting worker reports settle (not while the app shuts down:
   * the report of a worker that the shutdown interrupted is sent after the next start). A failure is a diagnostic; it never throws.
   */
  private async endWorkerJob(jobId: string, status: AgentJob['status']): Promise<void> {
    const hooks = this.residentOptions.workerRuns;
    if (!hooks) return;
    try {
      await hooks.ended(jobId, status);
      if (!this.shuttingDown) await hooks.settle();
    } catch (error) { this.reportFailure('execute', error, jobId); }
  }

  private async settleWaitsOfJob(waitJobId: string, waits: Awaited<ReturnType<AgentRepository['listSettledAttachmentWaits']>>): Promise<void> {
    const ids = waits.map((wait) => wait.attachmentId);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const tail = await this.agents.attachmentChainTail(waitJobId);
      if (!tail || tail.status === 'cancelled') { await this.agents.markAttachmentWaitsHandled(waitJobId, ids); return; }
      if (tail.status !== 'completed' && tail.status !== 'failed') {
        if (tail.jobId !== waitJobId) await this.agents.moveAttachmentWaits(waitJobId, tail.jobId, ids);
        return;
      }
      // A failed job whose failover work waits keeps its continuation slot. The waits stay open and settle when the failover job ends.
      if (tail.status === 'failed' && await this.agents.failoverWaiting(tail.jobId)) return;
      const target = await this.agents.getJob(tail.jobId);
      if (!target || target.sourceType !== 'line' || !target.accountId || !target.chatType || !target.chatId) { await this.agents.markAttachmentWaitsHandled(waitJobId, ids); return; }
      const queued = await this.enqueueContinuation({ originJobId: tail.jobId, prompt: fileDownloadedPrompt(waits), kind: 'attachment',
        attachmentWaits: { jobId: waitJobId, attachmentIds: ids } });
      if (queued) {
        this.publishLifecycle(queued);
        this.kick({ accountId: target.accountId, chatType: target.chatType, chatId: target.chatId });
        return;
      }
      const again = await this.agents.attachmentChainTail(waitJobId);
      if (again && again.jobId !== tail.jobId) continue;
      // A refusal because failover work started meanwhile leaves the waits open.
      if (tail.status === 'failed' && await this.agents.failoverWaiting(tail.jobId)) return;
      await this.agents.markAttachmentWaitsHandled(waitJobId, ids);
      return;
    }
  }

  /**
   * The Turn review of a completed direct-chat job that has a Turn. It starts in the background (the reply and the queue do not wait) and is
   * tracked in `reviews`. The review writes the Dialogue State. When the job has no reply plan and is not itself a follow-up turn, the points
   * that the reply did not answer go into ONE follow-up turn (the mechanism of checkReplyPlan). A failure here never changes the completed job.
   */
  private startTurnReview(job: ClaimedAgentJob, queueKey: AgentQueueKey, output: string): void {
    const review = this.residentOptions.turnReview;
    if (!review || this.shuttingDown || job.sourceType !== 'line' || job.chatType !== 'direct' || !job.turnId) return;
    const turnId = job.turnId;
    const userTexts = [job.prompt, ...(job.foldedJobs ?? []).map((folded) => folded.prompt)];
    const task = (async () => {
      // Free mode jobs have no reviewed Turn. A follow-up turn (the continuation of a completed job) carries an internal prompt, not a message.
      if (await (this.residentOptions.isFreeModeJob?.(job.jobId) ?? Promise.resolve(false))) return;
      const origin = job.retryOfJobId ? await this.agents.getJob(job.retryOfJobId) : null;
      const followUpTurn = origin?.status === 'completed';
      if (followUpTurn) return;
      const points = await review.review({ jobId: job.jobId, turnId, userTexts, replyText: output });
      if (points.length === 0 || this.shuttingDown) return;
      // A job with a reply plan keeps the check of `finish` for its points.
      if (await this.residentOptions.replyPlan?.hasPlan(job.jobId)) return;
      const queued = await this.enqueueContinuation({ originJobId: job.jobId, prompt: unansweredPrompt(points), followUp: true });
      if (!queued) return;
      this.publishLifecycle(queued);
      this.kick(queueKey);
    })().catch((error: unknown) => this.reportFailure('execute', error, job.jobId));
    this.reviews.add(task);
    void task.finally(() => this.reviews.delete(task));
  }

  private reportFailure(stage: SafeDiagnostic['stage'], error?: unknown, jobId?: string): void {
    try { this.onDiagnostic?.(diagnosticFailure('agent', stage, error), jobId); } catch { /* Observation cannot change durable job state. */ }
  }

  /** True when a resident key has a completed LINE job to deliver an autonomous reply to. */
  hasRelayTarget(key: string): boolean { return this.relayAnchors.has(key); }

  /** Forget the relay target of a resident key (the process is gone). */
  forgetRelayTarget(key: string): void { this.relayAnchors.delete(key); }

  /**
   * Deliver the autonomous reply texts of a resident key to the chat of its last completed LINE job.
   * Each text is split like a job output and added to that job as new delivery rows, then the job delivery path runs.
   * A failure is a diagnostic. It never throws.
   */
  async relayAutonomousReply(event: { key: string; texts: readonly string[] }): Promise<void> {
    const anchor = this.relayAnchors.get(event.key);
    if (!anchor || this.shuttingDown) return;
    for (const text of event.texts) {
      if (this.shuttingDown) return;
      try {
        const added = await this.agents.appendRelayDelivery(anchor, splitDeliveryText(text), randomUUID());
        if (added) await this.onCompleted?.(anchor);
      } catch (error) { this.reportFailure('persist', error, anchor); }
    }
  }

  /**
   * Registers a background Claude sub-agent of a LINE main Agent job (agent_workers) and closes it when it ends or its process closes.
   * Registration is a diagnostic target only: a failure here never changes a job and never throws.
   */
  handleSubagentEvent(event: ResidentSubagentEvent): Promise<void> {
    // One chain: an `ended` event never runs before the `started` write of the same task.
    const run = this.workerEvents.then(() => this.applySubagentEvent(event));
    this.workerEvents = run;
    return run;
  }

  private async applySubagentEvent(event: ResidentSubagentEvent): Promise<void> {
    const workers = this.residentOptions.workers;
    // The `interrupted` event also writes during the shutdown (the pool is still open then); the start of the app interrupts what is left.
    if (!workers || (this.shuttingDown && event.type !== 'interrupted')) return;
    const log = (line: string): void => { try { (this.residentOptions.workerLog ?? ((text: string) => console.info(text)))(line); } catch { /* A log failure changes nothing. */ } };
    const short = (id: string): string => id.slice(0, 8);
    try {
      if (event.type === 'started') {
        const worker = await workers.register({ parentJobId: event.jobId, externalId: event.taskId, title: event.title.slice(0, 80), task: event.task.slice(0, 4000) });
        log(`[worker] start id=${short(worker.workerId)} kind=${worker.kind} status=${worker.status} chars=${event.task.length}`);
      } else if (event.type === 'ended') {
        const worker = await workers.finishByExternalId(event.jobId, event.taskId, event.status, event.failureCode ?? null);
        if (worker) log(`[worker] end id=${short(worker.workerId)} kind=${worker.kind} status=${worker.status} chars=${event.chars}`);
      } else {
        for (const jobId of event.jobIds) {
          const count = await workers.interruptOpenByParent(jobId);
          if (count > 0) log(`[worker] end job=${short(jobId)} kind=claude_subagent status=interrupted count=${count}`);
        }
      }
    } catch (error) { this.reportFailure('persist', error, event.type === 'interrupted' ? undefined : event.jobId); }
  }

  /** One diagnostic for a self-heal. The detail is a bounded slug: the failure code of the first attempt. */
  private reportSelfHeal(code: string, jobId: string): void {
    try { this.onDiagnostic?.({ ...diagnosticFailure('agent', 'execute'), detail: `self_heal:${code.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 80)}` }, jobId); } catch { /* Observation cannot change durable job state. */ }
  }

  /** One diagnostic for a recovery of a Codex one-shot job (audit outcome 'recovered'). The detail is a fixed slug. */
  private reportRecovered(detail: string, jobId: string): void {
    try { this.onDiagnostic?.({ ...diagnosticFailure('agent', 'execute', undefined, 'recovered'), detail }, jobId); } catch { /* Observation cannot change durable job state. */ }
  }

  /** Decision D1 plus the code rules for the failure of attempt 1. The send check runs only when every code rule allows a heal. */
  private async shouldSelfHeal(jobId: string, failure: FailedAgentEvent, deadlineExceeded: boolean): Promise<boolean> {
    let committedLineSends: SelfHealContext['committedLineSends'];
    if (deadlineExceeded || !needsLineSendCheck(failure)) committedLineSends = undefined;
    else if (!this.committedSends) committedLineSends = undefined;
    else {
      try { committedLineSends = await this.committedSends(jobId); }
      catch (error) { committedLineSends = 'error'; this.reportFailure('execute', error, jobId); }
    }
    return decideSelfHeal(failure, { deadlineExceeded, committedLineSends }).heal;
  }

  private releaseMcp(jobId: string): void {
    try { this.mcpLauncher?.release(jobId); } catch { /* Release is best effort; durable job state still fences requests. */ }
  }

  private emitMcpStatus(execution: ActiveExecution, status: keyof typeof MCP_STATUS_MESSAGES): void {
    execution.mcpPhase = status;
    const event: AgentEvent = { type: 'mcp_status', status, message: MCP_STATUS_MESSAGES[status] };
    void this.agents.appendEvent(execution.jobId, event)
      .then(() => this.onEvent?.(execution.jobId, event))
      .catch(() => undefined);
  }

  /** Called by Main when an authenticated initialize + tools/list was observed on the job capability. */
  noteMcpObservation(jobId: string, observation: 'initialized' | 'tools_listed' | 'available'): void {
    const execution = this.executions.get(jobId);
    if (observation !== 'available' || !execution || execution.terminal || execution.terminalPending) return;
    if (execution.mcpPhase === 'configured' || execution.mcpPhase === 'not_loaded') this.emitMcpStatus(execution, 'available');
  }

  /** Called by Main around every MCP tool call of the job; the bridge may use it to hold its idle timer. */
  noteToolActivity(jobId: string, delta: 1 | -1): void {
    this.bridge.noteToolActivity?.(jobId, delta);
  }

  /** Called when the execution policy or the extension (external MCP server) settings changed: every resident process is replaced at its next turn. */
  noteAgentPolicyChanged(): void {
    try { this.bridge.markResidentsStale?.(() => true); } catch { /* A resident that stays is replaced by the arguments hash check. */ }
  }

  /**
   * Retires the resident processes of a schedule whose epoch is below `epoch` (the schedule changed, was disabled or deleted). An idle process
   * closes now; a process that runs a job is marked stale and closes after its turn (the host reaps a stale pinned process when it is idle).
   * It never stops a running job. The next run of the schedule uses the key of the new epoch, so it starts a new process.
   */
  retireScheduleResident(scheduleId: string, epoch: number): void {
    try {
      this.bridge.markResidentsStale?.((key) => {
        const parsed = parseScheduleResidentKey(key);
        return parsed !== null && parsed.scheduleId === scheduleId && parsed.epoch < epoch;
      });
    } catch (error) { this.reportFailure('execute', error); }
  }

  /** After a resident schedule run: closes (or marks stale) the process of the run when its schedule has another epoch now, is not resident, is disabled or is gone. */
  private async retireOutdatedScheduleResident(sourceRequestId: string, run: { key: string; epoch: number }): Promise<void> {
    try {
      const port = this.residentOptions.scheduleResident;
      if (!port) return;
      const now = await port.plan(sourceRequestId);
      if (now !== null && now.epoch === run.epoch) return;
      this.bridge.markResidentsStale?.((candidate) => candidate === run.key);
    } catch (error) { this.reportFailure('execute', error); }
  }

  /**
   * Before a run of a resident schedule: when the live process of the key is as old as the restart time, it is marked stale. An idle process
   * closes now; the next ensure of the key replaces a stale one. It never closes a process while its turn runs (the host marks a busy one only).
   */
  private restartAgedScheduleResident(key: string, restartHours: number): void {
    try {
      const info = this.bridge.residentInfos?.((candidate) => candidate === key)?.[0];
      if (info?.spawnedAt === undefined || Date.now() - info.spawnedAt < restartHours * 3_600_000) return;
      this.bridge.markResidentsStale?.((candidate) => candidate === key);
    } catch (error) { this.reportFailure('execute', error); }
  }

  /**
   * Resets the resident processes of a chat after a `/stop`, a `/new` or a UI action; the Agent room and the admin-direct chat are one pair while the
   * room shares that chat. `recorded` are the job ids that the application of the command cancelled (recorded with the command).
   * A resident process stops only when it serves one of the recorded jobs, or when it is idle (no job runs on its queue). It never stops while a job
   * that is not recorded runs on the chat or on the shared room: that process serves another job (for example a job of a newer Session). The check
   * and the reset run with no await between them. The caller gives `recorded` only when the command has a record: an old command with no record
   * stops no resident process. No generation is compared.
   */
  private async resetResidentsOfChat(key: AgentQueueKey, recorded: ReadonlySet<string>): Promise<boolean> {
    if (!this.bridge.resetResidents || hasOwnSlot(key)) return false;
    try {
      const targets: Array<{ resident: ResidentIdentity; queueId: string }> = [{ resident: residentIdentity(key), queueId: identity(key) }];
      if (key.accountId === null) {
        const admin = (await this.agents.describeJobIdentity({ sourceType: 'ui', accountId: null, chatType: null, chatId: null }).catch(() => null))?.admin;
        if (admin) {
          const adminKey = { accountId: admin.accountId, chatType: 'direct' as const, chatId: admin.chatId };
          targets.push({ resident: residentIdentity(adminKey), queueId: identity(adminKey) });
        }
      } else if (await this.agents.sharesAgentRoomHistory({ sourceType: 'line', accountId: key.accountId, chatType: key.chatType, chatId: key.chatId }).catch(() => false)) {
        targets.push({ resident: ['ui'], queueId: identity(AGENT_ROOM_KEY) });
      }
      // From here on there is no await: the jobs that run now decide.
      const servingOther = targets.some((target) => {
        const active = this.activeJobs.get(target.queueId);
        return active !== undefined && !recorded.has(active);
      });
      if (servingOther) return false;
      const wanted = new Set(targets.map((target) => JSON.stringify(target.resident)));
      const accepts = (residentKeyText: string): boolean => {
        const parsed = parseResidentKey(residentKeyText);
        return parsed !== null && wanted.has(JSON.stringify(parsed.identity));
      };
      // A process with open sub-agents is reset too (the sub-agents stop); the caller then answers that something was stopped.
      const hadSubagents = (this.bridge.residentInfos?.(accepts) ?? []).some((info) => (info.openSubagents ?? 0) > 0);
      this.bridge.resetResidents(accepts);
      return hadSubagents;
    } catch (error) { this.reportFailure('execute', error); return false; }
  }

  /** The run directory and file-read grant of a job that is running now. Null when the job has no active execution or it is ending. */
  runFileAccess(jobId: string): { workspacePath: string; fileRead: boolean } | null {
    const execution = this.executions.get(jobId);
    if (!execution || execution.terminal || execution.terminalPending || !execution.fileAccess) return null;
    return { ...execution.fileAccess };
  }

  private publishLifecycle(projection: AgentJobStatusProjection): void {
    try { const published = this.onLifecycle?.(projection); if (published) void Promise.resolve(published).catch(() => undefined); }
    catch { /* Projection failures must not block durable Agent work. */ }
  }

  publishCommittedStatus(projection: AgentJobStatusProjection): void {
    this.publishLifecycle(projection);
    // A cancel that an outside owner committed (for example the account supervisor): a cancelled queued LINE job ends in the marker now.
    if (projection.sourceType === 'line' && projection.status === 'cancelled') this.endQueuedInMarker([projection.jobId], 'cancelled');
  }

  /** Retimes the existing scheduler's running-reaction deadline after settings are saved. */
  setStatusRotationIntervalSeconds(seconds: number): void {
    if (!Number.isInteger(seconds) || seconds < AGENT_STATUS_ROTATION_INTERVAL_SECONDS_MIN
      || seconds > AGENT_STATUS_ROTATION_INTERVAL_SECONDS_MAX) {
      throw new Error('Status icon rotation interval must be an integer from 5 to 86400 seconds');
    }
    this.statusRotationIntervalMs = seconds * 1000;
    const nextAt = Date.now() + this.statusRotationIntervalMs;
    for (const execution of this.executions.values()) {
      if (!execution.terminal && !execution.terminalPending && !execution.deadlineExceeded && execution.statusChat && this.onReaction) {
        execution.nextHeartbeatAt = nextAt;
      }
    }
    this.scheduleScheduler();
  }

  /**
   * Called after LINE ingest durably committed new jobs. A freshly queued LINE job gets one AMAZING reaction.
   * Duplicates never reach here (no new row), UI jobs have no LINE message, and a failure never affects the enqueue.
   */
  noteQueued(projection: { jobId: string; accountId: string; chatType: ReplyConversationKey['chatType']; chatId: string;
    sourceMessageId: string | null; status: AgentJobStatusProjection['status']; freeMode?: boolean }): void {
    if (projection.status !== 'queued' || !projection.sourceMessageId || !LINE_MESSAGE_ID.test(projection.sourceMessageId)) return;
    // The free-mode value is the one of the committed job row (the claim reads the same column). A free-mode job never enters the marker.
    if (projection.freeMode === true) return;
    this.statusMarker.enqueue({ accountId: projection.accountId, chatType: projection.chatType, chatId: projection.chatId }, projection.jobId, [projection.sourceMessageId]);
  }

  /** True for a LINE job that shows the status of its chat: not a free-mode job (the value of the job row) and a valid source message id. */
  private isStatusJob(job: { sourceType: string; freeMode?: boolean; sourceMessageId: string | null }): boolean {
    return !!this.onReaction && job.sourceType === 'line' && job.freeMode !== true && !!job.sourceMessageId && LINE_MESSAGE_ID.test(job.sourceMessageId);
  }

  /** `agents.enqueueContinuation` and the queued job it returns enters the status marker (a follow-up or failover job). */
  private async enqueueContinuation(input: Parameters<AgentRepository['enqueueContinuation']>[0]): Promise<AgentJobStatusProjection | null> {
    const projection = await this.agents.enqueueContinuation(input);
    if (projection && projection.sourceType === 'line') this.noteQueued(projection);
    return projection;
  }

  /**
   * A job ended: the end of its status is decided here, once, for the chat. The marker keeps the queued and running jobs of the chat in memory;
   * the database tells if a queued job exists that the marker does not know. A read that fails counts as "has queued". When the chat changed
   * while the read ran, the read starts again (3 times at most; then the memory alone decides).
   * A read that succeeded while the chat stayed unchanged is authoritative for the queue: the marker drops every memory-queued job that the
   * database does not hold as queued (a job that a cancel path never told the marker about, or a folded job). This is safe because one pump
   * serves a chat, so no other job of the chat is claimed while this job ends.
   */
  private async finishStatus(key: ReplyConversationKey, jobId: string, outcome: StatusOutcome): Promise<void> {
    let dbQueued = false;
    let authoritative = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const version = this.statusMarker.version(key);
      try { dbQueued = typeof this.agents.hasQueuedLineJobs === 'function' ? await this.agents.hasQueuedLineJobs(key) : false; }
      catch { dbQueued = true; authoritative = false; break; }
      if (this.statusMarker.version(key) === version) { authoritative = typeof this.agents.hasQueuedLineJobs === 'function'; break; }
      if (attempt === 2) dbQueued = false;
    }
    this.statusMarker.end(key, jobId, outcome, dbQueued, authoritative);
  }

  /**
   * True from the claim of the job until its pump has ended the Turn (the pump removes the job after its finally block). The Session
   * settle step of the port uses it: it never ends the Turn of a job that is still in a pump.
   */
  isJobActive(jobId: string): boolean {
    for (const active of this.activeJobs.values()) if (active === jobId) return true;
    return false;
  }

  /**
   * `/記憶` of a person in the one-to-one chat: the reply text. The principal is the account and the MID of the sender (never text).
   * It reads and hides only the memories of that principal.
   */
  async memoryCommand(person: { accountId: string; mid: string }, command: MemoryCommand): Promise<string> {
    return executeMemoryCommand({
      list: (principalId, limit, offset) => this.agents.listPrivateMemories(principalId, limit, offset),
      count: (principalId) => this.agents.countPrivateMemories(principalId),
      archive: (principalId, id) => this.agents.archiveMemory(principalId, id),
    }, memoryPrincipalId(person.accountId, person.mid), command);
  }

  /** The memory, skill index and Dialogue State blocks for one run of a job; an empty string for a job without a principal. A failure adds nothing. */
  private async memorySectionOf(jobId: string): Promise<string> {
    if (typeof this.agents.memoryInjection !== 'function') return '';
    try { return await this.agents.memoryInjection(jobId); } catch (error) { this.reportFailure('prepare', error, jobId); return ''; }
  }

  /** The Turn of a LINE job that has a turn_id, in the form of the Session port; null for any other job. */
  private turnRef(job: { jobId: string; sourceType: string; turnId?: string | null; accountId?: string | null; chatId?: string | null }): ConversationTurnJob | null {
    if (job.sourceType !== 'line' || !job.turnId || !job.accountId || !job.chatId) return null;
    return { jobId: job.jobId, turnId: job.turnId, accountId: job.accountId, chatId: job.chatId };
  }

  /** A reply segment of a Turn job was confirmed by LINE. A failure is a diagnostic; the job runs on. */
  private async notifyTurnSegment(job: ClaimedAgentJob, segment: string): Promise<void> {
    const port = this.residentOptions.conversationTurns;
    const ref = this.turnRef(job);
    if (!port?.segmentSent || !ref) return;
    try { await port.segmentSent(ref, segment); } catch (error) { this.reportFailure('persist', error, job.jobId); }
  }

  /** The job of a Turn starts. A failure is a diagnostic; the job runs on. */
  private async notifyTurnClaimed(job: ClaimedAgentJob): Promise<void> {
    const port = this.residentOptions.conversationTurns;
    const ref = this.turnRef(job);
    if (!port || !ref) return;
    try { await port.claimed(ref); } catch (error) { this.reportFailure('persist', error, job.jobId); }
  }

  /**
   * The job of a Turn is final. The port decides under the Session lock if the Turn is over: a queued or running continuation, or failover
   * work that waits (pending row, rate-limit retry), keeps it open. A job that the app interrupted never ends its Turn here:
   * the restart decides (settleConversationTurns).
   */
  private async notifyTurnEnded(job: ClaimedAgentJob, status: 'completed' | 'failed' | 'cancelled'): Promise<void> {
    const port = this.residentOptions.conversationTurns;
    const ref = this.turnRef(job);
    if (!port || !ref) return;
    try { await port.ended({ ...ref, status }); } catch (error) { this.reportFailure('persist', error, job.jobId); }
  }

  /** A stop drops the open points of the whole scope (the job and the job that it continues). A failure is a diagnostic. */
  private async dropOpenPointsOnStop(jobId: string): Promise<void> {
    try { await this.residentOptions.replyPlan?.dropOpenPoints?.(jobId); } catch (error) { this.reportFailure('persist', error, jobId); }
  }

  /** A job that was cancelled while queued: its Turn ends when the job has a turn_id (the port checks for a continuation). */
  private async endCancelledQueuedTurn(jobId: string): Promise<void> {
    if (!this.residentOptions.conversationTurns) return;
    try {
      const job = await this.agents.getJob(jobId);
      const ref = job ? this.turnRef(job) : null;
      if (!job || !ref || job.status !== 'cancelled') return;
      await this.residentOptions.conversationTurns.ended({ ...ref, status: 'cancelled' });
    } catch (error) { this.reportFailure('persist', error, jobId); }
  }

  /** A cancelled job that never reached an execution (it was still queued) already showed AMAZING: show FUN. */
  private reactCancelledQueued(projection: AgentJobStatusProjection): void {
    if (projection.sourceType !== 'line' || projection.status !== 'cancelled') return;
    // A claimed job is finished by its pump, whose finally block sends the cancelled reaction and ends its Turn.
    for (const jobId of this.activeJobs.values()) if (jobId === projection.jobId) return;
    // A queued job of a Turn that is cancelled before its claim ends the Turn here.
    void this.endCancelledQueuedTurn(projection.jobId);
    this.endQueuedInMarker([projection.jobId], 'cancelled');
  }

  /**
   * The end of a queued job is decided at its cancel. Every path that cancels LINE jobs in the database without a pump of its own calls this:
   * reactCancelledQueued (stopJob, stopChat, resetChat) and stopWorkerJobs (the Interrupt Controller CANCEL). A job that is not queued in
   * the marker (free mode, queued before a restart, running, or ended) changes nothing, so a second call for the same job does nothing.
   */
  private endQueuedInMarker(jobIds: Iterable<string>, outcome: StatusOutcome): void {
    for (const jobId of jobIds) {
      const key = this.statusMarker.queuedKeyOf(jobId);
      if (key) void this.finishStatus(key, jobId, outcome).catch(() => undefined);
      // The marker does not know the job yet (the cancel came before the late noteQueued): a later enqueue of this job is ignored.
      else this.statusMarker.markEnded(jobId);
    }
  }

  /** False from `closeStartGate` until `openStartGate`: no pump starts, so no job is claimed. The kicks that come meanwhile are kept. */
  private startGateOpen = true;
  private readonly gatedKicks = new Map<string, AgentQueueKey>();

  /**
   * Closes the start gate (the start-up restart pass of the conversation runtime is not finished). While it is closed, `kick` only
   * remembers the queue; no job is claimed. The facade closes the gate right after it builds the service.
   */
  closeStartGate(): void { this.startGateOpen = false; }

  /** Opens the start gate and kicks every queue that asked for a start meanwhile. */
  openStartGate(): void {
    this.startGateOpen = true;
    const keys = [...this.gatedKicks.values()];
    this.gatedKicks.clear();
    for (const key of keys) this.kick(key);
  }

  kick(key: AgentQueueKey): void {
    if (this.shuttingDown) return;
    if (!this.startGateOpen) { this.gatedKicks.set(identity(key), key); return; }
    // The worker queue runs WORKER_MAX_CONCURRENT_RUNS jobs at the same time: one pump (lane) for each. The claim query holds the limit.
    if (isAgentWorkerQueueKey(key)) {
      for (let lane = 0; lane < WORKER_MAX_CONCURRENT_RUNS; lane += 1) this.startPump(key, workerLaneId(lane));
      return;
    }
    this.startPump(key, identity(key));
  }

  private startPump(key: AgentQueueKey, id: string): void {
    if (this.pumps.has(id)) return;
    let madeProgress = false;
    const pump = Promise.resolve().then(async () => { madeProgress = await this.pump(key, id); }).finally(() => {
      this.pumps.delete(id);
      if (madeProgress) this.refillQueued();
    });
    this.pumps.set(id, pump);
  }

  /** Running Agent room / LINE jobs. Scheduled runs, task runs and worker runs have their own slots and never count against the global provider limit. */
  private providerSlotsInUse(): number {
    let own = 0;
    for (const id of this.activeJobs.keys()) if (id === SCHEDULE_IDENTITY || id === TASK_IDENTITY || isWorkerLaneId(id)) own += 1;
    return this.activeJobs.size - own;
  }

  /** Reclaims bounded batches from the durable queue after startup/recovery. */
  recoverQueued(): Promise<void> {
    if (this.shuttingDown || !this.agents.listQueuedConversations) return Promise.resolve();
    return this.agents.listQueuedConversations(256).then((keys) => {
      let available = this.maxConcurrentExecutions - this.providerSlotsInUse() - this.reservedProviderSlots;
      const selectedByAccount = new Map<string, number>();
      for (const key of keys) {
        const scheduled = hasOwnSlot(key);
        if (available <= 0 && !scheduled) continue;
        const id = identity(key);
        if (this.stopping.has(id) || this.pumps.has(id)) continue;
        const accountSlots = (this.activeAccountSlots.get(slotOf(key)) ?? 0)
          + (this.reservedAccountSlots.get(slotOf(key)) ?? 0)
          + (selectedByAccount.get(slotOf(key)) ?? 0);
        if (accountSlots >= (scheduled ? ownSlotLimit(key) : this.maxConcurrentPerAccount)) continue;
        this.kick(key);
        selectedByAccount.set(slotOf(key), (selectedByAccount.get(slotOf(key)) ?? 0) + 1);
        if (!scheduled) available -= 1;
      }
    });
  }

  async idle(): Promise<void> {
    while (this.pumps.size) await Promise.all([...this.pumps.values()]);
  }

  /** Marks jobs as cancelled (after the database cancelled them, before the physical cancel). A mark of a job that never runs is dropped after 10 minutes. */
  private markJobsCancelled(jobIds: Iterable<string>): void {
    const now = Date.now();
    for (const [jobId, at] of this.cancelledJobs) if (now - at > 10 * 60_000) this.cancelledJobs.delete(jobId);
    for (const jobId of jobIds) { this.cancelledJobs.set(jobId, now); this.dropQueuedSends(jobId); }
  }

  private isJobCancelled(jobId: string): boolean { return this.cancelledJobs.has(jobId); }

  /** The pump claimed the job: its completion promise starts. */
  private registerJobCompletion(jobId: string): void {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    this.jobCompletions.set(jobId, { promise, resolve });
  }

  /** The execution of the job in the pump ended (finished, or skipped as cancelled): its completion promise resolves. */
  private completeJob(jobId: string): void {
    const completion = this.jobCompletions.get(jobId);
    this.jobCompletions.delete(jobId);
    completion?.resolve();
  }

  /** The completion promise of one job (call it in the same step that finds the job to stop). A job that no pump claimed has none: it is done. */
  private jobCompletion(jobId: string): Promise<void> { return this.jobCompletions.get(jobId)?.promise ?? Promise.resolve(); }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.failoverTurns?.dispose();
    this.stopScheduler();
    this.shutdownAbortController.abort();
    const active = [...this.activeJobs.values()];
    // A job that is still in its preparation must not launch after the shutdown started.
    this.markJobsCancelled(active);
    const errors: unknown[] = [];
    const collect = (results: PromiseSettledResult<unknown>[]) => {
      for (const result of results) if (result.status === 'rejected') errors.push(result.reason);
    };
    const cleanup = (async () => {
      // Physical process ownership is independent of persistence. Always tear
      // down the process tree even when recording cancellation failed.
      for (const jobId of active) this.releaseMcp(jobId);
      // The shutdown is not a stop by the user: the jobs become `interrupted` (as after a crash) and the restart rule decides. The status changes
      // BEFORE the physical stop, so the end of the run (a `cancelled` event of the bridge) finds a job that is not running and writes nothing.
      collect(await Promise.allSettled(active.map(async (jobId) => {
        const projection = await this.agents.interruptJob(jobId); if (projection) this.publishLifecycle(projection);
      })));
      collect(await Promise.allSettled(active.map((jobId) => this.cancelSafely(jobId))));
      try { await this.idle(); } catch (error) { errors.push(error); }
      // The status reactions of the ended jobs (OMG of an interrupted job) and the waiting ones still go out, inside the shutdown timeout.
      try { await this.statusMarker.drain(); } catch (error) { errors.push(error); }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = await Promise.race([
      cleanup.then(() => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), this.maxShutdownWaitMs); }),
    ]);
    if (timer) clearTimeout(timer);
    // The Turn reviews run in the background: stop new ones and wait (bounded) for the ones in progress, then for their follow-up steps.
    try { await this.residentOptions.turnReview?.drain(); } catch (error) { errors.push(error); }
    await Promise.race([Promise.allSettled([...this.reviews]), new Promise<void>((resolve) => setTimeout(resolve, 1000).unref?.())]);
    if (expired) errors.push(new Error('Agent shutdown timed out while provider ownership remains quarantined'));
    if (errors.length) throw new AggregateError(errors, 'Agent shutdown encountered cleanup errors');
  }

  async submitFromUi(input: UiSubmission): Promise<{ disposition: 'inserted' | 'duplicate'; jobId: string }> {
    const workspacePath = await this.workspace.current();
    const uploads = input.attachments ?? [];
    if (uploads.length === 0) {
      const result = await this.agents.enqueueUiJob({ provider: input.provider, requestId: input.requestId,
        prompt: input.prompt, workspacePath });
      this.kick(AGENT_ROOM_KEY);
      return result;
    }
    // Attachment submit is atomic: write the files, then insert the row. Either failure removes the job directory.
    validateUploads(uploads);
    const jobId = randomUUID();
    const attachments = await storeAttachments({ workspace: workspacePath, jobId, uploads });
    let result: { disposition: 'inserted' | 'duplicate'; jobId: string };
    try {
      result = await this.agents.enqueueUiJob({ provider: input.provider, requestId: input.requestId, jobId, attachments,
        prompt: input.prompt.trim().length === 0 ? DEFAULT_ATTACHMENT_PROMPT : input.prompt, workspacePath });
    } catch (error) {
      await removeJobAttachments(workspacePath, jobId);
      throw error;
    }
    // A repeated request id resolves to the earlier job, which owns its own files.
    if (result.jobId !== jobId) await removeJobAttachments(workspacePath, jobId);
    this.kick(AGENT_ROOM_KEY);
    return result;
  }

  /**
   * Queues one scheduled run on its own queue (idempotent on the request id). The job is not an Agent room job and never uses a
   * session: the run starts a brand-new provider session.
   */
  async submitScheduled(input: ScheduleSubmission): Promise<{ disposition: 'inserted' | 'duplicate'; jobId: string }> {
    const workspacePath = await this.workspace.current();
    const result = await this.agents.enqueueScheduleJob({ provider: input.provider, requestId: input.requestId, prompt: input.prompt, workspacePath,
      ...(input.mcpAccountScope !== undefined ? { mcpAccountScope: input.mcpAccountScope } : {}) });
    this.kick(AGENT_SCHEDULE_QUEUE_KEY);
    return result;
  }

  /**
   * Queues one task run on the task queue (idempotent on `task-wake:<wakeId>`). The run resumes the dedicated session of its task.
   * Its output is stored in agent_outputs only: no LINE chat and no Agent room gets it.
   */
  async submitTask(request: TaskJobRequest, jobId?: string): Promise<{ disposition: 'inserted' | 'duplicate'; jobId: string }> {
    const result = await this.agents.enqueueTaskJob(request, jobId);
    this.kick(AGENT_TASK_QUEUE_KEY);
    return result;
  }
  /**
   * Resolves true when a queued or running job was cancelled.
   * `options` with `jobIds`: the jobs that the application of the stop already cancelled in the database (the Session transaction of `/stop`, or of the
   * UI stop). Only these jobs are stopped physically; no other job of the chat is cancelled. `replay` is true for a retry of a `/stop` that was applied.
   * `options` with `commandMessageId` (a chat without a Session): AgentRepository.applyChatStop applies the command in one transaction (or returns the
   * recorded jobs of an applied command) and gives the jobs.
   * Without options (a call that is no command) the stop cancels the queued and running jobs of the chat now, and those are its recorded jobs.
   * The resident cleanup stops only a resident process that serves one of these jobs, or that is idle (resetResidentsOfChat).
   */
  async stopChat(key: AgentQueueKey, options?: { jobIds: readonly string[]; replay: boolean } | { commandMessageId: string }): Promise<boolean> {
    let scope: { jobIds: readonly string[]; replay: boolean } | undefined;
    if (options && 'commandMessageId' in options) {
      if (key.accountId === null || isAgentScheduleQueueKey(key) || isAgentTaskQueueKey(key) || isAgentWorkerQueueKey(key)) return false;
      scope = await this.agents.applyChatStop(key, options.commandMessageId);
    } else scope = options;
    const id = identity(key);
    this.holdStarts(id);
    try {
      const cancelled = scope ? await this.agents.listJobProjections(scope.jobIds) : await this.agents.cancelConversationJobs(key) ?? [];
      // The job ids that the database cancelled are marked first (a job in its preparation never launches); the physical stop follows the
      // result: only the active job that was cancelled. The completion promise of that job is taken now, with no await between: the wait below
      // is for the end of exactly this job, not for the pump (the pump goes on to a newer job).
      const cancelledIds = new Set(cancelled.map((projection) => projection.jobId));
      this.markJobsCancelled(cancelledIds);
      // The failover timers of these jobs are cleared (memory only; the database state is the guard).
      this.failoverTurns?.cancelTimersOf([...cancelledIds]);
      const active = this.activeJobs.get(id);
      const stopActive = active !== undefined && cancelledIds.has(active);
      const stoppedJob = stopActive ? this.jobCompletion(active) : undefined;
      if (stopActive) this.releaseMcp(active);
      const physicalCancellation = stopActive ? this.bridge.cancel(active) : undefined;
      // The workers of the chat were cancelled in the same database transaction: a worker job that runs now stops with them.
      const workerStop = this.stopRunningWorkerJobs(cancelledIds);
      for (const projection of cancelled) { this.publishLifecycle(projection); this.reactCancelledQueued(projection); }
      if (physicalCancellation) await physicalCancellation;
      await workerStop.cancellations;
      const stoppedSubagents = await this.resetResidentsOfChat(key, cancelledIds);
      if (stoppedJob) await stoppedJob;
      await workerStop.ended;
      // A `/stop` that only stopped sub-agents (no job) is still a stop: the caller must not answer "nothing to stop".
      return cancelled.length > 0 || stopActive || stoppedSubagents;
    } finally { this.releaseStarts(id, key); }
  }

  /**
   * Stops the worker jobs that run now and are in the set (the database cancelled them already). The completion promises are taken in the same
   * step that finds the jobs (no await between). `cancellations` resolves when the owned processes have exited; `ended` when the pumps ended the jobs.
   */
  private stopRunningWorkerJobs(jobIds: ReadonlySet<string>): { cancellations: Promise<unknown>; ended: Promise<unknown> } {
    const running: string[] = [];
    for (const [id, jobId] of this.activeJobs) if (isWorkerLaneId(id) && jobIds.has(jobId)) running.push(jobId);
    const ended = running.map((jobId) => this.jobCompletion(jobId));
    for (const jobId of running) this.releaseMcp(jobId);
    return { cancellations: Promise.all(running.map((jobId) => this.bridge.cancel(jobId))), ended: Promise.all(ended) };
  }

  /** Stops the worker jobs that run now. The database cancelled them already (stop_worker); the queued ones never launch (the mark). */
  async stopWorkerJobs(jobIds: readonly string[]): Promise<void> {
    const ids = new Set(jobIds);
    this.markJobsCancelled(ids);
    this.endQueuedInMarker(ids, 'cancelled');
    const stop = this.stopRunningWorkerJobs(ids);
    await stop.cancellations;
    await stop.ended;
  }

  async stopJob(key: AgentQueueKey, jobId: string): Promise<boolean> {
    const cancelled = await this.agents.cancelJobForKey(key, jobId);
    if (!cancelled) return false;
    // Marked after the database change and before the physical cancel: a job in its preparation never launches. The completion promise of the
    // job is taken in the same step that finds it active (no await between); the wait is for the end of this job, never for the pump.
    this.markJobsCancelled([jobId]);
    const id = identity(key);
    const stoppedJob = this.activeJobs.get(id) === jobId ? this.jobCompletion(jobId) : undefined;
    if (stoppedJob) {
      this.releaseMcp(jobId);
      const physicalCancellation = this.bridge.cancel(jobId);
      this.publishLifecycle(cancelled);
      await physicalCancellation;
      await stoppedJob;
    } else { this.publishLifecycle(cancelled); this.reactCancelledQueued(cancelled); }
    return true;
  }

  /** The Turn Interrupt Port of the Interrupt Controller (14a): the three methods below under the names of the port. */
  turnInterruptPort(): TurnInterruptPort {
    return { steer: (jobId, text, messageIds) => this.steerTurn(jobId, text, messageIds), interrupt: (jobId, action) => this.interruptTurn(jobId, action),
      stopWorkers: (jobIds) => this.stopWorkerJobs(jobIds), roomBusy: (jobId) => this.roomBusyForJob(jobId),
      isSegmentJob: (jobId) => this.isSegmentJob(jobId), addItems: (jobId, messages) => this.addItems(jobId, messages) };
  }

  /** True when the job runs in segment mode now. */
  isSegmentJob(jobId: string): boolean { return !!this.liveTurns.get(jobId)?.segment; }

  /**
   * Segment mode INSERT (spec 14): adds one point for each message to the plan and moves the messages into the Turn (the effects of a steer echo).
   * It runs inside the lock of the runner. A supplement that comes during the plan segment waits for its end: with a plan it joins the plan;
   * with no plan (a normal reply) the result is `too_late`. `too_late` also when the runner read its final list. A throw before the points
   * exist gives QUEUE in the controller.
   */
  async addItems(jobId: string, messages: ReadonlyArray<{ messageId: string; text: string | null; fullText: string }>): Promise<'accepted' | 'too_late' | 'unsupported'> {
    const live = this.liveTurns.get(jobId);
    const segment = live?.segment;
    const replyPlan = this.residentOptions.replyPlan;
    if (!live || !segment || !replyPlan?.addItemsFromMessages) return 'unsupported';
    return segment.locked(async () => {
      if (!await segment.waitPlanPhase() || !segment.accepting) return 'too_late';
      const job = await this.agents.getJob(jobId);
      if (!job || job.status !== 'running' || !job.accountId || !job.chatId) return 'too_late';
      // The chat of the running job: a continuation job has no point of its own yet, so the points cannot give it.
      await replyPlan.addItemsFromMessages!(jobId, messages.map((message) => ({ messageId: message.messageId, text: message.text })),
        { accountId: job.accountId, chatId: job.chatId });
      for (const message of messages) segment.sourceTexts.set(message.messageId, message.fullText);
      // The job accepted the messages: they become candidates for the status message now, before any await.
      if (this.executions.get(jobId)?.statusChat) this.statusMarker.takeIn({ accountId: job.accountId, chatType: job.chatType as ReplyConversationKey['chatType'], chatId: job.chatId }, jobId, messages.map((message) => message.messageId));
      // The messages join the Turn now (state in_turn, supplied messages, job prompt, absorbed_version). A failure is a diagnostic: the points exist.
      try {
        const ref = this.turnRef({ jobId, sourceType: job.sourceType, turnId: job.turnId ?? null, accountId: job.accountId, chatId: job.chatId });
        if (ref) await this.residentOptions.conversationTurns?.steerEchoed?.(ref, live.generation, messages.map((message) => message.messageId));
      } catch (error) { this.reportFailure('persist', error, jobId); }
      return 'accepted';
    });
  }

  /**
   * Writes a message into the running turn of a Turn job. Only a resident run (Claude, or AGY) takes it ('accepted'); a run that is not resident (Codex)
   * is 'unsupported'. An AGY run has no input during a turn: the bridge holds the messages (no cancel) and sends them, in order, as one next prompt after the running prompt ends with end_turn; a job that does not run a turn now is 'too_late' (the bridge also answers 'too_late' when the result is taken already).
   * The text gets the line STEER_LINE first. The uuid of the write maps to the message ids in memory until the echo (or the failure) comes.
   */
  async steerTurn(jobId: string, text: string, messageIds: readonly string[]): Promise<'accepted' | 'too_late' | 'unsupported'> {
    const live = this.liveTurns.get(jobId);
    if (!live || !live.running) return 'too_late';
    if (live.residentKey === null || !this.bridge.steerResident) return 'unsupported';
    const uuid = randomUUID();
    let result: ResidentSteerResult;
    try { result = this.bridge.steerResident(live.residentKey, jobId, `${STEER_LINE}\n${text}`, uuid); }
    catch (error) { this.reportFailure('execute', error, jobId); return 'unsupported'; }
    // No await between the write and this line: the echo event cannot come before the mapping exists.
    if (result === 'accepted') live.steers.set(uuid, [...messageIds]);
    return result;
  }

  /**
   * Stops the running turn of a Turn job and resolves after the run stopped: the `interrupted` event, another end of the run, or the reset of the
   * resident process. The interrupt request goes first. When the bridge refuses it, or the run gives no end within INTERRUPT_RESET_MS, the resident
   * process is reset. The job status never changes here (the caller changed the database before). A run that is not resident is not touched.
   */
  async interruptTurn(jobId: string, action?: 'REPLAN' | 'CANCEL'): Promise<void> {
    // The queued sends of the old generation and its pending delivery rows go first: nothing of a replaced or stopped generation reaches LINE,
    // and the pump reads the `interrupted` event in time (a queue gap never holds the 2 s of the reset).
    this.dropQueuedSends(jobId);
    await this.cancelPendingDeliveries(jobId);
    const live = this.liveTurns.get(jobId);
    if (!live || !live.running) return;
    if (live.residentKey === null) {
      // A run that is not resident (Codex) has no interrupt request. A cancelled generation stops it like `/stop`: the physical cancel of the run.
      if ((await this.turnLatestGeneration(jobId))?.status !== 'cancelled' || !this.isJobActive(jobId)) return;
      const stoppedJob = this.jobCompletion(jobId);
      // A segment job: a segment that sent content runs to its end (the job row is cancelled, so its later sends are refused; the runner drops
      // the open points at the next segment check). Only a segment that sent nothing is cancelled physically.
      if (live.segment && await this.segmentSentContent(jobId, live)) {
        await settlesWithin(stoppedJob, INTERRUPT_STOP_WAIT_MS);
        return;
      }
      this.markJobsCancelled([jobId]);
      this.releaseMcp(jobId);
      try { await this.bridge.cancel(jobId); } catch (error) { this.reportFailure('execute', error, jobId); }
      await settlesWithin(stoppedJob, INTERRUPT_STOP_WAIT_MS);
      return;
    }
    const key = live.residentKey;
    const stopped = new Promise<void>((resolve) => { live.stopWaiters.push(resolve); });
    const reset = (): void => {
      live.resetForInterrupt = true;
      try {
        if (this.bridge.resetResident) this.bridge.resetResident(key);
        else this.bridge.resetResidents?.((candidate) => candidate === key);
      } catch (error) { this.reportFailure('execute', error, jobId); }
    };
    let requested = false;
    try { requested = this.bridge.interruptResident?.(key, jobId) ?? false; } catch (error) { this.reportFailure('execute', error, jobId); }
    if (!requested) reset();
    else if (!await settlesWithin(stopped, INTERRUPT_RESET_MS)) reset();
    // After a reset the run ends at once; the wait is bounded so a stuck run never holds the caller.
    await settlesWithin(stopped, INTERRUPT_STOP_WAIT_MS);
    // A CANCEL also resets a process that has open sub-agents: they stop and their notification is not relayed to the chat.
    if (action === 'CANCEL') {
      try {
        if ((this.bridge.residentInfos?.((candidate) => candidate === key) ?? []).some((info) => (info.openSubagents ?? 0) > 0)) {
          if (this.bridge.resetResident) this.bridge.resetResident(key);
          else this.bridge.resetResidents?.((candidate) => candidate === key);
        }
      } catch (error) { this.reportFailure('execute', error, jobId); }
    }
  }

  /**
   * True when the running segment of a segment job sent content to LINE (or may have). Plan segment: interim text was handed to the send since
   * the segment started. Item segment: the current point (read by its id) has the send marker. Closing segment: a point of the scope got the
   * send marker since the segment started. Between segments nothing runs. A read failure counts as true.
   */
  private async segmentSentContent(jobId: string, live: LiveTurn): Promise<boolean> {
    const replyPlan = this.residentOptions.replyPlan;
    const info = replyPlan?.segmentInfo?.(jobId);
    const segment = live.segment;
    if (!info || !segment) return true;
    if (info.phase === 'plan') return (live.interim?.tried ?? 0) > segment.interimAtSegmentStart;
    if (info.phase === 'between') return false;
    const items = this.residentOptions.segmentItems;
    try {
      if (info.phase === 'item') return (await items?.get(info.itemId!))?.sendTriedAt != null;
      const scope = await items?.scopeJobIds(jobId) ?? [jobId];
      return (await items?.list(scope) ?? []).some((item) => item.sendTriedAt !== null && item.sendTriedAt.getTime() >= segment.segmentStartedAt);
    } catch (error) { this.reportFailure('persist', error, jobId); return true; }
  }

  /**
   * True when the chat of the job shares the provider session with the Agent room (the shared admin chat) and a room job runs now.
   * An error counts as true: the caller then queues the message instead of writing it into a session that a room job may use.
   */
  async roomBusyForJob(jobId: string): Promise<boolean> {
    try {
      const job = await this.agents.getJob(jobId);
      if (!job || job.sourceType !== 'line' || !this.activeJobs.has(identity(AGENT_ROOM_KEY))) return false;
      return await this.agents.sharesAgentRoomHistory({ sourceType: 'line', accountId: job.accountId, chatType: job.chatType, chatId: job.chatId });
    } catch (error) { this.reportFailure('execute', error, jobId); return true; }
  }

  /** The `pending` delivery rows of a replaced or stopped generation become `cancelled` (the Output Gate rule). A failure is a diagnostic. */
  private async cancelPendingDeliveries(jobId: string): Promise<void> {
    if (typeof this.agents.cancelPendingDeliveries !== 'function') return;
    try { await this.agents.cancelPendingDeliveries(jobId); } catch (error) { this.reportFailure('persist', error, jobId); }
  }

  /** Wakes the callers of interruptTurn: the run of the job stopped. */
  private notifyStopped(live: LiveTurn): void {
    for (const wake of live.stopWaiters.splice(0)) wake();
  }

  /** Starts the generation of the job (the Session port). A failure is a diagnostic: the job runs without a generation (the Output Gate sends). */
  private async startTurnGeneration(job: ClaimedAgentJob): Promise<TurnGenerationRef | null> {
    const port = this.residentOptions.conversationTurns;
    const ref = this.turnRef(job);
    if (!port?.startGeneration || !ref) return null;
    try { return await port.startGeneration(ref); } catch (error) { this.reportFailure('persist', error, job.jobId); return null; }
  }

  /** The status of the newest generation of the job. A failure is a diagnostic and gives null. */
  private async turnLatestGeneration(jobId: string): Promise<{ status: string } | null> {
    const port = this.residentOptions.conversationTurns;
    if (!port?.latestGeneration) return null;
    try { return await port.latestGeneration(jobId); } catch (error) { this.reportFailure('persist', error, jobId); return null; }
  }

  /**
   * The services of the segment runner for one job. The time limits: a segment ends at the Codex timeout plus 60 s, never after the
   * time limit of the whole job (maxExecutionMs from the start of the job). When that limit is over before a segment starts, the job
   * ends on the normal TIMEOUT path.
   */
  private segmentDeps(job: ClaimedAgentJob, execution: ActiveExecution, codexTimeoutMs: number, jobStartedAt: number, systemPrompt?: string): SegmentRunnerDeps {
    const replyPlan = this.residentOptions.replyPlan as unknown as SegmentPlanPort;
    const sourceText = this.residentOptions.itemSourceText;
    return {
      jobId: job.jobId,
      run: (request) => this.bridge.run(request, { timeoutMs: codexTimeoutMs, ...(systemPrompt !== undefined ? { systemPrompt } : {}) }),
      plan: replyPlan,
      items: this.residentOptions.segmentItems!,
      // The full text of a supplement message (with its attachment paths) is in memory; any other point reads the stored message.
      ...(sourceText && job.accountId ? { sourceMessageText: async (_jobId: string, messageId: string) =>
        this.liveTurns.get(job.jobId)?.segment?.sourceTexts.get(messageId) ?? await sourceText(job.accountId!, messageId) } : {}),
      latestGenerationStatus: async () => ((await this.turnLatestGeneration(job.jobId))?.status ?? null) as Awaited<ReturnType<SegmentRunnerDeps['latestGenerationStatus']>>,
      ...(this.residentOptions.outputGate ? { outputGateCheck: () => this.residentOptions.outputGate!.check(job.jobId) } : {}),
      shouldStop: () => execution.deadlineExceeded || this.isJobCancelled(job.jobId),
      beforeSegment: () => {
        const now = Date.now();
        const limit = jobStartedAt + this.maxExecutionMs;
        if (now >= limit) {
          if (!execution.deadlineExceeded) {
            execution.deadlineExceeded = true;
            this.releaseMcp(job.jobId);
            execution.deadlineCancellation = this.cancelSafely(job.jobId);
            void execution.deadlineCancellation.catch(() => undefined);
          }
          return false;
        }
        // The send count of the new segment starts here (the stop rule reads what the running segment sent).
        const state = this.liveTurns.get(job.jobId);
        if (state?.segment) { state.segment.segmentStartedAt = now; state.segment.interimAtSegmentStart = state.interim?.tried ?? 0; }
        execution.deadlineAt = Math.min(now + codexTimeoutMs + 60_000, limit);
        this.scheduleScheduler();
        return true;
      },
      ...(this.residentOptions.setJobSubject ? { setSubject: async (messageId: string | null) => {
        try {
          // null: back to the first Turn message (the job source message when the Turn list is unknown).
          const target = messageId ?? (await this.agents.listJobMessageIds(job.jobId))[0] ?? job.sourceMessageId;
          if (target) this.residentOptions.setJobSubject!(job.jobId, target);
        } catch (error) { this.reportFailure('execute', error, job.jobId); }
      } } : {}),
      report: (error) => this.reportFailure('execute', error, job.jobId),
    };
  }

  /**
   * The resume check of a segment job (the bridge calls it for every run with a resume id). A running job whose resume id is the thread
   * id of its own segment run is valid. Any other request gets null: the caller then asks the stored-session check.
   */
  async validateResumeSegment(request: AgentRunRequest): Promise<ResumeSessionValidationResult | null> {
    const live = this.liveTurns.get(request.jobId);
    if (!live?.segment || !request.resumeSessionId || live.segment.threadId !== request.resumeSessionId) return null;
    if ((await this.agents.getJob(request.jobId))?.status !== 'running') return null;
    return { status: 'valid' };
  }

  /** Ends the generation at the end of the job. The job status maps to the generation status; the Interrupt Controller may have ended it before. */
  private async endTurnGeneration(job: ClaimedAgentJob, generation: TurnGenerationRef, status: AgentJobStatusProjection['status'] | undefined, failureCode: string | null): Promise<void> {
    const port = this.residentOptions.conversationTurns;
    if (!port?.endGeneration) return;
    const [mapped, reason]: ['completed' | 'failed' | 'cancelled', string | null] = status === 'completed' ? ['completed', null]
      : status === 'cancelled' ? ['cancelled', 'cancelled'] : status === 'interrupted' ? ['failed', 'interrupted'] : ['failed', failureCode ?? 'run_ended'];
    try { await port.endGeneration(generation, mapped, reason); } catch (error) { this.reportFailure('persist', error, job.jobId); }
  }

  /** The steer echo: the Agent read the messages of the uuid. The messages join the Turn (one transaction in the port); then the uuid is forgotten. */
  private async handleSteerEcho(job: ClaimedAgentJob, live: LiveTurn | undefined, uuid: string, interim: InterimState): Promise<void> {
    const messageIds = live?.steers.get(uuid);
    if (!live || !messageIds) return;
    // The Agent read the messages: they become candidates for the status message now, before any await.
    const echoed = this.executions.get(job.jobId);
    if (echoed?.statusChat) this.statusMarker.takeIn(echoed.key as ReplyConversationKey, job.jobId, messageIds);
    // The next segment of the job answers the steer: it goes before the queued progress segments of the chat.
    interim.answerNext = true;
    // The absorbed message is the subject of this segment and of the later sends of the job (the first message of the steer).
    const subject = messageIds[0];
    if (subject) {
      try { this.residentOptions.setJobSubject?.(job.jobId, subject); } catch (error) { this.reportFailure('execute', error, job.jobId); }
    }
    try {
      const ref = this.turnRef(job);
      if (ref) await this.residentOptions.conversationTurns?.steerEchoed?.(ref, live.generation, messageIds);
    } catch (error) { this.reportFailure('persist', error, job.jobId); }
    finally { live.steers.delete(uuid); }
  }

  /** The turn failed before the echo of these steers: their messages get the verdict `queue` and stay pending (the next Turn). */
  private async queueUnechoedSteers(job: ClaimedAgentJob, live: LiveTurn, uuids: readonly string[]): Promise<void> {
    const messageIds = uuids.flatMap((uuid) => live.steers.get(uuid) ?? []);
    for (const uuid of uuids) live.steers.delete(uuid);
    if (messageIds.length === 0) return;
    try {
      const ref = this.turnRef(job);
      if (ref) await this.residentOptions.conversationTurns?.steerNotEchoed?.(ref, messageIds);
    } catch (error) { this.reportFailure('persist', error, job.jobId); }
  }

  async retryJob(key: AgentQueueKey, jobId: string): Promise<boolean> {
    const fence = jobFence(key, jobId);
    if (this.retrying.has(fence) || this.shuttingDown) return false;
    this.retrying.add(fence);
    try {
      const workspacePath = await this.workspace.current();
      const projection = await this.agents.retryJobForKey(key, jobId, workspacePath);
      if (!projection) return false;
      this.publishLifecycle(projection);
      // The retry queues the same job again. It does not call the status marker: the retried job enters the marker at its claim (`start`).
      if (!this.shuttingDown) this.kick(key);
      return true;
    } finally { this.retrying.delete(fence); }
  }

  getJobEvents(key: AgentQueueKey, jobId: string): Promise<AgentEvent[]> {
    return this.agents.listJobEvents(key, jobId);
  }

  queryQuota(provider: AgentProvider, account?: AgentAccountRef): Promise<unknown> {
    if (!this.bridge.queryQuota) return Promise.reject(new Error('Provider quota query is unavailable'));
    return this.bridge.queryQuota(provider, account);
  }

  /** Events of a scheduled run (never room events: the room's own lookup excludes schedule jobs). */
  getScheduleJobEvents(jobId: string): Promise<AgentEvent[]> {
    return this.agents.listJobEvents(AGENT_SCHEDULE_QUEUE_KEY, jobId);
  }

  /** Agent room events: a room job, or an admin-direct LINE job while that chat is shared; anything else is empty. */
  getRoomJobEvents(jobId: string): Promise<AgentEvent[]> {
    return this.agents.listRoomJobEvents(jobId);
  }

  /**
   * The physical part of `/new` and of the UI "new session". The database part is already one transaction that cancelled the jobs and raised the
   * generation (ConversationService.closeForCommand for a direct chat with a Session, `options.jobIds` are its job ids; AgentRepository.
   * resetConversationForMessage for a command of another chat; resetGeneration for a UI action without a command). A retry of an applied command only
   * stops its recorded jobs and cleans the residents again.
   */
  async resetChat(key: AgentQueueKey, commandMessageId?: string, options: { jobIds?: readonly string[] } = {}): Promise<void> {
    // Scheduled runs have no session to reset; resetting their queue only stops what is queued or running.
    if (isAgentScheduleQueueKey(key)) { await this.stopChat(key); return; }
    // A task run has no chat session to reset: its session belongs to its task. This must never reset the Agent room.
    if (isAgentTaskQueueKey(key)) return;
    // A worker run has no chat session to reset either: its workers are cancelled with the chat that started them.
    if (isAgentWorkerQueueKey(key)) return;
    const id = identity(key);
    this.holdStarts(id);
    try {
      const committed: AgentJobStatusProjection[] = [];
      // True when the jobs of this reset are recorded with an application. An old command with no record stops no resident process.
      let recordedKnown = true;
      if (options.jobIds !== undefined && key.accountId !== null) {
        committed.push(...await this.agents.listJobProjections(options.jobIds));
      }
      else if (commandMessageId && key.accountId !== null) {
        const reset = await this.agents.resetConversationForMessage(key, commandMessageId);
        if (reset.result === 'stale') return;
        committed.push(...reset.cancelledJobs);
        recordedKnown = reset.recorded;
      }
      else {
        const resets = await Promise.all(AgentProviderSchema.options.flatMap((provider) =>
          // A LINE chat owns LINE sessions; the shared Agent room owns the account-less UI sessions.
          [this.agents.resetGeneration({ ...key, provider, sourceType: key.accountId === null ? 'ui' : 'line' })]));
        for (const reset of resets) committed.push(...reset.cancelledJobs);
      }
      // The physical stop follows the database result: only a job that this call cancelled in the database is stopped. A running job of a newer
      // generation (a new message after the first run of `/new`, while the command is retried) is not in the result and stays alive.
      const cancelledIds = new Set(committed.map((projection) => projection.jobId));
      // The job ids that the database cancelled are marked first: a job of this result that is still in its preparation never launches.
      this.markJobsCancelled(cancelledIds);
      // The failover timers of these jobs are cleared (memory only; the database state is the guard).
      this.failoverTurns?.cancelTimersOf([...cancelledIds]);
      const active = this.activeJobs.get(id);
      const stopActive = active !== undefined && cancelledIds.has(active);
      // The completion promises of the stopped jobs are taken here, in the same step that finds the jobs (no await between). The wait at the
      // end is for the end of exactly these jobs, never for a pump: the pump goes on to claim a newer job, and that wait would be for it.
      const stoppedJobs: Promise<void>[] = [];
      if (stopActive) stoppedJobs.push(this.jobCompletion(active));
      if (stopActive) this.releaseMcp(active);
      const physicalCancellation = stopActive ? this.bridge.cancel(active) : undefined;
      // The room and the admin's direct chat share one conversation: a reset on either side also cancels the other
      // side's jobs, and a running one is a live provider process that must be stopped here too.
      const otherCancellations: Promise<void>[] = [];
      // The workers of the chat were cancelled in the same database transaction: a worker job that runs now stops with them.
      const workerStop = this.stopRunningWorkerJobs(cancelledIds);
      otherCancellations.push(workerStop.cancellations.then(() => undefined));
      stoppedJobs.push(workerStop.ended.then(() => undefined));
      for (const projection of committed) {
        // A worker job has its own lanes: stopRunningWorkerJobs found it above.
        if (projection.sourceType === 'worker') continue;
        const ownerId = identity(projection.sourceType === 'ui' ? AGENT_ROOM_KEY : projection.sourceType === 'schedule' ? AGENT_SCHEDULE_QUEUE_KEY
          : projection.sourceType === 'task' ? AGENT_TASK_QUEUE_KEY
          : { accountId: projection.accountId, chatType: projection.chatType, chatId: projection.chatId });
        const otherActive = ownerId === id ? undefined : this.activeJobs.get(ownerId);
        if (otherActive === projection.jobId) {
          stoppedJobs.push(this.jobCompletion(otherActive));
          this.releaseMcp(otherActive);
          otherCancellations.push(this.bridge.cancel(otherActive));
        }
      }
      for (const projection of committed) { this.publishLifecycle(projection); this.reactCancelledQueued(projection); }
      if (physicalCancellation) await physicalCancellation;
      await Promise.all(otherCancellations);
      // Only a resident process that serves a recorded job, or an idle one, stops; a process that serves another job (a newer Session) stays.
      if (recordedKnown) await this.resetResidentsOfChat(key, cancelledIds);
      // Wait only for the end of the jobs that this call stopped (taken above): a job of a newer generation keeps running.
      await Promise.all(stoppedJobs);
    } finally { this.releaseStarts(id, key); }
  }

  private holdStarts(id: string): void { this.stopping.set(id, (this.stopping.get(id) ?? 0) + 1); }

  /** Holds the start of the queued jobs of one chat (the direct turn gate). Each call needs one `releaseQueue`. */
  holdQueue(key: AgentQueueKey): void { this.holdStarts(identity(key)); }

  /** Ends one `holdQueue`. With `foldQueued` the next claim of the chat folds all queued followers of the lead into its run. */
  releaseQueue(key: AgentQueueKey, options: { foldQueued?: boolean; stalled?: boolean; turnMessageIds?: readonly string[] } = {}): void {
    const id = identity(key);
    if (options.turnMessageIds && options.turnMessageIds.length > 0) this.turnMessagesNextClaim.set(id, { ids: options.turnMessageIds, at: Date.now() });
    else this.turnMessagesNextClaim.delete(id);
    if (options.foldQueued === true) this.foldNextClaim.add(id);
    // The mark is for the next claim of the chat only: that job gets the stalled line in its run prompt.
    if (options.stalled === true) this.stalledNextClaim.add(id); else this.stalledNextClaim.delete(id);
    this.releaseStarts(id, key);
  }

  private releaseStarts(id: string, key: AgentQueueKey): void {
    const count = this.stopping.get(id);
    if (count === 1) {
      this.stopping.delete(id);
      this.kick(key);
      const releasedPump = this.pumps.get(id);
      if (releasedPump) void releasedPump.then(() => this.refillQueued(), () => this.refillQueued());
      else this.refillQueued();
    }
    else if (count !== undefined) this.stopping.set(id, count - 1);
  }

  async getChatStatus(key: AgentQueueKey): Promise<{ runningJobId: string | null }> {
    return { runningJobId: this.activeJobs.get(identity(key)) ?? null };
  }

  /** `id` is the identity of the pump: the identity of the key, or the lane id of the worker queue (activeJobs and pumps use it). */
  private async pump(key: AgentQueueKey, id: string = identity(key)): Promise<boolean> {
    const scheduledQueue = hasOwnSlot(key);
    let madeProgress = false;
    while (true) {
      if (this.shuttingDown || this.stopping.has(id)) return madeProgress;
      const accountSlots = (this.activeAccountSlots.get(slotOf(key)) ?? 0)
        + (this.reservedAccountSlots.get(slotOf(key)) ?? 0);
      if (accountSlots >= (scheduledQueue ? ownSlotLimit(key) : this.maxConcurrentPerAccount)) return madeProgress;
      // Scheduled runs, task runs and worker runs use only their own slot: they neither wait for nor take a provider slot of the room or a LINE chat.
      if (!scheduledQueue && this.providerSlotsInUse() + this.reservedProviderSlots >= this.maxConcurrentExecutions) {
        return madeProgress;
      }
      const releaseProviderReservation = () => { if (!scheduledQueue) this.reservedProviderSlots -= 1; };
      if (!scheduledQueue) this.reservedProviderSlots += 1;
      this.reservedAccountSlots.set(slotOf(key), (this.reservedAccountSlots.get(slotOf(key)) ?? 0) + 1);
      let job;
      try { job = await (this.foldNextClaim.has(id) ? this.agents.claimNext(key, { foldQueued: true }) : this.agents.claimNext(key)); }
      catch (error) {
        releaseProviderReservation();
        this.releaseAccountReservation(slotOf(key));
        throw error;
      }
      this.foldNextClaim.delete(id);
      // A job with a turn_id takes nothing from the memory maps: its text, mark and files come from its Turn (migration 149).
      const stalledTurn = this.stalledNextClaim.delete(id) && job?.sourceType === 'line' && !job.turnId;
      const pendingTurn = this.turnMessagesNextClaim.get(id);
      this.turnMessagesNextClaim.delete(id);
      if (job && job.sourceType === 'line' && !job.turnId && pendingTurn && Date.now() - pendingTurn.at <= TURN_MESSAGES_TTL_MS) this.turnMessagesByJob.set(job.jobId, pendingTurn.ids);
      if (!job) {
        releaseProviderReservation();
        this.releaseAccountReservation(slotOf(key));
        return madeProgress;
      }
      madeProgress = true;
      this.activeJobs.set(id, job.jobId);
      this.registerJobCompletion(job.jobId);
      this.activeAccountSlots.set(slotOf(key), (this.activeAccountSlots.get(slotOf(key)) ?? 0) + 1);
      releaseProviderReservation();
      this.releaseAccountReservation(slotOf(key));
      if (this.shuttingDown) {
        try {
          this.markJobsCancelled([job.jobId]);
          this.releaseMcp(job.jobId);
          // A job that was claimed while the app shuts down never launched: it becomes interrupted (the restart rule decides), not cancelled.
          const [physical, projection] = await Promise.allSettled([this.cancelSafely(job.jobId), this.agents.interruptJob(job.jobId)]);
          if (projection.status === 'fulfilled' && projection.value) this.publishLifecycle(projection.value);
          void physical;
        } finally {
          // The job ends here without a pump: its followers leave the queue and the job ends as interrupted in the marker (the same
          // free-mode and message rule as the claim below).
          if (this.isStatusJob(job)) {
            for (const folded of job.foldedJobs ?? []) this.statusMarker.fold(key as ReplyConversationKey, folded.jobId, job.jobId);
            await this.finishStatus(key as ReplyConversationKey, job.jobId, 'interrupted').catch(() => undefined);
          }
          this.activeJobs.delete(id);
          this.completeJob(job.jobId);
          const accountCount = (this.activeAccountSlots.get(slotOf(key)) ?? 1) - 1;
          if (accountCount > 0) this.activeAccountSlots.set(slotOf(key), accountCount);
          else this.activeAccountSlots.delete(slotOf(key));
        }
        return madeProgress;
      }
      this.publishLifecycle(job);
      const execution: ActiveExecution = { jobId: job.jobId, key: { ...key },
        messageId: job.sourceType === 'line' ? job.sourceMessageId : null,
        deadlineAt: 0, nextHeartbeatAt: 0, deadlineExceeded: false,
        heartbeatPhase: 0, statusChat: false, terminalPending: false, terminal: false };
      // A LINE job shows the chat status unless it is a free-mode job: the value of the claimed job row, the one that noteQueued got.
      execution.statusChat = this.isStatusJob(job);
      let timeoutPersisted = false;
      // Set after the routing; the turn lifecycle of a failed, completed or cancelled turn reads it (P5 B3b).
      let turnContext: FailoverTurnContext | undefined;
      // Jobs folded into this job at the claim (CliTalkAgent R2 drain). They share this run and settle with it.
      const foldedJobs = job.foldedJobs ?? [];
      // The claim takes in the messages of the job BEFORE any preparation (an early failure then has the newest message): the folded followers
      // leave the queue, the job starts, and its messages become candidates for the status message. The chat shows NICE.
      if (execution.statusChat) {
        const chatKey = key as ReplyConversationKey;
        for (const folded of foldedJobs) this.statusMarker.fold(chatKey, folded.jobId, job.jobId);
        this.statusMarker.start(chatKey, job.jobId, [job.sourceMessageId, ...foldedJobs.map((folded) => folded.sourceMessageId),
          ...(this.turnMessagesByJob.get(job.jobId) ?? [])]);
        if (job.turnId && typeof this.agents.listJobMessageIds === 'function') {
          const turnIds = await this.agents.listJobMessageIds(job.jobId).catch(() => [] as string[]);
          this.statusMarker.takeIn(chatKey, job.jobId, turnIds);
        }
      }
      let foldWorkspace: string | null = null;
      // Set when quoted files were copied into the job directory; the directory is removed when the job ends.
      let replyFilesWorkspace: string | null = null;
      /** The key, plan and epoch of a resident schedule run; set when the run starts on the resident process. */
      let scheduleResident: { key: string; scheduleId: string; epoch: number; restartHours: number } | null = null;
      const source: AgentRunRequest['source'] = job.sourceType === 'line'
        ? { type: 'line', accountId: job.accountId, chatType: job.chatType, chatId: job.chatId, messageId: job.sourceMessageId! }
        : { type: job.sourceType, requestId: job.sourceRequestId! };
      // A task run: the task, its dedicated provider session (read before the turn) and the task rows. Other jobs leave these unset.
      const taskId = job.sourceType === 'task' ? job.taskId ?? null : null;
      const tasks = this.residentOptions.tasks;
      let taskSession: AgentTaskSession | null = null;
      try {
        // A worker job was claimed: its worker row becomes running. A failure is a diagnostic; the job runs on.
        if (job.sourceType === 'worker') {
          await Promise.resolve(this.residentOptions.workerRuns?.started(job.jobId)).catch((error: unknown) => this.reportFailure('persist', error, job.jobId));
        }
        if (job.sourceType === 'task') {
          // A closed task runs nothing: the job is cancelled and its wake ends as failed (task_closed).
          let closed = false;
          let unavailable: string | null = null;
          if (!tasks || taskId === null) unavailable = 'TASK_UNAVAILABLE';
          else {
            try {
              const row = await tasks.getTask(taskId);
              if (!row) unavailable = 'TASK_NOT_FOUND';
              else closed = row.status === 'done' || row.status === 'canceled';
            } catch (taskError) { this.reportFailure('prepare', taskError, job.jobId); unavailable = 'TASK_UNAVAILABLE'; }
          }
          if (closed) {
            const projection = await this.agents.cancelJob(job.jobId);
            if (projection) { execution.terminal = true; this.publishLifecycle(projection); }
            await tasks!.finishWakeForJob(job.jobId, 'failed', 'task_closed').catch((error: unknown) => this.reportFailure('persist', error, job.jobId));
            continue;
          }
          if (unavailable) {
            const failEvent: AgentEvent = { type: 'failed', code: unavailable, message: 'The task of this job is unavailable.', retryable: false };
            await this.agents.appendEvent(job.jobId, failEvent).catch((error: unknown) => this.reportFailure('persist', error, job.jobId));
            const projection = await this.agents.failJob(job.jobId);
            if (projection) { execution.terminal = true; this.publishLifecycle(projection); await this.onEvent?.(job.jobId, failEvent); }
            continue;
          }
        }
        // The Session of the Turn goes QUEUED -> PROCESSING (a continuation job of the same Turn takes the Session over).
        await this.notifyTurnClaimed(job);
        let effectivePrompt = job.prompt;
        // A worker job has no MCP and no `/mcp` prompt: its prompt is the task text of the main Agent.
        if (this.resolvePromptContext && job.sourceType !== 'worker') {
          try {
            const enriched = await this.resolvePromptContext({
              jobId: job.jobId,
              sourceType: job.sourceType === 'line' ? 'line' : 'ui',
              prompt: job.prompt,
            });
            if (enriched) effectivePrompt = enriched.enrichedPrompt;
          } catch (contextError) {
            this.reportFailure('prepare', contextError, job.jobId);
            const failEvent: AgentEvent = {
              type: 'failed',
              code: 'MCP_ACCESS_DENIED',
              message: 'MCP internal query failed.',
              retryable: false,
            };
            await this.agents.appendEvent(job.jobId, failEvent).catch((error: unknown) => this.reportFailure('persist', error, job.jobId));
            const projection = await this.agents.failJob(job.jobId);
            if (projection) {
              execution.terminal = true;
              this.publishLifecycle(projection);
              this.sendReaction(execution, 'SAD', 'failed');
              await this.onEvent?.(job.jobId, failEvent);
            }
            continue;
          }
        }
        // CliTalkAgent discord.rs parts.join("\n"): the lead prompt and each folded prompt form ONE message of ONE turn.
        if (foldedJobs.length > 0) effectivePrompt = [effectivePrompt, ...foldedJobs.map((folded) => folded.prompt)].join('\n');
        // The person stopped in the middle: one system line before the messages, in the run request only.
        if (stalledTurn) effectivePrompt = `${STALLED_TURN_LINE}\n${effectivePrompt}`;
        // Workspace and provider tools are decided here from the job row and handed to the runner as data.
        let prepared: AgentJobPlan;
        try { prepared = await this.environment.prepare(job.jobId, job.workspacePath); }
        catch (error) { this.reportFailure('prepare', error, job.jobId); prepared = { ok: false, code: 'WORKSPACE_UNAVAILABLE', message: 'The Agent workspace is unavailable.' }; }
        if (!prepared.ok) {
          const failEvent: AgentEvent = { type: 'failed', code: prepared.code, message: prepared.message, retryable: false };
          await this.agents.appendEvent(job.jobId, failEvent).catch((error: unknown) => this.reportFailure('persist', error, job.jobId));
          const projection = await this.agents.failJob(job.jobId);
          if (projection) {
            execution.terminal = true;
            this.publishLifecycle(projection);
            this.sendReaction(execution, 'SAD', 'failed');
            await this.onEvent?.(job.jobId, failEvent);
          }
          continue;
        }
        // A distill run (a schedule-queue job of the memory distill) is a background read-only one-shot: no file tool, no web tool, no extra MCP
        // server, and no LINEJS MCP tool (see the MCP block below). The app saves the facts from its output.
        const distillRun = isSessionDistillRequestId(job.sourceRequestId);
        const { extensions: preparedExtensions, ...preparedBase } = prepared;
        const plan: typeof prepared = distillRun ? { ...preparedBase, tools: DISTILL_RUN_TOOLS } : prepared;
        void preparedExtensions;
        foldWorkspace = plan.workspacePath;
        // A room job reads and writes the session the claim fixed for it (the admin-direct session while shared, else its own);
        // every other job uses its chat's session. A scheduled run has NO session (see below).
        // A task run has no agent_sessions key either: its session is the row of its task (read below).
        const scheduledRun = job.sourceType === 'schedule' || job.sourceType === 'task' || job.sourceType === 'worker';
        // A scheduled run and a worker run are one-shot runs with no resident process and no chat Turn settings.
        const isolatedRun = job.sourceType === 'schedule' || job.sourceType === 'worker';
        const initialSessionKey = scheduledRun ? undefined : job.sessionKey ?? { ...key, provider: job.provider, sourceType: job.sourceType } as SessionKey;
        const initialGeneration = job.sessionGeneration ?? job.generation;
        // The CLI account source of the run (P4, decision D13; P5 routing, plan D21). A failed lookup or binding fails the job: it never runs on another account.
        // With the failover switch on, the router picks the provider and source at the start of the turn and applyRoute applies the pick.
        let account: AgentAccountRef = { id: job.provider, kind: 'system' };
        let routedSessionKey = initialSessionKey;
        let routedGeneration = initialGeneration;
        /** Set when applyRoute started a new generation: the provider and generation that ran before. */
        let switchedFrom: { provider: AgentProvider; generation: number } | undefined;
        let routingFailure: { code: 'ALL_SOURCES_EXHAUSTED' | 'NO_AVAILABLE_SOURCE'; text: string } | undefined;
        let routingPending: PendingTurn | null = null;
        const accountSources = this.residentOptions.accountSources;
        const failover = this.residentOptions.failover;
        if (accountSources) {
          try {
            // A worker job always runs on Codex: no provider switch (the router could pick Claude with more permission). When Codex is not
            // available the run fails with its real error code.
            if (failover && job.sourceType !== 'worker' && await failover.routing.enabled()) {
              const pending = scheduledRun ? null : await failover.pendingTurns.findByJob(job.jobId);
              routingPending = pending && pending.activeJobId === job.jobId ? pending : null;
              const decision = await failover.routing.routeFor({ job, ...(initialSessionKey ? { sessionKey: initialSessionKey } : {}),
                sessionGeneration: initialGeneration, excluded: routingPending?.attemptedSourceIds ?? [] });
              if (decision.kind === 'all_sources_exhausted') routingFailure = { code: 'ALL_SOURCES_EXHAUSTED', text: ALL_SOURCES_EXHAUSTED_TEXT };
              else if (decision.kind === 'no_available_source') routingFailure = { code: 'NO_AVAILABLE_SOURCE', text: NO_AVAILABLE_SOURCE_TEXT };
              else {
                // AGY has no account source: its route has no source id, and its account reference is the system one named `agy`.
                const row = decision.provider === 'agy' ? null : await accountSources.get(decision.sourceId);
                if (decision.provider !== 'agy' && !row) throw new Error('The account source of the job does not exist.');
                const applied = await this.agents.applyRoute({ jobId: job.jobId, ...(initialSessionKey ? { sessionKey: initialSessionKey } : {}),
                  sessionGeneration: initialGeneration, provider: decision.provider, sourceId: decision.provider === 'agy' ? null : decision.sourceId });
                account = row ? { id: row.sourceId, kind: row.kind } : { id: 'agy', kind: 'system' };
                // The run goes on with the applied provider, session and generation.
                job.provider = decision.provider;
                if (applied.sessionKey) {
                  routedSessionKey = applied.sessionKey;
                  routedGeneration = applied.generation;
                  job.sessionKey = applied.sessionKey;
                  job.sessionGeneration = applied.generation;
                  job.generation = applied.generation;
                }
                if (applied.switched && applied.previous) {
                  switchedFrom = applied.previous;
                  // CliTalkAgent chat.rs 950-970: the notice goes out only when the provider changes.
                  if (applied.previous.provider !== decision.provider && job.sourceType === 'line') {
                    this.sendFailoverNotice(job, `已切換至 ${decision.provider === 'codex' ? 'Codex' : decision.provider === 'agy' ? 'AGY' : 'Claude'}`);
                  }
                }
              }
            } else if (job.provider === 'agy') {
              // Routing is off: an AGY job keeps AGY. AGY has no account source, so the job stores none.
              account = { id: 'agy', kind: 'system' };
            } else {
              const row = initialSessionKey
                ? await accountSources.get(await this.agents.bindSessionAccountSource(initialSessionKey, initialGeneration))
                : await accountSources.effectiveDefault(job.provider);
              if (!row) throw new Error('The account source of the job does not exist.');
              account = { id: row.sourceId, kind: row.kind };
              await this.agents.setJobAccountSource(job.jobId, account.id);
            }
          } catch (error) {
            this.reportFailure('persist', error, job.jobId);
            const event: AgentEvent = { type: 'failed', code: 'ACCOUNT_SOURCE_UNAVAILABLE', message: 'The CLI account source could not be resolved; retry later.', retryable: true };
            await this.agents.appendEvent(job.jobId, event).catch((persistError: unknown) => this.reportFailure('persist', persistError, job.jobId));
            const projection = await this.agents.failJob(job.jobId);
            if (projection) { execution.terminal = true; this.publishLifecycle(projection); this.sendReaction(execution, 'SAD', 'failed'); await this.onEvent?.(job.jobId, event); }
            continue;
          }
        }
        turnContext = { job, queueKey: key, sessionKey: routedSessionKey, sessionGeneration: routedGeneration, sourceId: account.id,
          userText: [job.prompt, ...foldedJobs.map((folded) => folded.prompt)].join('\n') };
        // CliTalkAgent supersede_matching: a resent text replaces the open pending rows of the chat. A continuation job does not.
        if (this.failoverTurns && !routingPending) await this.failoverTurns.supersede(turnContext);
        if (routingFailure && failover) {
          // CliTalkAgent chat.rs 1370-1390: a turn that finds no route is kept as an exhausted pending turn, so a recovery can run it again.
          // A scheduled run keeps none (plan D25). A turn that is already pending keeps its row.
          if (!scheduledRun && initialSessionKey && !routingPending) {
            try {
              const userText = [job.prompt, ...foldedJobs.map((folded) => folded.prompt)].join('\n');
              const recorded = await failover.pendingTurns.recordFailure({ originJobId: job.jobId, lineageKey: routeKeyFor(initialSessionKey), userText,
                provider: job.provider, sourceId: null, hadToolActivity: false, hadEffectiveOutput: false, error: routingFailure.text });
              if (recorded && recorded !== 'cancelled') await failover.pendingTurns.markExhausted(recorded.pendingId);
            } catch (error) { this.reportFailure('persist', error, job.jobId); }
          }
          const event: AgentEvent = { type: 'failed', code: routingFailure.code, message: routingFailure.text, retryable: true };
          await this.agents.appendEvent(job.jobId, event).catch((persistError: unknown) => this.reportFailure('persist', persistError, job.jobId));
          const projection = await this.agents.failJob(job.jobId);
          if (projection) { execution.terminal = true; this.publishLifecycle(projection); this.sendReaction(execution, 'SAD', 'failed'); await this.onEvent?.(job.jobId, event); }
          if (job.sourceType === 'line') this.sendFailoverNotice(job, routingFailure.text);
          // A continuation that finds no route again goes back to exhausted.
          if (this.failoverTurns) await this.failoverTurns.afterFailure(turnContext, event);
          continue;
        }
        const sessionKey = routedSessionKey;
        const sessionGeneration = routedGeneration;
        // Attachments must still exist on every run, including a retry; a missing file fails the job instead of being dropped.
        let attachmentFiles: ResolvedAttachment[] = [];
        if (job.sourceType === 'ui' && job.attachments?.length) {
          try { attachmentFiles = await resolveStoredAttachments(plan.workspacePath, job.jobId, job.attachments); }
          catch (attachmentError) {
            this.reportFailure('prepare', attachmentError, job.jobId);
            const failEvent: AgentEvent = { type: 'failed', code: 'ATTACHMENT_MISSING',
              message: attachmentError instanceof AgentAttachmentError ? attachmentError.message : '附件檔案已遺失，無法執行這項工作。', retryable: false };
            await this.agents.appendEvent(job.jobId, failEvent).catch((error: unknown) => this.reportFailure('persist', error, job.jobId));
            const projection = await this.agents.failJob(job.jobId);
            if (projection) {
              execution.terminal = true;
              this.publishLifecycle(projection);
              this.sendReaction(execution, 'SAD', 'failed');
              await this.onEvent?.(job.jobId, failEvent);
            }
            continue;
          }
        }
        // A room job reads and writes the session the claim fixed for it (the admin-direct session while shared, else its
        // own); every other job uses its chat's session. A room job stamped for another target (the binding changed since
        // it was queued) starts fresh and binds to the target's current generation.
        // A scheduled run has NO session: no lookup, no resume, no bind. Every run starts a brand-new provider session, and the
        // approval key below is unique to the job so nothing carries over to or from the room or another run.
        const resume = sessionKey ? await this.agents.lookupSession({ ...sessionKey, workspacePath: plan.workspacePath }) : null;
        // A task run resumes the session of its task. The provider is final here (the route is applied), so a provider that differs
        // from the one of the session starts the session again first. The generation read here guards the bind after the turn.
        if (tasks && taskId !== null) {
          try {
            await tasks.resetSessionForProvider(taskId, job.provider);
            taskSession = await tasks.getSession(taskId);
          } catch (sessionError) {
            this.reportFailure('prepare', sessionError, job.jobId);
            const failEvent: AgentEvent = { type: 'failed', code: 'TASK_UNAVAILABLE', message: 'The session of the task could not be read.', retryable: true };
            await this.agents.appendEvent(job.jobId, failEvent).catch((error: unknown) => this.reportFailure('persist', error, job.jobId));
            const projection = await this.agents.failJob(job.jobId);
            if (projection) { execution.terminal = true; this.publishLifecycle(projection); await this.onEvent?.(job.jobId, failEvent); }
            continue;
          }
        }
        const request: AgentRunRequest = { jobId: job.jobId, provider: job.provider, source, prompt: effectivePrompt,
          workspacePath: plan.workspacePath, tools: plan.tools, account, ...(plan.extensions ? { extensions: plan.extensions } : {}),
          ...(sessionGeneration === job.generation && resume?.generation === job.generation ? { resumeSessionId: resume.externalSessionId } : {}),
          ...(taskSession?.externalSessionId ? { resumeSessionId: taskSession.externalSessionId } : {}) };

        const current = await this.agents.getJob(job.jobId);
        // The job's own state decides, never the chat hold (`stopping` only stops new claims): the database status, and the cancellation mark.
        if (this.isJobCancelled(job.jobId) || current?.status !== 'running') {
          if (current?.status === 'running') { const projection = await this.agents.cancelJobForKey(key, job.jobId); if (projection) this.publishLifecycle(projection); }
          continue;
        }
        // Claude and AGY LINE and room jobs run on a resident process; Codex and a schedule that is not resident keep the one-shot path.
        // A resident AGY process is one `agy acp` process with an open ACP session (bridge: agy-resident.ts).
        // A run of a resident schedule shares the process of the key `schedule:<scheduleId>:<epoch>`: no agent_sessions row, no resume id.
        // The plan is read again for each run, so a schedule that was disabled, edited or deleted after the job was queued runs one-shot.
        let schedulePlan: { scheduleId: string; epoch: number; restartHours: number } | null = null;
        if (job.sourceType === 'schedule' && (job.provider === 'claude' || job.provider === 'agy') && job.sourceRequestId
          && this.residentOptions.scheduleResident && typeof this.bridge.runResident === 'function') {
          try { schedulePlan = await this.residentOptions.scheduleResident.plan(job.sourceRequestId); }
          catch (error) { this.reportFailure('prepare', error, job.jobId); }
        }
        const scheduleKey = schedulePlan ? scheduleResidentKey(schedulePlan.scheduleId, schedulePlan.epoch) : null;
        scheduleResident = schedulePlan && scheduleKey ? { key: scheduleKey, ...schedulePlan } : null;
        const resident = scheduleKey !== null || ((job.provider === 'claude' || job.provider === 'agy') && !isolatedRun && sessionKey !== undefined
          && typeof this.bridge.runResident === 'function');
        let runRequest = request;
        // The 發問者 line of a LINE job : run request only.
        const requesterLine = job.sourceType === 'line' && plan.requester ? REQUESTER_LINES[plan.requester] : null;
        // The 「本輪發話者」 block of a group or room job: built for each run from the tool policy of this run, in the run request only.
        // File and command access come from the final provider configuration of this run (provider, sandbox, allowed tools), not from the policy alone.
        const speakerBlockOf = (identity: JobIdentityView | null, mcp: boolean): string | null => {
          if (job.sourceType !== 'line' || (job.chatType !== 'group' && job.chatType !== 'room' && job.chatType !== 'community' && job.chatType !== 'thread') || !plan.requester || !plan.speaker) return null;
          const access = effectiveRunAccess(job.provider, request, { mcp, codexPermissionHook: this.bridge.hasCodexPermissionHook?.() ?? false });
          // The extra MCP servers that the final provider configuration of this run contains (the same plan as --mcp-config or -c overrides).
          const extensionServers = extensionServerNames(job.provider, request.extensions);
          return formatSpeakerBlock({ name: identity?.current?.askerName ?? null, requester: plan.requester, abilities: { ...plan.speaker, ...access, send: plan.speaker.send && mcp,
            sendFiles: plan.speaker.sendFiles && mcp, saveAttachment: plan.speaker.saveAttachment && mcp }, extensionServers });
        };
        // A Codex one-shot job of a chat or the room (not a schedule): the resident turn timeout, the chat's model, and a retry without resume.
        const codexOneShot = job.provider === 'codex' && !isolatedRun;
        // An AGY job of a chat or the room that has no resident process has the same turn timeout as a Codex one-shot job.
        const agyOneShot = job.provider === 'agy' && !isolatedRun && !resident;
        const codexTimeoutMs = codexOneShot || agyOneShot ? this.residentOptions.residentTurnTimeoutMs ?? RESIDENT_TURN_TIMEOUT_MS : undefined;
        // The AGY system prompt (MCP skill, output channel, identity block, no-local-file-memory rule). Set in the MCP block below.
        let agySystemPrompt: string | undefined;
        let residentTurn: ResidentTurnOptions | undefined;
        const residentParts: { skill: string | null; mcp: boolean; historyEligible: boolean; identity: JobIdentityView | null; visiblePrompt: string } =
          { skill: null, mcp: false, historyEligible: false, identity: null, visiblePrompt: request.prompt };
        // True when the identity lookup says that the chat of this job is the direct chat of the Primary Admin with the Agent account.
        let adminDirectIdentity = false;
        // How a one-shot run wraps the text of the job (identity, skill, output channel). Without the MCP launch the text stays as it is.
        let wrapVisible: (text: string) => string = (text) => text;
        if (resident && (sessionKey || scheduleKey !== null)) {
          const mcpEndpoint = this.mcpLauncher?.endpoint?.() ?? null;
          const launcher = this.mcpLauncher;
          if (launcher && mcpEndpoint) {
            try {
              residentParts.skill = await launcher.skill();
              residentParts.mcp = true;
              // A schedule job has no Agent room history (the schedule principal has none).
              residentParts.historyEligible = job.sourceType === 'ui'
                || job.sourceType !== 'schedule' && await (async () => this.agents.sharesAgentRoomHistory({ sourceType: job.sourceType, accountId: job.accountId, chatType: job.chatType, chatId: job.chatId }))().catch(() => false);
              residentParts.identity = await (async () => await this.agents.describeJobIdentity({
                sourceType: job.sourceType, accountId: job.accountId, chatType: job.chatType, chatId: job.chatId, jobId: job.jobId }))().catch(() => null);
              adminDirectIdentity = residentParts.identity?.current?.isAdmin === true;
            } catch (error) { this.reportFailure('prepare', error, job.jobId); residentParts.skill = null; }
          }
          const scheduleContext = isScheduledRunRequestId(job.sourceRequestId)
            ? await (async () => await launcher?.scheduleContext?.(job.sourceRequestId!, job.jobId))().catch(() => null) ?? SCHEDULE_CONTEXT_UNAVAILABLE : null;
          residentParts.visiblePrompt = scheduleContext ? `${request.prompt}

${scheduleContext}` : request.prompt;
          // A resident schedule run uses the key of its schedule and epoch. Before the run, a process as old as the restart time is marked stale:
          // the ensure of the bridge then starts a new process (and so a new conversation). A running turn is never touched.
          if (scheduleResident) this.restartAgedScheduleResident(scheduleResident.key, scheduleResident.restartHours);
          const turnKey = scheduleResident ? scheduleResident.key
            : residentKey(residentIdentity(sessionKey!), sessionGeneration, account.id, job.provider as ResidentProvider);
          // Each job binds its own capability to the process token: the job id, the account scope of the job row (mcp_account_scope) and the approval
          // binding are read per job. The approval key of a schedule job is unique to the job (no allowlist is shared between runs).
          const bindMcp = (fresh: boolean): { token: string } | 'rebound' | null => {
            if (!launcher || !mcpEndpoint) return fresh ? null : 'rebound';
            try {
              const approvalMode = toolApprovalMode(plan.tools);
              const approval = approvalMode !== 'none'
                ? { sessionKey: approvalSessionKey(sessionKey ?? { schedule: job.jobId }, sessionGeneration), workspaceRoot: plan.workspacePath, mode: approvalMode } : null;
              const bound = launcher.bindResident?.({ residentKey: turnKey, fresh, jobId: job.jobId,
                accountId: job.accountId, generation: job.generation, approval }) ?? null;
              if (bound === null) return null;
              return 'rebound' in bound ? 'rebound' : { token: bound.token };
            } catch (error) { this.reportFailure('prepare', error, job.jobId); return null; }
          };
          residentTurn = { key: turnKey, mcpEndpoint, bindMcp,
            // A resident schedule run keeps the time rules of a one-shot schedule run: the job time limit (maxExecutionMs) and no stall reset.
            timeoutMs: scheduleResident ? this.maxExecutionMs : this.residentOptions.residentTurnTimeoutMs ?? RESIDENT_TURN_TIMEOUT_MS,
            stallMs: scheduleResident ? 0 : this.residentOptions.residentStallMs ?? RESIDENT_STALL_MS,
            ...(scheduleResident ? { pinned: true } : {}) };
          if (launcher) {
            const initial: AgentEvent = mcpEndpoint
              ? { type: 'mcp_status', status: 'configured', message: MCP_STATUS_MESSAGES.configured }
              : { type: 'mcp_status', status: 'not_loaded', message: MCP_STATUS_MESSAGES.not_loaded };
            if (mcpEndpoint) {
              execution.mcpPhase = 'configured';
              execution.mcpObserveAt = Date.now() + MCP_OBSERVATION_TIMEOUT_MS;
            }
            await this.agents.appendEvent(job.jobId, initial).catch((error: unknown) => this.reportFailure('persist', error, job.jobId));
            await this.onEvent?.(job.jobId, initial);
          }
        } else if (this.mcpLauncher && !distillRun && job.sourceType !== 'worker') {
          // A worker job gets no MCP launch: no LINE send tool, no worker tool and no other LINEJS tool. It does local work only.
          let launch: { endpoint: string; token: string } | null = null;
          try {
            const skill = await this.mcpLauncher.skill();
            // Session allowlists are keyed by the provider session plus its generation, so `/new` starts empty.
            const approvalMode = toolApprovalMode(plan.tools);
            const approval = approvalMode !== 'none'
              ? { sessionKey: approvalSessionKey(sessionKey ?? { schedule: job.jobId }, sessionGeneration), workspaceRoot: plan.workspacePath, mode: approvalMode } : null;
            launch = this.mcpLauncher.mint({ jobId: job.jobId, accountId: job.accountId, generation: job.generation, approval });
            if (launch) {
              // Add history guidance on every eligible run, including provider-resumed sessions. The hint sits after
              // the output-channel line, before the user's text, in the run request only (the stored job prompt is unchanged).
              // Eligible: an Agent room job, or an admin-direct LINE job while the room shares that chat (checked now).
              const historyEligible = job.sourceType === 'ui'
                || job.sourceType !== 'schedule' && await (async () => this.agents.sharesAgentRoomHistory({ sourceType: job.sourceType, accountId: job.accountId, chatType: job.chatType, chatId: job.chatId }))().catch(() => false);
              // 「身分」 block: who the Agent, the administrator and the current chat are. A failed lookup omits it; it never fails the job.
              const identityView = await (async () => await this.agents.describeJobIdentity({
                sourceType: job.sourceType, accountId: job.accountId, chatType: job.chatType, chatId: job.chatId, jobId: job.jobId }))().catch(() => null);
              const identityBlock = identityView ? formatIdentityBlock(identityView) : null;
              adminDirectIdentity = identityView?.current?.isAdmin === true;
              // Schedule-sourced jobs get their machine instructions here, in the run request only (the stored prompt stays the short card).
              const scheduleContext = job.sourceType === 'schedule' || isScheduledRunRequestId(job.sourceRequestId)
                ? await (async () => await this.mcpLauncher?.scheduleContext?.(job.sourceRequestId!, job.jobId))().catch(() => null) ?? SCHEDULE_CONTEXT_UNAVAILABLE : null;
              const visible = scheduleContext ? `${request.prompt}

${scheduleContext}` : request.prompt;
              const identityLines = [identityBlock, requesterLine, speakerBlockOf(identityView, true)].filter((line): line is string => !!line).join('\n') || null;
              // The wrapping of the job text (skill, output channel, identity). A REPLAN generation wraps its own text the same way.
              wrapVisible = (text) => withMcpSkill(skill, withOutputChannel(withIdentityBlock(historyEligible ? withAgentRoomHistoryHint(text) : text, identityLines), job.sourceType));
              if (job.provider === 'agy' && (job.sourceType === 'line' || job.sourceType === 'ui')) {
                // AGY gets the parts that a resident Claude job puts in its system prompt through the AGY system prompt; the prompt keeps the turn lines.
                const split = buildResidentPrompt({ sourceType: job.sourceType, skill, mcp: true, historyEligible, identity: identityView, visiblePrompt: '',
                  projectFolderSection: '', personaSection: '', replySection: '', attachmentSection: '' });
                agySystemPrompt = `${split.systemPrompt}\n\n${NO_LOCAL_FILE_MEMORY_RULE}`.trim();
                const askerLine = identityView ? formatAskerLine(identityView) : null;
                const turnLines = [requesterLine, askerLine, speakerBlockOf(identityView, true)].filter((line): line is string => !!line).join('\n') || null;
                wrapVisible = (text) => withIdentityBlock(text, turnLines);
              }
              runRequest = { ...request, prompt: wrapVisible(visible), mcp: launch };
            }
          } catch (error) { this.reportFailure('prepare', error, job.jobId); launch = null; }
          const initial: AgentEvent = launch
            ? { type: 'mcp_status', status: 'configured', message: MCP_STATUS_MESSAGES.configured }
            : { type: 'mcp_status', status: 'not_loaded', message: MCP_STATUS_MESSAGES.not_loaded };
          if (launch) {
            execution.mcpPhase = 'configured';
            execution.mcpObserveAt = Date.now() + MCP_OBSERVATION_TIMEOUT_MS;
          }
          await this.agents.appendEvent(job.jobId, initial).catch((error: unknown) => this.reportFailure('persist', error, job.jobId));
          await this.onEvent?.(job.jobId, initial);
        }
        // The project folders are named in the run request only, after the MCP skill block (a resumed session is told again).
        const projectFolderSection = projectFolderPromptSection(plan.tools.projectDirs, job.provider === 'codex' && plan.tools.ownFolderReadOnly === true);
        if (projectFolderSection && !residentTurn) runRequest = { ...runRequest, prompt: `${runRequest.prompt}${projectFolderSection}` };
        // The persona (語氣與風格設定) of a LINE reply: run request only. The Agent room and schedules never get it.
        let residentPersonaSection = '';
        let residentReplySection = '';
        let residentAttachmentSection = '';
        // The image files of a resident AGY turn go to the agent as image blocks (a resident Claude turn reads them with the Read tool: none).
        let residentImagePaths: string[] = [];
        if (job.sourceType === 'line' && job.accountId && job.chatType && job.chatId && this.resolvePersonaDescription) {
          const personaSection = await this.resolvePersonaDescription({ accountId: job.accountId, chatType: job.chatType, chatId: job.chatId })
            .then(personaPromptSection).catch(() => '');
          if (personaSection) { residentPersonaSection = personaSection; if (!residentTurn) runRequest = { ...runRequest, prompt: `${runRequest.prompt}${personaSection}` }; }
        }
        // The quoted message of a LINE reply: run request only, before the attachment section. A failure never fails the job.
        // For a Turn job: the prompt before the quote and Turn sections, and the sections after them (a one-shot run only). A self-heal
        // attempt on a fresh session builds the prompt again from these with a new Turn context.
        const ownAttachmentFiles = attachmentFiles;
        let promptBeforeReply = runRequest.prompt;
        // The same prompt part for another job text (a REPLAN generation): wrapping, project folders, persona. Only a one-shot run adds the last two here.
        const beforeReplyOf = (visible: string): string => `${wrapVisible(visible)}${residentTurn ? '' : `${projectFolderSection}${residentPersonaSection}`}`;
        let oneShotTail = '';
        // A continuation that resumes a session attaches only the Turn messages that no earlier job of the Turn supplied on this provider session
        // (job_supplied_messages: message_id and version; no time comparison).
        const turnContextFor = (sessionIsNew: boolean): { turnId: string; attachCurrent: boolean; earlier: boolean; includeText: boolean;
          onlyUnsupplied?: { provider: string; generation: number } } | undefined =>
          job.turnId ? { turnId: job.turnId, attachCurrent: !job.retryOfJobId || sessionIsNew, earlier: sessionIsNew, includeText: !!job.retryOfJobId && sessionIsNew,
            ...(job.retryOfJobId && !sessionIsNew ? { onlyUnsupplied: { provider: job.provider, generation: job.generation } } : {}) } : undefined;
        if (job.sourceType === 'line' && job.accountId && job.chatType && job.chatId && job.sourceMessageId && this.resolveReplyContext) {
          // A provider session that is new (no session to resume and no live process, or a switch of provider) gets the earlier Turns.
          // This is attempt 1; a self-heal attempt on a fresh session asks again below.
          const sessionIsNew = switchedFrom !== undefined
            || (!request.resumeSessionId && !(residentTurn && this.bridge.hasResident?.(residentTurn.key)));
          // The first run of a Turn job attaches the files of its Turn. A continuation that resumes a live session does not attach them again.
          const turnRun = turnContextFor(sessionIsNew);
          try {
            const reply = await this.resolveReplyContext({ jobId: job.jobId, accountId: job.accountId, chatType: job.chatType, chatId: job.chatId,
              messageId: job.sourceMessageId, workspacePath: plan.workspacePath, provider: job.provider,
              ...(turnRun ? { turn: turnRun } : {}),
              ...(!turnRun && this.turnMessagesByJob.has(job.jobId) ? { turnMessageIds: this.turnMessagesByJob.get(job.jobId)! } : {}) });
            if (reply) {
              // A file that is still downloading after the wait does not block the job. The continuation delivers it when it settles.
              if (reply.pendingAttachmentIds && reply.pendingAttachmentIds.length > 0) await this.registerAttachmentWaits(job.jobId, reply.pendingAttachmentIds);
              residentReplySection = reply.section;
              if (!residentTurn) runRequest = { ...runRequest, prompt: `${runRequest.prompt}${reply.section}` };
              if (reply.files.length > 0) { attachmentFiles = [...attachmentFiles, ...reply.files]; replyFilesWorkspace = plan.workspacePath; }
            }
          } catch (replyError) { this.reportFailure('prepare', replyError, job.jobId); }
        }
        if (attachmentFiles.length > 0) {
          // Added last and to the run request only: the stored job prompt never carries the section or any path.
          const imagePaths = job.provider === 'codex' || job.provider === 'agy' ? attachmentFiles.filter((item) => item.kind === 'image').map((item) => item.absolutePath) : [];
          if (residentTurn) { residentAttachmentSection = attachmentPromptSection(job.provider, attachmentFiles); residentImagePaths = imagePaths; }
          else runRequest = { ...runRequest, prompt: `${runRequest.prompt}${attachmentPromptSection(job.provider, attachmentFiles)}`,
            ...(imagePaths.length > 0 ? { imagePaths } : {}) };
        }
        // The waiting external sessions: a normal prompt job of the Primary Admin in the direct chat that has the MCP tools (the tool
        // forward_to_session is offered to exactly this job). Run request only, after every other section. A failure adds nothing.
        let residentWaitingSessionsSection = '';
        const waitingSessionsSection = this.residentOptions.waitingSessionsSection;
        if (waitingSessionsSection && job.sourceType === 'line' && job.accountId && adminDirectIdentity && !isScheduledRunRequestId(job.sourceRequestId)
          && (residentTurn ? residentParts.mcp : runRequest.mcp !== undefined)) {
          const section = await waitingSessionsSection(job.accountId).catch((error: unknown) => { this.reportFailure('prepare', error, job.jobId); return ''; });
          if (section) {
            if (residentTurn) residentWaitingSessionsSection = section;
            else { runRequest = { ...runRequest, prompt: `${runRequest.prompt}${section}` }; oneShotTail += section; }
          }
        }
        // The work note of the chat: a normal LINE job only (not a scheduled run). Run request only, after every other section.
        let residentChatNotesSection = '';
        const chatNotesSection = this.residentOptions.chatNotesSection;
        if (chatNotesSection && job.sourceType === 'line' && job.accountId && job.chatType && job.chatId && !isScheduledRunRequestId(job.sourceRequestId)) {
          const section = await chatNotesSection({ accountId: job.accountId, chatType: job.chatType, chatId: job.chatId })
            .catch((error: unknown) => { this.reportFailure('prepare', error, job.jobId); return ''; });
          if (section) {
            if (residentTurn) residentChatNotesSection = section;
            else { runRequest = { ...runRequest, prompt: `${runRequest.prompt}${section}` }; oneShotTail += section; }
          }
        }
        // The memory, skill index and Dialogue State blocks of a job with a principal (direct chat of a person, Agent room). Last section of
        // the run message, never in the system prompt. A rebuild of the prompt reads them again.
        const memorySection = await this.memorySectionOf(job.jobId);
        if (memorySection && !residentTurn) runRequest = { ...runRequest, prompt: `${runRequest.prompt}${memorySection}` };
        // The run prompt of a Turn job for a given Turn context (reply). A self-heal attempt on a fresh session uses it with a new context.
        const attachmentSectionOf = (reply: ReplyContext | null): string => {
          const files = [...ownAttachmentFiles, ...(reply?.files ?? [])];
          return files.length > 0 ? attachmentPromptSection(job.provider, files) : '';
        };
        let rebuildPrompt: ((reply: ReplyContext | null, freshMemorySection: string) => string) | undefined;
        // promptBeforeReply changes for a REPLAN generation (its own job text).
        if (!residentTurn) rebuildPrompt = (reply, freshMemorySection) => `${promptBeforeReply}${reply?.section ?? ''}${attachmentSectionOf(reply)}${oneShotTail}${freshMemorySection}`;
        if (residentTurn) {
          const residentSpeakerBlock = speakerBlockOf(residentParts.identity, residentParts.mcp);
          const promptSource = job.sourceType === 'ui' ? 'ui' : job.sourceType === 'schedule' ? 'schedule' : 'line';
          const built = buildResidentPrompt({ sourceType: promptSource, ...residentParts, requesterLine, speakerBlock: residentSpeakerBlock,
            projectFolderSection, personaSection: residentPersonaSection, replySection: residentReplySection, attachmentSection: residentAttachmentSection,
            waitingSessionsSection: residentWaitingSessionsSection, chatNotesSection: residentChatNotesSection, memorySection });
          rebuildPrompt = (reply, freshMemorySection) => buildResidentPrompt({ sourceType: promptSource, ...residentParts, requesterLine, speakerBlock: residentSpeakerBlock,
            projectFolderSection, personaSection: residentPersonaSection, replySection: reply?.section ?? '', attachmentSection: attachmentSectionOf(reply),
            waitingSessionsSection: residentWaitingSessionsSection, chatNotesSection: residentChatNotesSection, memorySection: freshMemorySection }).message;
          // CliTalkAgent prompt_user_with_session_context: a new process without a session to resume gets the recent turns in front of the message.
          // It is computed once here, so the second attempt of a self-heal sends the same message.
          let message = built.message;
          // A Turn job takes its earlier content from the earlier-Turns section of the Turn context, not from the transcript preamble.
          try {
            // A resident schedule run has no earlier session: a new process starts a new conversation, so it gets no transcript either.
            if (job.turnId || scheduleResident) { /* no preamble */ } else if (switchedFrom) {
              // A provider or source switch starts a new generation with nothing to resume: the turns of the previous generation come first.
              message = withTranscriptPreamble(message, buildTranscript(await this.agents.listTranscriptEvents({ jobId: job.jobId, generation: sessionGeneration, from: switchedFrom })));
            } else if (!request.resumeSessionId && !this.bridge.hasResident?.(residentTurn.key)) {
              message = withTranscriptPreamble(message, buildTranscript(await this.agents.listTranscriptEvents({ jobId: job.jobId, generation: sessionGeneration })));
            }
          } catch (error) { this.reportFailure('prepare', error, job.jobId); message = built.message; }
          // A resident process that is already running keeps its transcript; only a spawn with --resume loads the old session.
          if (request.resumeSessionId && !this.bridge.hasResident?.(residentTurn.key) && this.residentOptions.upgradeNotice?.take(request.resumeSessionId)) {
            message = `${agentUpgradeNoticeText(this.residentOptions.upgradeNotice.version)}\n\n${message}`;
          }
          let model: 'haiku' | 'sonnet' | 'opus' | undefined;
          // AGY has no model choice (`/model` answers AGY_MODEL_UNSUPPORTED).
          if (this.residentOptions.resolveClaudeModel && job.provider === 'claude') {
            try { model = await this.residentOptions.resolveClaudeModel(job) ?? undefined; }
            catch (error) { this.reportFailure('prepare', error, job.jobId); }
          }
          residentTurn = { ...residentTurn, ...(built.systemPrompt ? { systemPrompt: built.systemPrompt } : {}), ...(model ? { model } : {}) };
          runRequest = { ...request, prompt: message, ...(residentImagePaths.length > 0 ? { imagePaths: residentImagePaths } : {}) };
        }
        if ((codexOneShot || agyOneShot) && switchedFrom && !runRequest.resumeSessionId && !job.turnId) {
          try {
            runRequest = { ...runRequest, prompt: withTranscriptPreamble(runRequest.prompt,
              buildTranscript(await this.agents.listTranscriptEvents({ jobId: job.jobId, generation: sessionGeneration, from: switchedFrom }))) };
          } catch (error) { this.reportFailure('prepare', error, job.jobId); }
        }
        if (codexOneShot && runRequest.resumeSessionId && this.residentOptions.upgradeNotice?.take(runRequest.resumeSessionId)) {
          runRequest = { ...runRequest, prompt: `${agentUpgradeNoticeText(this.residentOptions.upgradeNotice.version)}\n\n${runRequest.prompt}` };
        }
        if (codexOneShot && this.residentOptions.resolveCodexModel) {
          try { const codexModel = await this.residentOptions.resolveCodexModel(job); if (codexModel) runRequest = { ...runRequest, model: codexModel }; }
          catch (error) { this.reportFailure('prepare', error, job.jobId); }
        }
        execution.fileAccess = { workspacePath: plan.workspacePath, fileRead: plan.tools.fileRead };
        // A resident job has its own turn timeout; this deadline is only a backstop above it.
        // A resident schedule run has the turn timeout maxExecutionMs, the same limit as a one-shot schedule run, so its backstop is 60 s above it.
        execution.deadlineAt = Date.now() + (scheduleResident && residentTurn ? residentTurn.timeoutMs + 60_000 : residentTurn ? 2 * residentTurn.timeoutMs + 60_000 : codexTimeoutMs !== undefined ? codexTimeoutMs + 60_000 : this.maxExecutionMs);
        // The start of the job for the time limit of a segment job (maxExecutionMs). A REPLAN does not reset it.
        const jobStartedAt = Date.now();
        execution.nextHeartbeatAt = Date.now() + this.statusRotationIntervalMs;
        this.executions.set(job.jobId, execution);
        this.startScheduler();
        // The external session id is stored only when the job completes with success (CliTalkAgent chat.rs). A failed job keeps the old session.
        let pendingSession: { externalSessionId: string; workspacePath: string } | undefined;
        // Self-heal (CliTalkAgent self_heal_once): a resident turn that fails gets ONE more attempt on a new process, unless a rule in
        // agent-self-heal.ts forbids it. The failure of attempt 1 is held back: nothing is stored, no reaction is sent for it.
        let attempt = 1;
        let healed = false;
        // Set once when a worker job found its row cancelled and asked for the physical stop.
        let strayStopSent = false;
        let attemptRequest = runRequest;
        // The memory section inside attemptRequest.prompt (always the last part). Every attempt reads the blocks again.
        let heldMemorySection = memorySection;
        let heldFailure: FailedAgentEvent | undefined;
        // Interim segments of this run (the text of a step that a tool call follows). Kept across the attempts of the run.
        const interim: InterimState = { tried: 0, counted: 0, sent: [], free: undefined };
        // Sections of the step text of a Claude run: a complete section is sent while the Agent writes the rest of the reply.
        const sectionStream = new ReplySectionStream();
        const sectionStep: SectionStep = { sent: [], blocked: false };
        // A Turn job: its live state (steer, interrupt) and its generation. One generation per execution of the job: the attempts of the
        // self-heal loop below share it. A continuation job or a failover job is another execution and starts its own.
        let live: LiveTurn | undefined;
        if (this.turnRef(job)) {
          live = { residentKey: residentTurn?.key ?? null, steers: new Map(), generation: null, running: false, resetForInterrupt: false, stopWaiters: [], failureCode: null, segment: null };
          this.liveTurns.set(job.jobId, live);
          live.generation = await this.startTurnGeneration(job);
          // Segment mode (spec 14): a Codex job of a direct LINE chat that has the reply tools runs as plan, item and closing segments.
          // The setting is read once here. A read that fails means 'codex'. 'all' does not enable Claude: only Codex runs in segments.
          const replyPort = this.residentOptions.replyPlan;
          if (live.generation && codexOneShot && job.sourceType === 'line' && job.chatType === 'direct' && runRequest.mcp !== undefined
            && this.residentOptions.segmentMode && this.residentOptions.segmentItems && this.residentOptions.conversationTurns
            && replyPort?.beginSegmentMode && replyPort.closePlanSegment && replyPort.setCurrentItem && replyPort.setClosingSegment && replyPort.endSegmentMode && replyPort.answerOf
            && replyPort.planCalled && replyPort.segmentInfo && replyPort.addItemsFromMessages
            && !(await (this.residentOptions.isFreeModeJob?.(job.jobId) ?? Promise.resolve(false)).catch(() => true))) {
            let mode: 'codex' | 'all' = 'codex';
            try { mode = await this.residentOptions.segmentMode(); } catch (error) { this.reportFailure('prepare', error, job.jobId); }
            if (mode === 'codex' || mode === 'all') { live.segment = new SegmentJobState(); live.interim = interim; }
          }
        }
        // The job ends as cancelled. The projection is the row that this call cancelled, or (the Interrupt Controller or a stop cancelled the row in
        // its own transaction before) the stored cancelled row. The `cancelled` event is written once (`append`: false when the caller wrote it),
        // then the lifecycle, the cancel reaction (FUN) and the failover step. `execution.terminal` keeps the end of the job from doing them again.
        const endAsCancelled = async (options: { append: boolean; event?: AgentEvent }): Promise<void> => {
          this.dropQueuedSends(job.jobId);
          let projection = await this.agents.cancelJob(job.jobId);
          if (!projection) {
            const stored = (await this.agents.listJobProjections([job.jobId]))[0];
            projection = stored?.status === 'cancelled' ? stored : null;
          }
          if (!projection || execution.terminal) return;
          const cancelledEvent: AgentEvent = options.event ?? { type: 'cancelled' };
          if (options.append) await this.agents.appendEvent(job.jobId, cancelledEvent);
          // A stop drops the open points of the whole scope (the job and the job it continues) of a segment job, on every cancelled end.
          if (live?.segment) await this.dropOpenPointsOnStop(job.jobId);
          execution.terminal = true;
          this.publishLifecycle(projection);
          this.sendReaction(execution, 'FUN', 'cancelled');
          await this.onEvent?.(job.jobId, cancelledEvent);
          if (this.failoverTurns && turnContext) await this.failoverTurns.afterCancelled(turnContext);
        };
        // The prompt of an attempt for the Turn of the job (a run on a fresh session after a self-heal, or a REPLAN generation): the Turn context is read
        // again and the prompt is built again from the parts of the job. `replan`: the text of the Turn is in the prompt already.
        const rebuildTurnAttempt = async (sessionIsNew: boolean, freshMemory: string, replan = false): Promise<void> => {
          const rebuild = rebuildPrompt;
          if (!job.turnId || !rebuild) return;
          let reply: ReplyContext | null = null;
          if (this.resolveReplyContext && job.accountId && job.chatType && job.chatId && job.sourceMessageId) {
            const turn = { ...turnContextFor(sessionIsNew)!, ...(replan ? { includeText: false } : {}) };
            reply = await this.resolveReplyContext({ jobId: job.jobId, accountId: job.accountId, chatType: job.chatType, chatId: job.chatId,
              messageId: job.sourceMessageId, workspacePath: plan.workspacePath, provider: job.provider, turn });
            if (reply && reply.files.length > 0) replyFilesWorkspace = plan.workspacePath;
            if (reply?.pendingAttachmentIds && reply.pendingAttachmentIds.length > 0) await this.registerAttachmentWaits(job.jobId, reply.pendingAttachmentIds);
          }
          const images = job.provider === 'codex' || job.provider === 'agy' ? [...ownAttachmentFiles, ...(reply?.files ?? [])].filter((item) => item.kind === 'image').map((item) => item.absolutePath) : [];
          attemptRequest = { ...attemptRequest, prompt: rebuild(reply, freshMemory), ...(images.length > 0 ? { imagePaths: images } : {}) };
        };
        // The REPLAN generation (same job, same execution). The Session port starts the next generation and gives the Turn text; the open points of the
        // replaced plan are dropped; the prompt is the REPLAN text in the normal wrapping (identity, skill, persona, Turn files). The interrupted turn
        // bound no session id. False when the job cannot run again (a stop or a close came first): the job then ends on the normal path.
        let replanNext = false;
        const startReplan = async (): Promise<boolean> => {
          const ref = this.turnRef(job);
          const port = this.residentOptions.conversationTurns;
          if (!live || !ref || !port?.replanGeneration || !rebuildPrompt || (await this.agents.getJob(job.jobId))?.status !== 'running') return false;
          let next: Awaited<ReturnType<NonNullable<ConversationTurnsPort['replanGeneration']>>>;
          try { next = await port.replanGeneration(ref); } catch (error) { this.reportFailure('persist', error, job.jobId); return false; }
          if (!next) return false;
          live.generation = next.generation;
          live.resetForInterrupt = false;
          // The steers of the old generation got no echo: their messages return to the queue (the new generation read the whole Turn already).
          await this.queueUnechoedSteers(job, live, [...live.steers.keys()]);
          // Each generation has its own cap of interim segments; `tried` stays (it blocks the self-heal replay).
          interim.counted = 0;
          const replyPlan = this.residentOptions.replyPlan;
          try { await replyPlan?.dropOpenPoints?.(job.jobId); } catch (error) { this.reportFailure('persist', error, job.jobId); }
          const answeredPoints = await (replyPlan?.answeredPoints?.(job.jobId) ?? Promise.resolve([] as string[])).catch(() => [] as string[]);
          const replanText = renderReplanPrompt({ turnText: next.turnText, sentParts: [...interim.sent, ...(replyPlan?.sentTexts(job.jobId) ?? [])],
            answeredPoints, toolActions: next.toolActions });
          if (residentTurn) residentParts.visiblePrompt = replanText; else promptBeforeReply = beforeReplyOf(replanText);
          const freshMemory = await this.memorySectionOf(job.jobId);
          heldMemorySection = freshMemory;
          const sessionIsNew = !attemptRequest.resumeSessionId && !(residentTurn && this.bridge.hasResident?.(residentTurn.key));
          await rebuildTurnAttempt(sessionIsNew, freshMemory, true);
          // The Turn messages of this generation are supplied now (the REPLAN messages have a new row).
          if (typeof this.agents.recordSuppliedTurnMessages === 'function') {
            await this.agents.recordSuppliedTurnMessages(job.jobId).catch((error: unknown) => this.reportFailure('persist', error, job.jobId));
          }
          // The Turn messages of the new generation become candidates for the status message.
          if (execution.statusChat && typeof this.agents.listJobMessageIds === 'function') {
            const turnIds = await this.agents.listJobMessageIds(job.jobId).catch(() => [] as string[]);
            this.statusMarker.takeIn(key as ReplyConversationKey, job.jobId, turnIds);
          }
          return true;
        };
        // The newest generation of the job is not active (14a): the job does not complete and the text of the result is not sent. True when the run
        // loop must stop. `replanned`: the next generation runs (replanNext). `cancelled`: the job ends as cancelled. The queued sends and the pending
        // delivery rows of the old generation are dropped. The check runs at `interrupted`, at `completed`, and again after the Output Gate wait.
        const stopForInactiveGeneration = async (): Promise<boolean> => {
          if (!live?.generation) return false;
          const status = (await this.turnLatestGeneration(job.jobId))?.status;
          if (status !== 'cancelled' && status !== 'replanned') return false;
          this.notifyStopped(live);
          this.dropQueuedSends(job.jobId);
          await this.cancelPendingDeliveries(job.jobId);
          if (status === 'replanned') { execution.terminalPending = false; replanNext = true; return true; }
          execution.terminalPending = true;
          this.releaseMcp(job.jobId);
          await endAsCancelled({ append: true });
          return true;
        };
        do {
        sectionStream.reset();
        sectionStep.sent = [];
        sectionStep.blocked = false;
        heldFailure = undefined;
        replanNext = false;
        pendingSession = undefined;
        // The last check before the provider launch. There is no await between this line and the start of the run below, so a job that a reset,
        // `/stop` or `stopJob` cancelled while it was in its preparation (the database row is cancelled, the mark is set) never launches. The
        // job then ends as cancelled (the end of the job reads the database status).
        if (this.isJobCancelled(job.jobId)) break;
        const segmentState = live?.segment ?? null;
        const events = segmentState ? runSegments(this.segmentDeps(job, execution, codexTimeoutMs ?? RESIDENT_TURN_TIMEOUT_MS, jobStartedAt, agySystemPrompt), segmentState, attemptRequest)
          : residentTurn && this.bridge.runResident ? this.bridge.runResident(attemptRequest, residentTurn)
          // A memory distill run of AGY has the judge semantics: no MCP, every permission request refused (also think), no partial text.
          : this.bridge.run(attemptRequest, ...(codexTimeoutMs !== undefined || agySystemPrompt !== undefined || (distillRun && job.provider === 'agy')
            ? [{ ...(codexTimeoutMs !== undefined ? { timeoutMs: codexTimeoutMs } : {}), ...(agySystemPrompt !== undefined ? { systemPrompt: agySystemPrompt } : {}),
              ...(distillRun && job.provider === 'agy' ? { judge: true } : {}) }] : []));
        if (live) live.running = true;
        try {
        for await (let event of events) {
          if (execution.deadlineExceeded) break;
          // An interrupted AGY turn gives back the steers that it held without an echo (the same rule as for a failure).
          if (live && event.type === 'interrupted' && event.unechoedSteers?.length) await this.queueUnechoedSteers(job, live, event.unechoedSteers);
          if (live && event.type === 'failed') {
            // Steers without an echo return to the queue (verdict `queue`, state pending): they become the next Turn, also when the run heals.
            if (event.unechoedSteers?.length) await this.queueUnechoedSteers(job, live, event.unechoedSteers);
            // The reset of interruptTurn ends the run with a failure: that is the interrupt, not a failure of the job.
            if (live.resetForInterrupt) event = { type: 'interrupted' };
          }
          // One rule for a generation that is not active (14a): at an `interrupted` event, at a `completed` event (the result came together with the
          // REPLAN or CANCEL), and at the failure that the reset of interruptTurn caused. The check runs BEFORE completeJob: the job never completes
          // then, and the text of the result is not sent. `cancelled`: the job ends as cancelled. `replanned`: the next generation runs.
          if (live?.generation && (event.type === 'interrupted' || event.type === 'completed') && await stopForInactiveGeneration()) break;
          // A blank final text is valid for a job that sent at least one answer with reply_item: the answers are the reply.
          // A resident schedule run keeps the rule of a one-shot schedule run: a blank final text is no failure (the work may be a tool call).
          if (residentTurn && !scheduleResident && isBlankCompletion(event) && !(this.residentOptions.replyPlan?.sentTexts(job.jobId).length)) event = emptyReplyFailure();
          // A segment that was sent (or tried) already is a LINE side effect: the run is never replayed, so no segment is sent twice.
          // A resident schedule run has one attempt, as a one-shot schedule run has: a replay on a new process could repeat a send of the run.
          if (event.type === 'failed' && residentTurn && !scheduleResident && attempt === 1 && interim.tried === 0
            && (await this.agents.getJob(job.jobId))?.status === 'running'
            && await this.shouldSelfHeal(job.jobId, event, execution.deadlineExceeded)) { heldFailure = event; break; }
          // CliTalkAgent should_retry_without_resume (decision D7): a Codex thread that is gone gets ONE more attempt without resume, under the D1 send rule.
          if (event.type === 'failed' && (codexOneShot || taskId !== null) && attempt === 1 && event.code === 'RESUME_NOT_FOUND' && attemptRequest.resumeSessionId !== undefined
            // A segment job heals only when the first segment lost the stored thread. A later segment that cannot resume ends the job with this code.
            && (live?.segment?.segmentsRun ?? 0) <= 1
            && (await this.agents.getJob(job.jobId))?.status === 'running'
            && await this.shouldSelfHeal(job.jobId, event, execution.deadlineExceeded)) { heldFailure = event; break; }
          if (event.type === 'failed' && healed) event = markAfterSelfHeal(event);
          // CliTalkAgent always clears the stored provider session for this failure; without it the next job resumes the dead thread again.
          // The retry path cleared it before attempt 2, and attempt 2 has no resume id, so this is the final failure of attempt 1 only.
          if (event.type === 'failed' && codexOneShot && event.code === 'RESUME_NOT_FOUND' && sessionKey && resume && resume.generation === sessionGeneration) {
            await this.agents.clearExternalSession(sessionKey, sessionGeneration, resume.externalSessionId)
              .catch((error: unknown) => this.reportFailure('persist', error, job.jobId));
          }
          // The same for a task run: the stored id of its task session is forgotten, so the next wake does not resume the dead session.
          if (event.type === 'failed' && event.code === 'RESUME_NOT_FOUND' && tasks && taskId !== null && attemptRequest.resumeSessionId !== undefined) {
            await tasks.clearSession(taskId, attemptRequest.resumeSessionId).catch((error: unknown) => this.reportFailure('persist', error, job.jobId));
          }
          if (live && (event.type === 'interrupted' || event.type === 'completed' || event.type === 'failed' || event.type === 'cancelled')) this.notifyStopped(live);
          if (event.type === 'interrupted') {
            this.dropQueuedSends(job.jobId);
            // An interrupt is no failure: it never goes to self-heal or failover. A cancelled or replanned generation was handled above.
            // An interrupt that no generation explains: the run is over without a result, so the job fails.
            if ((await this.agents.getJob(job.jobId))?.status === 'running') {
              const failEvent: AgentEvent = { type: 'failed', code: 'INTERRUPTED', message: 'The Agent run was interrupted.', retryable: false };
              if (live) live.failureCode = failEvent.code;
              await this.agents.appendEvent(job.jobId, failEvent);
              const projection = await this.agents.failJob(job.jobId);
              if (projection) { execution.terminal = true; this.publishLifecycle(projection); this.sendReaction(execution, 'SAD', 'failed'); await this.onEvent?.(job.jobId, failEvent); }
            }
            break;
          }
          // A `completed` event keeps the MCP grant until the Output Gate wait is over: a REPLAN that commits in the wait runs the job again.
          if (event.type === 'completed' || event.type === 'failed' || event.type === 'cancelled') {
            execution.terminalPending = true;
            if (event.type !== 'completed') this.releaseMcp(job.jobId);
          }
          if ((await this.agents.getJob(job.jobId))?.status !== 'running') {
            // A worker job whose row was cancelled without a physical stop (a cancel path that only knows job ids) must not run on.
            if (job.sourceType === 'worker' && !strayStopSent && event.type !== 'completed' && event.type !== 'failed' && event.type !== 'cancelled') {
              strayStopSent = true;
              void this.cancelSafely(job.jobId).catch(() => undefined);
            }
            continue;
          }
          if (event.type === 'text_delta' && job.provider === 'claude' && job.sourceType === 'line') {
            await this.sendSections(job, sectionStream.push(event.text), sectionStep, interim);
          }
          if (event.type === 'interim_text') {
            // The step ends: the last section goes out, then only the part of the step text that no section carried.
            if (job.provider === 'claude' && job.sourceType === 'line') await this.sendSections(job, sectionStream.end(), sectionStep, interim);
            const rest = withoutInterimSegments(event.text, sectionStep.sent);
            sectionStep.sent = [];
            sectionStep.blocked = false;
            if (rest) await this.sendInterimSegment(job, rest, interim);
            continue;
          }
          if (event.type === 'steer_echo') { await this.handleSteerEcho(job, live, event.uuid, interim); continue; }
          // The result of a turn that ended no job: sent once, outside the cap and the reply plan check. The run goes on (the turn lock stays).
          if (event.type === 'segment_completed') { await this.sendCompletedSegment(job, event.finalText, interim, sectionStream, sectionStep); continue; }
          // The final text and the Output Gate (design 14): the final text of a replaced or stopped generation makes no delivery row. A gate failure sends
          // (the old path). The gate can wait for a judgment that commits REPLAN or CANCEL, so the generation is read AGAIN after it (14a): a job whose
          // newest generation is not active at `completed` is not completed. This runs before the event is stored, the session is bound and the MCP grant ends.
          let completedOutput: { output: string; finalParts: string[] } | undefined;
          if (event.type === 'completed') {
            // The segments sent during the run are not sent again. The stored output holds the whole reply, so the transcript shows all of it.
            // The answers of reply_item are segments too: they come after the text sent before the plan, in send order.
            const sentSegments = [...interim.sent, ...(this.residentOptions.replyPlan?.sentTexts(job.jobId) ?? [])];
            const remainder = sentSegments.length > 0 ? withoutInterimSegments(event.finalText, sentSegments) : event.finalText;
            const output = sentSegments.length > 0 ? [...sentSegments, remainder].filter(Boolean).join('\n\n') : event.finalText;
            let finalParts = splitDeliveryText(remainder);
            if (job.turnId && finalParts.length > 0 && this.residentOptions.outputGate
              && await this.residentOptions.outputGate.check(job.jobId).catch((error: unknown) => { this.reportFailure('execute', error, job.jobId); return 'send' as const; }) === 'drop') finalParts = [];
            if (live?.generation && await stopForInactiveGeneration()) break;
            this.releaseMcp(job.jobId);
            completedOutput = { output, finalParts };
          }
          await this.agents.appendEvent(job.jobId, event);
          if (event.type === 'started') {
            // The provider run started: the Turn messages of this job are supplied now (a later job on this provider session skips them).
            if (job.turnId && typeof this.agents.recordSuppliedTurnMessages === 'function') {
              await this.agents.recordSuppliedTurnMessages(job.jobId).catch((error: unknown) => this.reportFailure('persist', error, job.jobId));
            }
            if (event.workspacePath) pendingSession = { externalSessionId: event.externalSessionId, workspacePath: event.workspacePath };
            await this.onEvent?.(job.jobId, event);
          } else if (event.type === 'completed') {
            if (event.partial) this.reportRecovered('timeout_partial', job.jobId);
            if (pendingSession && sessionKey) await this.agents.bindSession({ ...sessionKey,
              externalSessionId: pendingSession.externalSessionId, generation: sessionGeneration, workspacePath: pendingSession.workspacePath });
            // A task run stores the provider session id of the turn in its task session, with the generation read before the turn.
            else if (pendingSession && tasks && taskId !== null && taskSession) {
              await tasks.bindSession(taskId, job.provider, pendingSession.externalSessionId, taskSession.generation);
            }
            const { output, finalParts } = completedOutput!;
            const projection = await this.agents.completeJob(job.jobId, output, finalParts, job.creationEpoch ?? 0);
            if (projection) {
              execution.terminal = true;
              if (residentTurn && job.sourceType === 'line') this.relayAnchors.set(residentTurn.key, job.jobId);
              this.publishLifecycle(projection);
              this.sendReaction(execution, 'UNDO', 'completed');
              await this.onEvent?.(job.jobId, event);
              await this.onCompleted?.(job.jobId);
              await this.checkReplyPlan(job, key);
              this.startTurnReview(job, key, output);
              if (this.failoverTurns && turnContext) await this.failoverTurns.afterCompleted(turnContext);
            }
          } else if (event.type === 'failed') {
            if (live) live.failureCode = event.code;
            const projection = await this.agents.failJob(job.jobId);
            if (projection) {
              execution.terminal = true;
              this.publishLifecycle(projection);
              this.sendReaction(execution, 'SAD', 'failed');
              // The failed-event handler (quota block) has finished before the turn lifecycle routes again.
              await this.onEvent?.(job.jobId, event);
              if (this.failoverTurns && turnContext) await this.failoverTurns.afterFailure(turnContext, event);
            }
          } else if (event.type === 'cancelled') {
            await endAsCancelled({ append: false, event });
          } else await this.onEvent?.(job.jobId, event);
        }
        } finally {
          if (live) { live.running = false; this.notifyStopped(live); }
        }
        if (replanNext) {
          // The run of the replanned generation is over. A replanned generation does not complete the job, sends no final text, writes no reaction and
          // does not end the Turn: the same job runs again with the REPLAN prompt (the loop condition). Only the last generation completes the job.
          if (!execution.deadlineExceeded && await startReplan()) continue;
          // The job cannot run again. A cancelled row ends as cancelled; a running row fails: the Session is not interrupting for it any more.
          // After the deadline the code below the loop ends the job.
          replanNext = false;
          if (!execution.deadlineExceeded && (await this.agents.getJob(job.jobId))?.status === 'running') {
            const failEvent: AgentEvent = { type: 'failed', code: 'REPLAN_UNAVAILABLE', message: 'The Agent run could not start again after the change.', retryable: false };
            if (live) live.failureCode = failEvent.code;
            await this.agents.appendEvent(job.jobId, failEvent);
            const projection = await this.agents.failJob(job.jobId);
            if (projection) { execution.terminal = true; this.publishLifecycle(projection); this.sendReaction(execution, 'SAD', 'failed'); await this.onEvent?.(job.jobId, failEvent); }
          }
          break;
        }
        if (heldFailure && (residentTurn || codexOneShot || taskId !== null) && !execution.deadlineExceeded && (await this.agents.getJob(job.jobId))?.status === 'running') {
          // Attempt 2: reset this key only, forget the stored provider session id, and run without a resume id.
          if (residentTurn) {
            this.reportSelfHeal(heldFailure.code, job.jobId);
            try { this.bridge.resetResidents?.((candidate) => candidate === residentTurn!.key); } catch (error) { this.reportFailure('execute', error, job.jobId); }
          } else this.reportRecovered('resume_not_found_retry', job.jobId);
          if (sessionKey && resume && resume.generation === sessionGeneration) {
            await this.agents.clearExternalSession(sessionKey, sessionGeneration, resume.externalSessionId)
              .catch((error: unknown) => this.reportFailure('persist', error, job.jobId));
          }
          if (tasks && taskId !== null && attemptRequest.resumeSessionId !== undefined) {
            await tasks.clearSession(taskId, attemptRequest.resumeSessionId).catch((error: unknown) => this.reportFailure('persist', error, job.jobId));
          }
          // A segment job starts again on a new thread at the plan segment. The points of the failed try (none was sent) are dropped.
          if (live?.segment) {
            live.segment.reset();
            try { await this.residentOptions.replyPlan?.dropOpenPoints?.(job.jobId); } catch (error) { this.reportFailure('persist', error, job.jobId); }
          }
          const { resumeSessionId: _dropped, ...withoutResume } = attemptRequest;
          void _dropped;
          // A task run that lost its session: the prompt was built for a resumed session (no full requirement), so the retry says so first.
          attemptRequest = taskId !== null ? { ...withoutResume, prompt: `${AGENT_TASK_SESSION_LOST_LINE}\n\n${withoutResume.prompt}` } : withoutResume;
          // The memory, skill index and Dialogue State blocks of this attempt: read again for every job, with or without a Turn.
          const freshMemory = await this.memorySectionOf(job.jobId);
          const withoutMemory = heldMemorySection !== '' && attemptRequest.prompt.endsWith(heldMemorySection)
            ? attemptRequest.prompt.slice(0, -heldMemorySection.length) : attemptRequest.prompt;
          attemptRequest = { ...attemptRequest, prompt: `${withoutMemory}${freshMemory}` };
          heldMemorySection = freshMemory;
          // A Turn job on a fresh session: the Turn context is built again for this attempt (current Turn text and files, earlier Turns).
          if (job.turnId && rebuildPrompt && this.resolveReplyContext && job.accountId && job.chatType && job.chatId && job.sourceMessageId) {
            try { await rebuildTurnAttempt(true, freshMemory); } catch (turnError) { this.reportFailure('prepare', turnError, job.jobId); }
          }
          attempt = 2;
          healed = true;
        } else heldFailure = undefined;
        } while (heldFailure || replanNext);
        if (execution.deadlineExceeded) {
          await execution.deadlineCancellation;
          const timeoutEvent: AgentEvent = { type: 'failed', code: 'TIMEOUT', message: 'Agent execution timed out.', retryable: false };
          timeoutPersisted = await this.appendTimeoutWithRetry(job.jobId, timeoutEvent, this.shutdownAbortController.signal);
          if (await this.failTimedOutJob(job.jobId, this.shutdownAbortController.signal)) {
            execution.terminal = true;
            if (timeoutPersisted) {
              this.sendReaction(execution, 'SAD', 'failed');
              await this.onEvent?.(job.jobId, timeoutEvent);
              if (this.failoverTurns && turnContext) await this.failoverTurns.afterFailure(turnContext, timeoutEvent);
            }
          }
        } else if (!execution.terminal && !(this.shuttingDown && this.isJobCancelled(job.jobId))) {
          // A shutdown stop is marked here and written as `interrupted` by shutdown(); it is never a failure.
          const projection = await this.agents.failJob(job.jobId);
          if (projection) {
            execution.terminal = true;
            this.publishLifecycle(projection);
            this.sendReaction(execution, 'SAD', 'failed');
          }
        }
      } catch (error) {
        this.reportFailure('execute', error, job.jobId);
        if (execution.deadlineExceeded && !timeoutPersisted) {
          const timeoutEvent: AgentEvent = { type: 'failed', code: 'TIMEOUT', message: 'Agent execution timed out.', retryable: false };
          timeoutPersisted = await this.appendTimeoutWithRetry(job.jobId, timeoutEvent, this.shutdownAbortController.signal);
          if (await this.failTimedOutJob(job.jobId, this.shutdownAbortController.signal)) {
            execution.terminal = true;
            if (timeoutPersisted) {
              this.sendReaction(execution, 'SAD', 'failed');
              await this.onEvent?.(job.jobId, timeoutEvent);
              if (this.failoverTurns && turnContext) await this.failoverTurns.afterFailure(turnContext, timeoutEvent);
            }
          }
        } else if (!execution.deadlineExceeded) {
          const projection = await this.agents.failJob(job.jobId);
          if (projection) {
            execution.terminal = true;
            this.publishLifecycle(projection);
            this.sendReaction(execution, 'SAD', 'failed');
          }
        }
      } finally {
        // Best effort: quoted files of a LINE job are deleted at the end of the job and never change its result.
        if (replyFilesWorkspace) await removeJobAttachments(replyFilesWorkspace, job.jobId).catch(() => undefined);
        this.turnMessagesByJob.delete(job.jobId);
        // A protected job must leave the chat's rule files as it found them (restores and audits otherwise).
        await this.environment.finish?.(job.jobId).catch(() => undefined);
        // A resident schedule run: when the schedule was edited, disabled or deleted during the run, its process closes now.
        if (scheduleResident && job.sourceRequestId) await this.retireOutdatedScheduleResident(job.sourceRequestId, scheduleResident);
        const current = await this.agents.getJob(job.jobId).catch(() => null);
        // The one place where a task job ends its wake: completed is done, any other end is failed with the job status as the error.
        // A task job never queues a failover continuation (it has no session key), so no other job ends this wake for it.
        if (job.sourceType === 'task' && tasks && current && current.status !== 'queued' && current.status !== 'running') {
          await tasks.finishWakeForJob(job.jobId, current.status === 'completed' ? 'done' : 'failed', current.status === 'completed' ? undefined : current.status)
            .catch((error: unknown) => this.reportFailure('persist', error, job.jobId));
        }
        if (current && !execution.terminal) {
          if (current.status === 'cancelled') {
            // The row was cancelled outside the run loop (the Interrupt Controller or a stop): the open points of a segment job go here too.
            if (this.liveTurns.get(job.jobId)?.segment) await this.dropOpenPointsOnStop(job.jobId);
            execution.terminal = true;
            this.sendReaction(execution, 'FUN', 'cancelled');
            if (this.failoverTurns && turnContext) await this.failoverTurns.afterCancelled(turnContext);
          } else if (current.status === 'interrupted') {
            // Runtime interrupt of an active execution only. Jobs marked interrupted by startup recovery have no
            // execution and intentionally send nothing, so startup never bursts reactions to LINE.
            execution.terminal = true;
            this.sendReaction(execution, 'OMG', 'interrupted');
          } else if (current.status === 'failed') {
            execution.terminal = true;
            this.sendReaction(execution, 'SAD', 'failed');
          } else if (current.status === 'completed') {
            execution.terminal = true;
            this.sendReaction(execution, 'UNDO', 'completed');
          }
        }
        // The generation of a Turn job ends with the job: after the final text went out (onCompleted ran in the loop), before the Turn ends.
        // A generation that the Interrupt Controller ended (replanned, cancelled) stays as it is.
        const liveTurn = this.liveTurns.get(job.jobId);
        this.liveTurns.delete(job.jobId);
        if (liveTurn) {
          this.notifyStopped(liveTurn);
          if (liveTurn.generation) await this.endTurnGeneration(job, liveTurn.generation, current?.status, liveTurn.failureCode ?? (execution.deadlineExceeded ? 'TIMEOUT' : null));
        }
        // A continuation job that ended on a path without the turn lifecycle (early failure, fallback failJob, interrupt) settles its row here.
        if (this.failoverTurns && current && (current.status === 'completed' || current.status === 'failed' || current.status === 'cancelled' || current.status === 'interrupted')) {
          await this.failoverTurns.settleLeftover(job.jobId, current.status);
        }
        // The attachments that this job waited for: the ones that are settled now go to ONE download-complete continuation. It runs after
        // checkReplyPlan and the failover steps (they queue their continuation first) and before the Turn ends (so the Turn sees the continuation).
        if (current && (current.status === 'completed' || current.status === 'failed' || current.status === 'cancelled')) {
          // No jobId filter: the waits of an earlier job of the chain settle too (a failed origin whose failover job ended, an interrupted job whose restart continuation ended).
          await this.settleAttachmentWaits();
        }
        // Any job end: a worker job closes its worker row, then every waiting worker report is settled (no job filter, like the attachment waits).
        if (current && current.status !== 'queued' && current.status !== 'running') await this.endWorkerJob(job.jobId, current.status);
        // Order of the end of a job: (1) completeJob / failJob, (2) checkReplyPlan queues the follow-up job, (3) the failover steps queue a
        // continuation (afterFailure, settleLeftover), (4) only now the Turn ends. activeJobs keeps the job until after this block, so the
        // periodic settle (isJobActive) cannot end the Turn between (1) and (2).
        // The Turn is over when its last job is final (the port checks for a continuation and for failover work that waits).
        // An interrupted job does not end it: the app is stopping and the restart decides.
        if (current && (current.status === 'completed' || current.status === 'failed' || current.status === 'cancelled')) {
          await this.notifyTurnEnded(job, current.status);
        }
        if (foldedJobs.length > 0) await this.settleFoldedJobs(job.jobId, foldedJobs, foldWorkspace);
        this.releaseMcp(job.jobId);
        this.residentOptions.replyPlan?.discard(job.jobId);
        if (execution.deadlineCancellation) await execution.deadlineCancellation.catch(() => undefined);
        this.executions.delete(job.jobId);
        if (this.executions.size === 0) this.stopScheduler();
        else this.scheduleScheduler();
        // The end of the status of the chat is decided here, at the end of the pump: the reply was sent and a follow-up or failover job is queued.
        if (execution.statusChat) await this.finishStatus(key as ReplyConversationKey, job.jobId, execution.outcome ?? 'completed').catch(() => undefined);
        // The owned provider process has exited before run() finishes; keep the
        // global slot until any deadline-triggered cancellation confirms exit.
        this.activeJobs.delete(id);
        this.cancelledJobs.delete(job.jobId);
        // The execution of this job ended (launched and finished, or skipped as cancelled): whoever stopped it can go on.
        this.completeJob(job.jobId);
        const accountCount = (this.activeAccountSlots.get(slotOf(key)) ?? 1) - 1;
        if (accountCount > 0) this.activeAccountSlots.set(slotOf(key), accountCount);
        else this.activeAccountSlots.delete(slotOf(key));
      }
      // Return after one job so all ready conversations re-enter global FIFO
      // arbitration rather than letting this hot conversation take the slot.
      return madeProgress;
    }
  }

  private startScheduler(): void {
    if (this.shuttingDown) return;
    this.scheduleScheduler();
  }

  private scheduleScheduler(): void {
    if (this.shuttingDown || this.executions.size === 0) { this.stopScheduler(); return; }
    let nextAt = Number.POSITIVE_INFINITY;
    for (const execution of this.executions.values()) {
      if (execution.terminal || execution.terminalPending || execution.deadlineExceeded) continue;
      nextAt = Math.min(nextAt, execution.deadlineAt,
        execution.statusChat && this.onReaction ? execution.nextHeartbeatAt : Number.POSITIVE_INFINITY,
        execution.mcpPhase === 'configured' && execution.mcpObserveAt !== undefined ? execution.mcpObserveAt : Number.POSITIVE_INFINITY);
    }
    if (!Number.isFinite(nextAt)) { this.stopScheduler(); return; }
    if (this.schedulerTimer !== undefined) clearTimeout(this.schedulerTimer);
    this.schedulerTimer = setTimeout(() => {
      this.schedulerTimer = undefined;
      // A synchronous throw of one tick must not end the timer: the rotation and the deadline checks of all jobs go on.
      try { this.tickScheduler(); } catch (error) { this.reportFailure('execute', error); }
      this.scheduleScheduler();
    }, Math.max(1, nextAt - Date.now()));
  }

  /** A synchronous throw of the bridge gives the same result as a rejection: the caller gets a promise in each case. */
  private cancelSafely(jobId: string): Promise<void> {
    try { return this.bridge.cancel(jobId); } catch (error) { return Promise.reject(error); }
  }

  private stopScheduler(): void {
    if (this.schedulerTimer === undefined) return;
    clearTimeout(this.schedulerTimer);
    this.schedulerTimer = undefined;
  }

  private tickScheduler(): void {
    const now = Date.now();
    for (const execution of this.executions.values()) {
      if (execution.terminal || execution.terminalPending) continue;
      if (!execution.deadlineExceeded && now >= execution.deadlineAt) {
        execution.deadlineExceeded = true;
        this.releaseMcp(execution.jobId);
        execution.deadlineCancellation = this.cancelSafely(execution.jobId);
        void execution.deadlineCancellation.catch(() => undefined);
      }
      if (execution.deadlineExceeded) continue;
      if (execution.mcpPhase === 'configured' && execution.mcpObserveAt !== undefined && now >= execution.mcpObserveAt) {
        this.emitMcpStatus(execution, 'not_loaded');
      }
      if (execution.statusChat && this.onReaction && now >= execution.nextHeartbeatAt) {
        execution.nextHeartbeatAt = now + this.statusRotationIntervalMs;
        const chatKey = execution.key as ReplyConversationKey;
        // One reaction of the chat at a time: a rotation step is skipped while an earlier reaction of the chat is not sent yet.
        if (!this.statusMarker.isBusy(chatKey)) {
          execution.heartbeatPhase = (execution.heartbeatPhase + 1) % HEARTBEAT_REACTIONS.length;
          this.statusMarker.rotate(chatKey, execution.jobId, HEARTBEAT_REACTIONS[execution.heartbeatPhase]!);
        }
      }
    }
  }

  /**
   * The lead of folded jobs ended: each still-queued follower takes the lead's status (one reply, delivered by the lead only)
   * and its stored files are deleted. A lead that is not terminal
   * settles nothing; startup recovery frees its followers. Best effort: a failure never changes the lead.
   */
  private async settleFoldedJobs(leadJobId: string, folded: readonly { jobId: string }[], workspacePath: string | null): Promise<void> {
    let settled: AgentJobStatusProjection[] = [];
    try { settled = await this.agents.settleFolded(leadJobId); }
    catch (error) { this.reportFailure('persist', error, leadJobId); }
    for (const projection of settled) {
      this.publishLifecycle(projection);
      // A folded follower has no reaction of its own: the status of the lead covers its message.
    }
    if (workspacePath) for (const item of folded) await removeJobAttachments(workspacePath, item.jobId).catch(() => undefined);
  }

  /** Records how the job ended. The status of the chat is decided once, in the finally block of the pump (finishStatus). */
  private sendReaction(execution: ActiveExecution, _reaction: AgentReaction,
    phase: Exclude<AgentReactionPhase, 'queued'>): void {
    if (phase === 'running') return;
    execution.outcome = phase;
  }

  private releaseAccountReservation(accountId: string): void {
    const count = (this.reservedAccountSlots.get(accountId) ?? 1) - 1;
    if (count > 0) this.reservedAccountSlots.set(accountId, count);
    else this.reservedAccountSlots.delete(accountId);
  }

  private async appendTimeoutWithRetry(jobId: string, event: AgentEvent, signal: AbortSignal): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (signal.aborted) return false;
      try { await this.agents.appendEvent(jobId, event); return true; }
      catch (error) { this.reportFailure('persist', error, jobId); if (attempt < 2 && !await this.waitForRetry(10 * (attempt + 1), signal)) return false; }
    }
    return false;
  }

  private async failTimedOutJob(jobId: string, signal: AbortSignal): Promise<boolean> {
    let attempt = 0;
    while (!signal.aborted) {
      try {
        const projection = await this.agents.failJob(jobId); if (projection) { this.publishLifecycle(projection); return true; }
        if ((await this.agents.getJob(jobId))?.status !== 'running') return true;
      } catch (error) { this.reportFailure('persist', error, jobId); /* Retry until the durable job is terminal. */ }
      if (!await this.waitForRetry(Math.min(1000, 25 * 2 ** Math.min(attempt++, 5)), signal)) return false;
    }
    return false;
  }

  private waitForRetry(milliseconds: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const finish = (keepGoing: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(keepGoing);
      };
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(true), milliseconds);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }

  private refillQueued(): void {
    if (this.shuttingDown || !this.agents.listQueuedConversations) return;
    if (this.refillPromise) { this.refillPending = true; return; }
    this.refillPromise = this.recoverQueued().catch((error: unknown) => this.reportFailure('recover', error)).finally(() => {
      this.refillPromise = undefined;
      if (this.refillPending && !this.shuttingDown) {
        this.refillPending = false;
        this.refillQueued();
      }
    });
  }
}
