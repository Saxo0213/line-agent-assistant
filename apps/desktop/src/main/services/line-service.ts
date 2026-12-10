import { randomUUID } from 'node:crypto';
import type { AccountMode, AgentProvider, ConversationKey, InboundEnvelope, ReplyConversationKey, LineWorkerCommand, LineWorkerEvent, WorkerBinding } from '@line-agent/contracts';
import { isReplyChatType, diagnosticFailure, TalkInboundEnvelopeSchema, normalizeMentionRanges, type SafeDiagnostic } from '@line-agent/contracts';
import type { AccountRepository, AdminRepository, AdmissionBatch, AgentJobStatusProjection, CommunityMemberGrantRepository, FriendWhitelistRepository, MessageRepository, RoutingDecision, SettingsRepository } from '@line-agent/database';
import type { ExternalMonitorAgentReceipt, TaskTriggerProbe } from '@line-agent/database';
import { bridgeNativeEnvelope, normalizedFallbackOrder, routeKeyFor, type AccountSource } from '@line-agent/database';
import { hasOwnMention, isAgentSwitchText, isExtensionCommandText, isFolderCommandText, isFreeCommandText, isPermissionCommandText, isPersonaCommandText, isRulesCommandText, parseAgentPromptPrefix, routeTrigger, composeMentionOnlyPrompt, MENTION_CONTEXT_MAX_MESSAGES, type MentionContextMessage, type FolderCommand, type FreeCommand, type PersonaCommand, type RulesCommand, type TriggerDecision } from './trigger-router.js';
import { extensionTicketClaimed, type ExtensionCommand, type ExtensionCommandService, type ExtensionRoutingPass, type ExtensionTicket } from './extension-command.js';
import { TODO_COMMAND_FAILED, type TodoCommand } from './todo-command.js';
import { MEMORY_COMMAND_FAILED, type MemoryCommand } from './memory-command.js';
import { executePersonaCommand } from './agent-persona.js';
import { modelReply, normalizeModelForProvider, type ModelCommand } from './model-command.js';
import { classifyRoomControl, ownMentionBody, sanitizeRoomControlEnvelope } from './room-control.js';
import { sanitizeInbound } from './sensitive-message-sanitizer.js';
import type { SecretStore } from './secret-store.js';
import type { WorkspaceInspection } from './workspace-authority.js';
import type { AgentReaction } from './agent-service.js';
import { claimed as permissionTicketClaimed, type PermissionCommandService, type PermissionTicket } from './permission-command.js';
import type { Locale } from '../../locale.js';
import { linePrompt, lineHelpText, systemPrefixed } from './line-prompts.js';
import { resolveChatProvider, resolveDefaultProvider } from './default-provider.js';
import { formatProviderQuota, ProviderQuotaService, type ProviderQuotaSnapshot } from './provider-quota-service.js';
import type { SystemTextResult } from './agent-line-send-service.js';
import { sessionTag, type ExternalSessionRouting } from './external-session-service.js';
import type { AcpBotRoute, AcpBotRouting } from './acp-bot-service.js';
import type { DirectTurnGateControl } from './direct-turn-gate.js';
import type { TaskChatControl, TaskChatMatch } from './task-chat-link.js';
import type { ConversationService } from './conversation/conversation-service.js';
import { grantAuthorization, promptDecision } from './conversation/admission.js';

import { pickWorkerBinding } from '../worker-binding-fields.js';
export type BoundWorker = WorkerBinding & { mode: AccountMode };

/** A stored live message that an Agent task may watch, as the post-commit callback reads it. */
export interface TaskStoredMessage {
  accountId: string; chatType: string; chatId: string; messageId: string; senderId: string;
  text: string; kind: string; replyToMessageId: string | null; occurredAt: Date;
  /** True for a message that the startup sync stored (it came while the app was closed). */
  startup?: true;
}

/** True when a failed login carries a permanent HTTP 4xx status from LINE (not 408 or 429, which are temporary). The caller checks that the attempt used a stored token. */
export function isTokenLoginRejection(event: { upstreamStatus?: number | undefined }): boolean {
  return event.upstreamStatus !== undefined && event.upstreamStatus >= 400 && event.upstreamStatus <= 499
    && event.upstreamStatus !== 408 && event.upstreamStatus !== 429;
}

type ConnectionHealthLane = { binding: BoundWorker; generation: number; pending: boolean; running: boolean };

export interface WorkerCommandSink {
  send(command: LineWorkerCommand): Promise<void>;
}

export interface AgentControl {
  kick(key: ReplyConversationKey): void;
  /** Resolves true when it cancelled a running or queued job. */
  stopChat(key: ReplyConversationKey, options?: { jobIds: readonly string[]; replay: boolean } | { commandMessageId: string }): Promise<boolean | void>;
  resetChat(key: ReplyConversationKey, commandMessageId?: string, options?: { jobIds?: readonly string[] }): Promise<void>;
  getChatStatus?(key: ReplyConversationKey): Promise<{ runningJobId: string | null }>;
  queryQuota?(provider: import('@line-agent/contracts').AgentProvider, account?: import('./provider-quota-service.js').QuotaAccount): Promise<unknown>;
  /** `/記憶` of a person (account and sender MID) in the one-to-one chat: the reply text. Without it the command is an ordinary message. */
  memoryCommand?(person: { accountId: string; mid: string }, command: MemoryCommand): Promise<string>;
}

interface AttachmentControl { downloadById(attachmentId: string, signal?: AbortSignal, live?: boolean): Promise<boolean>; }
export interface RoomControlHandler {
  respond?(envelope: Extract<LineWorkerEvent, { type: 'batch' }>['envelopes'][number], body: string): Promise<void>;
}

/** Group free mode (docs/architecture/group-free-mode.md); implemented by FreeModeService. */
export interface FreeModeControl {
  isActive(key: ReplyConversationKey): boolean;
  /** The audience of the open window of the chat (`whitelist` or `all`), or null when free mode is not on. */
  audience(key: ReplyConversationKey): 'whitelist' | 'all' | null;
  statusText(key: ReplyConversationKey): string | null;
  handleCommand(key: ReplyConversationKey & { chatType: 'group' | 'room' | 'community' }, enabledBy: string, command: FreeCommand, sourceMessageId?: string): Promise<void>;
  addMessage(envelope: Extract<LineWorkerEvent, { type: 'batch' }>['envelopes'][number]): void;
}

/** `/rules` (per-chat Agent rules); implemented by ChatRulesService. It gives the reply text. */
export interface ChatRulesControl {
  execute(key: ReplyConversationKey, command: RulesCommand, locale: string): Promise<string>;
}

/** `/folder` (docs/architecture/project-folders.md); implemented by ProjectFolderService. */
export interface ProjectFolderControl {
  handleCommand(key: ReplyConversationKey, actor: string, command: FolderCommand): Promise<void>;
}

/** `/擴充` (docs/design/mcp-extension-chat-scope.md); implemented by ExtensionCommandService. */
export interface ExtensionCommandControl {
  handleCommand(key: ReplyConversationKey, actor: string, command: ExtensionCommand): Promise<void>;
  /** The `/擴充` dialogue ticket of a message (classified while the batch is routed). */
  classify: ExtensionCommandService['classify'];
  /** Queues the dialogue effect of an admitted message, in batch order. */
  enqueue: ExtensionCommandService['enqueue'];
  /** The `clear` ticket for a message that the `/權限` dialogue claimed, when a `/擴充` dialogue of the chat exists. */
  clearTicket: ExtensionCommandService['clearTicket'];
  /** True when the sender check of a group message must run because a dialogue of the chat is open. */
  hasDialogue: ExtensionCommandService['hasDialogue'];
}

/**
 * What LineService needs from the conversation runtime (ConversationService fits). Without it a direct chat keeps the old path:
 * a prompt gets one job at ingest and the turn gate holds the queue.
 */
export type ConversationControl = Pick<ConversationService, 'receive' | 'respondNow' | 'stop' | 'closeForCommand' | 'distillRetired' | 'reconcile'>;

type FreeDispatch = { command: FreeCommand } | { message: true };
type AgentDispatch = Extract<TriggerDecision, { type: 'agent_provider' | 'agent_usage' | 'agent_model' }>;
/**
 * The trigger routes that a community thread keeps (docs/architecture/agent-community-receive.md, C4): a thread gets only the replies of
 * its own Agent job. Every other route of a thread (commands, help texts, auto-reply) is `ignore`.
 */
const THREAD_ROUTE_TYPES: ReadonlySet<string> = new Set(['prompt', 'free_message', 'ignore']);

const providerLabel = (provider: AgentProvider): string => provider === 'codex' ? 'Codex' : provider === 'agy' ? 'AGY' : 'Claude';

export class LineService {
  private readonly bindings = new Map<string, BoundWorker>();
  private readonly qrPendingSecrets = new Map<string, { workerInstanceId: string; loginAttemptId: string; secrets: Extract<LineWorkerEvent, { type: 'secretRotation' }>['secrets'] }>();
  private readonly qrAttempts = new Map<string, { workerInstanceId: string; loginAttemptId: string; kind: 'qr' | 'token' }>();
  private readonly pendingLogouts = new Map<string, { binding: WorkerBinding; resolve(value: { ok: boolean; error: string | null }): void;
    reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  private readonly attachmentReadiness = new Map<string, { accountId: string; controlEpoch: number; authenticated: boolean; ready: boolean; protocolVerified: boolean }>();
  private readonly transportHealth = new Map<string, 'connected' | 'degraded' | 'disconnected' | 'unverified' | 'suspended'>();
  private readonly catalogHealth = new Map<string, 'ready' | 'degraded'>();
  private readonly connectionHealthWrites = new Map<string, ConnectionHealthLane>();
  private connectionHealthGeneration = 0;
  private readonly bindingReady = new Map<string, Promise<void>>();
  private readonly recoveryReady = new Map<string, Promise<void>>();
  private readonly startupSync = new Map<string, { binding: BoundWorker; active: boolean }>();
  private readonly accountBindingReady = new Map<string, Promise<void>>();
  private readonly roomEffects = new Set<Promise<void>>();
  /** The tail of the serial bot route chain of each account. */
  private readonly acpBotChains = new Map<string, Promise<void>>();
  private readonly ingressLanes = new Map<string, { tail: Promise<unknown>; count: number }>();
  private ingressClosed = false;
  private readonly quotaService: ProviderQuotaService;
  constructor(
    private readonly accounts: AccountRepository,
    private readonly messages: MessageRepository,
    private readonly settings: SettingsRepository,
    private readonly worker: WorkerCommandSink,
    private readonly agents: AgentControl,
    private readonly secrets?: SecretStore,
    private readonly attachments?: AttachmentControl,
    private readonly onInboundEnvelope?: (envelope: Extract<LineWorkerEvent, { type: 'batch' }>['envelopes'][number],
      secretCandidate?: Readonly<{ code: string; exact: boolean }> | null, ownMid?: string | null,
      binding?: BoundWorker) => Promise<boolean>,
    private readonly admins?: AdminRepository,
    private readonly workspaceAuthority: { inspect(): Promise<WorkspaceInspection> } = { async inspect() {
      return { status: 'unavailable', version: 0, configuredPath: null,
        reason: 'Workspace inspection is unavailable. Select an existing directory in Settings > Agent.' };
    } },
    private readonly roomControl?: RoomControlHandler,
    private readonly friendWhitelist?: Pick<FriendWhitelistRepository, 'getActiveAuthorization'>,
    private readonly classifyInbound?: (envelope: Extract<LineWorkerEvent, { type: 'batch' }>['envelopes'][number],
      candidate: Readonly<{ code: string; exact: boolean }> | null, ownMid: string | null) => Promise<boolean>,
    private readonly publishCommittedJobStatuses?: (statuses: readonly NonNullable<Awaited<ReturnType<MessageRepository['ingestBatchAndRoute']>>['jobStatuses'][number]>[]) => void,
    private readonly permissionCommands?: Pick<PermissionCommandService, 'classify' | 'enqueue'>,
    private readonly publishReadPositionChanges?: (changes: readonly Readonly<{ key: ConversationKey; messageId: string }>[]) => void,
    private readonly locale: Locale | string = 'en',
    private readonly onDiagnostic?: (diagnostic: SafeDiagnostic) => void,
    private readonly freeMode?: FreeModeControl,
    private readonly projectFolders?: ProjectFolderControl,
    private readonly sendSystemText?: (input: { runId: string; target: ReplyConversationKey; text: string;
      principalId: 'system:provider_quota' | 'system:external_session' | 'system:startup_notice' }) => Promise<SystemTextResult>,
    private readonly persistQuotaSnapshot?: (snapshot: import('./provider-quota-service.js').ProviderQuotaSnapshot) => Promise<void>,
    quotaService?: ProviderQuotaService,
    /** The stored quota state of one account source (the system source id equals the provider name). */
    private readonly loadQuotaState?: (sourceId: string) => Promise<import('@line-agent/database').StoredQuotaState | null>,
    /** The CLI account sources for /quota. Without it /quota shows one block per provider. */
    private readonly listQuotaSources?: () => Promise<AccountSource[]>,
    /** The route row of one session key for /quota. It gives null when the automatic failover switch is off. */
    private readonly loadQuotaRoute?: (routeKey: string) => Promise<{ provider: AgentProvider; sourceId: string | null } | null>,
    /** Sessions of external MCP clients: a quoted reply of the Primary Admin goes to its session. Without it no message is quote-routed. */
    private readonly externalSessions?: ExternalSessionRouting,
    /** `/rules` of the Primary Administrator in a group/room. Without it the command is an ordinary message. */
    private readonly chatRules?: ChatRulesControl,
    /** True when the member is the active group admin of the group or room. Without it no sender is a group admin. */
    private readonly isGroupAdmin?: (key: ReplyConversationKey, senderMid: string) => Promise<boolean>,
    /** True when a message that is not stored yet matches the message trigger of an open Agent task. That message gets no chat Agent job and no auto-reply. */
    private readonly matchesTaskTrigger?: (probe: TaskTriggerProbe) => Promise<boolean>,
    /** Called after the ingress commit for each stored live message that an Agent task may watch (Jev mode wakes the task there). Fire and forget: it never blocks or fails ingest. */
    private readonly onTaskMessageStored?: (message: TaskStoredMessage) => Promise<void> | void,
    /** Packaged desktop version for `/ver`. Without it `/ver` is an ordinary message. */
    private readonly appVersion?: string,
    /** `/待辦` of the Primary Administrator in the one-to-one chat. It gives the reply text. Without it the command is an ordinary message. */
    private readonly todoCommands?: { execute(key: ReplyConversationKey, command: TodoCommand): Promise<string> },
    /** Turn gate of the direct chat: a chat job of a direct chat starts when the person finished the turn. Without it the job starts at once. */
    private readonly directTurnGate?: DirectTurnGateControl,
    /** Link to the open Agent tasks: a task target gets the chat job (with the task block) and the task wakes after the job. Without it a task target is handled by the task alone. */
    private readonly taskChat?: TaskChatControl,
    /** Conversation Sessions of the direct chats (design 12-b). A live message that the Agent serves goes to `receive`; it gets no job at ingest. */
    private readonly conversation?: ConversationControl,
    /** `/擴充` of the Primary Administrator. Without it the command is an ordinary message. */
    private readonly extensionCommands?: ExtensionCommandControl,
    /** ACP external bots (docs/architecture/acp-bots.md): the Primary Admin in the direct chat reaches a bot by a quote, `@名稱` or `/bot`. Without it no message goes to a bot. */
    private readonly acpBots?: AcpBotRouting,
    /**
     * Community (Square) member grants and the own member ids (docs/architecture/agent-community-receive.md, C2): the only authority source
     * of a community message. Without it a community message is stored and never routed.
     */
    private readonly communityGrants?: Pick<CommunityMemberGrantRepository, 'resolveCommunityActor' | 'resolveOwnMember'>,
  ) { this.quotaService = quotaService ?? new ProviderQuotaService((provider, account) => this.agents.queryQuota!(provider, account)); }

  private reportFailure(stage: SafeDiagnostic['stage'], error?: unknown): void {
    try { this.onDiagnostic?.(diagnosticFailure('line_ingest', stage, error)); } catch { /* Preserve ingestion and replay ownership. */ }
  }

  bind(binding: BoundWorker, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new Error('Worker binding cancelled'));
    const priorOwner = this.bindings.get(binding.workerInstanceId);
    const sameOwner = !!priorOwner && priorOwner.accountId === binding.accountId && priorOwner.controlEpoch === binding.controlEpoch
      && priorOwner.transportOwnerId === binding.transportOwnerId && priorOwner.transportGeneration === binding.transportGeneration;
    for (const [instance, prior] of this.bindings) if (prior.accountId === binding.accountId) {
      this.bindings.delete(instance);
      this.bindingReady.delete(instance);
      this.recoveryReady.delete(instance);
      if (instance !== binding.workerInstanceId) this.startupSync.delete(instance);
      if (instance !== binding.workerInstanceId || prior.controlEpoch !== binding.controlEpoch) {
        this.attachmentReadiness.delete(instance);
        this.transportHealth.delete(instance);
        this.catalogHealth.delete(instance);
      }
    }
    this.bindings.set(binding.workerInstanceId, binding);
    const startup = this.startupSync.get(binding.workerInstanceId);
    this.startupSync.set(binding.workerInstanceId, sameOwner && startup
      ? { binding, active: startup.active }
      : { binding, active: true });
    if (!sameOwner) {
      this.transportHealth.set(binding.workerInstanceId, 'disconnected');
      this.catalogHealth.set(binding.workerInstanceId, 'ready');
    }
    const healthLane = this.connectionHealthWrites.get(binding.accountId);
    if (healthLane?.running) {
      healthLane.binding = binding;
      healthLane.generation = ++this.connectionHealthGeneration;
      healthLane.pending = true;
    }
    const readiness = this.attachmentReadiness.get(binding.workerInstanceId);
    if (!readiness || readiness.accountId !== binding.accountId || readiness.controlEpoch !== binding.controlEpoch) {
      this.attachmentReadiness.set(binding.workerInstanceId,
        { accountId: binding.accountId, controlEpoch: binding.controlEpoch, authenticated: false, ready: false, protocolVerified: false });
    }
    const previous = this.accountBindingReady.get(binding.accountId) ?? Promise.resolve();
    let registered!: Promise<void>;
    registered = previous.catch(() => undefined).then(async () => {
      if (signal?.aborted) throw new Error('Worker binding cancelled');
      await this.accounts.bindWorker(binding, signal);
      if (signal?.aborted) throw new Error('Worker binding cancelled');
    }).catch((error) => {
      if (!signal?.aborted) this.reportFailure('persist', error);
      if (signal?.aborted && this.bindings.get(binding.workerInstanceId) === binding) {
        this.unbind(binding.workerInstanceId);
        if (this.accountBindingReady.get(binding.accountId) === registered) this.accountBindingReady.delete(binding.accountId);
      }
      throw error;
    });
    const recovery = registered.then(() => {
      if (signal?.aborted) throw new Error('Worker binding cancelled');
      if (this.isStartupSyncActive(binding)) return this.suppressStartupReplay(binding, signal);
      return this.drainPendingActions(binding, signal).then(() => this.reconcileUnroutedLiveMessages(binding, signal));
    });
    // Retain the rejection for the event handler while preventing an early unhandled rejection.
    void recovery.catch(() => undefined);
    this.bindingReady.set(binding.workerInstanceId, registered);
    this.recoveryReady.set(binding.workerInstanceId, recovery);
    this.accountBindingReady.set(binding.accountId, registered);
    return registered;
  }
  private isStartupSyncActive(binding: BoundWorker): boolean {
    const state = this.startupSync.get(binding.workerInstanceId);
    return state?.active === true && state.binding.accountId === binding.accountId
      && state.binding.controlEpoch === binding.controlEpoch
      && state.binding.transportOwnerId === binding.transportOwnerId
      && state.binding.transportGeneration === binding.transportGeneration;
  }
  private async suppressStartupReplay(binding: BoundWorker, signal?: AbortSignal): Promise<void> {
    const repository = this.messages as MessageRepository & {
      suppressPendingRouteActions?: (input: { accountId: string; workerInstanceId: string; controlEpoch: number }) => Promise<void>;
      suppressUnroutedLiveSourceMessages?: (input: { accountId: string; workerInstanceId: string; controlEpoch: number }) => Promise<void>;
    };
    if (signal?.aborted || this.bindings.get(binding.workerInstanceId) !== binding) return;
    const input = { accountId: binding.accountId, workerInstanceId: binding.workerInstanceId,
      controlEpoch: binding.controlEpoch };
    await repository.suppressPendingRouteActions?.(input);
    if (signal?.aborted || this.bindings.get(binding.workerInstanceId) !== binding) return;
    await repository.suppressUnroutedLiveSourceMessages?.(input);
  }

  /** Messages of the mention message's chat in the 10 minutes before it: stored rows plus earlier messages of the same batch. */
  private async loadMentionContext(envelope: InboundEnvelope, earlierInBatch: ReadonlyArray<{ envelope: InboundEnvelope }>): Promise<MentionContextMessage[]> {
    const at = Date.parse(envelope.occurredAt);
    const stored = await this.messages.listRecentChatMessages({ accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId,
      beforeOccurredAt: envelope.occurredAt, excludeMessageId: envelope.messageId, windowMinutes: 10, limit: MENTION_CONTEXT_MAX_MESSAGES });
    const batch = earlierInBatch.map((item) => item.envelope).filter((item) => item.accountId === envelope.accountId
      && item.chatType === envelope.chatType && item.chatId === envelope.chatId && item.messageId !== envelope.messageId
      && item.kind !== 'event' && Date.parse(item.occurredAt) <= at && Date.parse(item.occurredAt) >= at - 10 * 60_000);
    const names = await this.messages.getContactDisplayNames(envelope.accountId, [...new Set(batch.map((item) => item.senderId))]);
    return [
      ...stored.map((row) => ({ messageId: row.messageId, senderName: row.senderDisplayName, kind: row.kind, text: row.text, occurredAt: row.occurredAt })),
      ...batch.map((item) => ({ messageId: item.messageId, senderName: names.get(item.senderId) ?? '', kind: item.kind, text: item.text, occurredAt: item.occurredAt })),
    ];
  }

  private async reconcileUnroutedLiveMessages(binding: BoundWorker, signal?: AbortSignal): Promise<void> {
    const repository = this.messages as MessageRepository & {
      listUnroutedLiveSourceMessages?: (input: { accountId: string; workerInstanceId: string; controlEpoch: number;
        afterObservationId?: string; limit?: number }) => Promise<Array<{ observationId: string; envelope: InboundEnvelope | null;
          receiptMode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED'; receiptControlEpoch: number; sensitive: boolean; olderThanAppliedCommand?: boolean }>>;
      recordIgnoreRoute?: (accountId: string, messageId: string) => Promise<void>;
    };
    if (binding.mode !== 'ACTIVE_CONTROL' || !repository.listUnroutedLiveSourceMessages) return;
    let afterObservationId: string | undefined;
    let replayFailureReported = false;
    for (;;) {
      if (signal?.aborted || this.bindings.get(binding.workerInstanceId) !== binding) return;
      const page = await repository.listUnroutedLiveSourceMessages({ accountId: binding.accountId,
        workerInstanceId: binding.workerInstanceId, controlEpoch: binding.controlEpoch,
        ...(afterObservationId === undefined ? {} : { afterObservationId }), limit: 100 });
      if (!page.length) return;
      for (const item of page) {
        afterObservationId = item.observationId;
        if (!item.envelope || item.envelope.accountId !== binding.accountId || item.envelope.ingestion.source !== 'live') continue;
        // The message arrived before an applied `/stop` or `/new` of its chat (the order key is the observation id): it never enters the Session now.
        if (item.olderThanAppliedCommand && repository.recordIgnoreRoute) {
          try { await repository.recordIgnoreRoute(item.envelope.accountId, item.envelope.messageId); } catch (error) {
            if (!replayFailureReported) { replayFailureReported = true; this.reportFailure('recover', error); }
          }
          continue;
        }
        const currentReceipt = item.receiptMode === 'ACTIVE_CONTROL' && item.receiptControlEpoch === binding.controlEpoch;
        const event: LineWorkerEvent = { type: 'batch', accountId: binding.accountId, workerInstanceId: binding.workerInstanceId,
          controlEpoch: binding.controlEpoch, batchId: `recovery:${item.observationId}`,
          cursorBefore: { version: 1, revision: '0', globalRev: '0', individualRev: '0' },
          cursorAfter: { version: 1, revision: '0', globalRev: '0', individualRev: '0' }, envelopes: [item.envelope] };
        try {
          await this.handleWorkerEventInLane(binding.workerInstanceId, event, { recovered: true,
            receiptCurrent: currentReceipt, sensitive: item.sensitive });
        } catch (error) {
          // Unmatched provenance stays for the next bind to retry; record one failure per pass, not per item.
          if (!replayFailureReported) { replayFailureReported = true; this.reportFailure('recover', error); }
        }
      }
      if (page.length < 100) return;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  unbind(workerInstanceId: string): void {
    const binding = this.bindings.get(workerInstanceId);
    for (const [requestId, pending] of this.pendingLogouts) if (pending.binding.workerInstanceId === workerInstanceId) {
      clearTimeout(pending.timer);
      this.pendingLogouts.delete(requestId);
      pending.reject(new Error('LINE_LOGOUT_WORKER_STOPPED'));
    }
    if (binding) {
      const qrAttempt = this.qrAttempts.get(binding.accountId);
      if (qrAttempt?.workerInstanceId === workerInstanceId) this.qrAttempts.delete(binding.accountId);
      const pending = this.qrPendingSecrets.get(binding.accountId);
      if (pending?.workerInstanceId === workerInstanceId) this.qrPendingSecrets.delete(binding.accountId);
    }
    this.bindings.delete(workerInstanceId);
    this.startupSync.delete(workerInstanceId);
    this.attachmentReadiness.delete(workerInstanceId);
    this.transportHealth.delete(workerInstanceId);
    this.catalogHealth.delete(workerInstanceId);
    if (binding) {
      const healthLane = this.connectionHealthWrites.get(binding.accountId);
      if (healthLane && !healthLane.running) this.connectionHealthWrites.delete(binding.accountId);
      else if (healthLane) healthLane.pending = false;
    }
    this.bindingReady.delete(workerInstanceId);
    this.recoveryReady.delete(workerInstanceId);
  }
  isAuthenticatedReady(binding: WorkerBinding): boolean {
    const current = this.bindings.get(binding.workerInstanceId);
    const readiness = this.attachmentReadiness.get(binding.workerInstanceId);
    return !!current && current.accountId === binding.accountId && current.controlEpoch === binding.controlEpoch
      && current.mode !== 'PAUSED' && !!readiness && readiness.accountId === binding.accountId
      && readiness.controlEpoch === binding.controlEpoch && readiness.authenticated && readiness.ready;
  }
  isAttachmentReady(binding: WorkerBinding): boolean {
    const current = this.bindings.get(binding.workerInstanceId);
    const readiness = this.attachmentReadiness.get(binding.workerInstanceId);
    const health = this.transportHealth.get(binding.workerInstanceId);
    return !!current && current.accountId === binding.accountId && current.controlEpoch === binding.controlEpoch
      && current.mode !== 'PAUSED' && !!readiness && readiness.accountId === binding.accountId
      && readiness.controlEpoch === binding.controlEpoch && readiness.authenticated && readiness.protocolVerified
      && health !== 'disconnected' && health !== 'unverified';
  }
  binding(accountId: string): BoundWorker | null {
    return [...this.bindings.values()].find((value) => value.accountId === accountId && value.mode === 'ACTIVE_CONTROL') ?? null;
  }

  async reactToMessage(key: ReplyConversationKey, messageId: string, reaction: AgentReaction): Promise<void> {
    // A community and a thread get no Agent status reaction: linejs has no Square cancel-reaction method.
    if (key.chatType === 'community' || key.chatType === 'thread') return;
    if ((await this.accounts.resolveCapabilities?.(key.accountId))?.connectionMode === 'EXTERNAL_MONITOR') return;
    const binding = this.binding(key.accountId);
    if (!binding || binding.mode !== 'ACTIVE_CONTROL') return;
    const workerBinding = pickWorkerBinding(binding);
    await this.worker.send({ type: 'reactMessage', ...workerBinding, ...key, requestId: randomUUID(), messageId, reaction });
  }

  private async drainPendingActions(binding: BoundWorker, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || binding.mode !== 'ACTIVE_CONTROL') return;
    for (const route of await this.messages.listPendingRouteActions(binding.accountId, binding.workerInstanceId)) {
      if (signal?.aborted || this.bindings.get(binding.workerInstanceId) !== binding) return;
      // A community route holds a command that its admission already authorized (a member grant), like a group route. A thread has none.
      if (!isReplyChatType(route.key.chatType)) continue;
      await this.applyPendingAction(binding, { ...route.key, chatType: route.key.chatType }, route.messageId, signal);
    }
  }

  /**
   * One call to the conversation runtime for a message of a direct chat, after the ingest commit. A Session message goes to `receive`
   * (one job for the whole Turn is made later). Any other command first ends the collecting of the Session.
   * (`/stop` and `/new` run in the durable command handler: see applyPendingAction.)
   * A failure is reported and never blocks the ingest. When `receive` fails, the route `session` is already recorded but the message has no Session
   * row: one retry of the chat (`reconcile`) runs after 3 to 5 s, and the next start heals it too.
   */
  private async feedConversation(conversation: ConversationControl, envelope: InboundEnvelope,
    input: { session: { providerOverride?: AgentProvider } | null; respondNow: boolean }): Promise<void> {
    const key = { accountId: envelope.accountId, chatId: envelope.chatId };
    try {
      if (input.session) {
        try {
          await conversation.receive({ key, messageId: envelope.messageId, senderId: envelope.senderId, kind: envelope.kind,
            occurredAt: new Date(envelope.occurredAt), ...(input.session.providerOverride ? { providerOverride: input.session.providerOverride } : {}) });
        } catch (error) {
          this.scheduleConversationRetry(conversation, key);
          throw error;
        }
      } else if (input.respondNow) await conversation.respondNow(key);
    } catch (error) { this.reportFailure('persist', error); }
  }

  private readonly conversationRetries = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * Retries the heal of the chat until it works or the shutdown starts. `failures` counts the failures in a row (the failed receive is the first):
   * the first 5 retries wait a random 3 to 5 s, later retries wait 60 s. A chat has one timer.
   */
  private scheduleConversationRetry(conversation: ConversationControl, key: { accountId: string; chatId: string }, failures = 1): void {
    const id = `${key.accountId}\u0000${key.chatId}`;
    if (this.ingressClosed || this.conversationRetries.has(id)) return;
    const timer = setTimeout(() => {
      this.conversationRetries.delete(id);
      if (this.ingressClosed) return;
      void conversation.reconcile(key).catch((error) => {
        this.reportFailure('persist', error);
        this.scheduleConversationRetry(conversation, key, failures + 1);
      });
    }, failures <= 5 ? 3_000 + Math.random() * 2_000 : 60_000);
    timer.unref?.();
    this.conversationRetries.set(id, timer);
  }

  /** Whether AGY is installed. Set by the facade (the executable resolver); absent: the `/status` AGY line is left out. */
  agyInstalled?: () => Promise<boolean>;

  /** The `/status` line of this chat's Agent and AGY: the chat Agent, and whether AGY is installed. A failure leaves the line out. */
  private async agyStatusLine(key: ReplyConversationKey): Promise<string | null> {
    if (!this.agyInstalled) return null;
    try {
      const current = await resolveChatProvider(this.settings, (await this.settings.getConversationAgent(key))?.provider);
      const installed = await this.agyInstalled();
      return `目前聊天室 Agent：${providerLabel(current)}；AGY：${installed ? '已安裝' : '未安裝'}`;
    } catch { return null; }
  }

  private async applyPendingAction(binding: BoundWorker, key: ReplyConversationKey, messageId: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || binding.mode !== 'ACTIVE_CONTROL' || this.bindings.get(binding.workerInstanceId) !== binding) return;
    await this.messages.applyPendingRouteAction(key, messageId, binding.workerInstanceId, async (action) => {
      if (signal?.aborted || this.bindings.get(binding.workerInstanceId) !== binding) return;
      // The ordered lane: this handler runs after the `receive()` of every message before the command (the routing loop of the ingest, and at restart
      // the drain of the pending commands before the heal of the unrouted messages and before any later batch). So the command applies at its place in
      // the order of the chat. A failure propagates: the command is not applied, stays pending and runs again at its place.
      // The application is ONE transaction (queue lock, Session lock, provider sessions, jobs): it cancels the jobs of the chat, changes the Session
      // (`/new` closes it and raises the generation once) and records the applied command with the cancelled job ids. A retry of an applied command
      // only stops the recorded jobs physically and acknowledges.
      if (action === 'stop' || action === 'new') {
        const done = await this.applyCommandEffect(key, messageId, action);
        await this.sendChatText(binding, key, linePrompt(this.locale, done), messageId);
      }
      else {
        const status = await this.agents.getChatStatus?.(key);
        if (signal?.aborted || this.bindings.get(binding.workerInstanceId) !== binding) return;
        const base = status?.runningJobId ? linePrompt(this.locale, 'agentRunning', { code: status.runningJobId })
          : linePrompt(this.locale, 'agentIdle');
        const freeLine = this.freeMode?.statusText(key) ?? null;
        const agyLine = await this.agyStatusLine(key);
        const text = [base, agyLine, freeLine].filter((line): line is string => !!line).join('\n');
        await this.sendChatText(binding, key, text, messageId);
      }
    });
  }

  /**
   * The whole effect of one `/stop` or `/new` except the acknowledgement: the application (ONE transaction that cancels the jobs of the chat,
   * changes the Session, raises the generation for `/new`, and records the command), then the physical stop of the recorded jobs and the residents,
   * then (for `/new`) the distill of the old generation. A retry of an applied command only does the physical part. It needs no worker, so the
   * restart gate can run it (applyPendingCommands). Returns the key of the acknowledgement text.
   */
  private async applyCommandEffect(key: ReplyConversationKey, messageId: string, action: 'stop' | 'new'): Promise<'agentStopped' | 'agentNothingToStop' | 'agentNewStarted'> {
    let closeOutcome: Awaited<ReturnType<ConversationControl['closeForCommand']>> | null = null;
    let stopScope: Awaited<ReturnType<ConversationControl['stop']>> | null = null;
    if (this.conversation && key.chatType === 'direct') {
      const conversationKey = { accountId: key.accountId, chatId: key.chatId };
      if (action === 'stop') stopScope = await this.conversation.stop(conversationKey, messageId);
      else closeOutcome = await this.conversation.closeForCommand(conversationKey, messageId);
    }
    if (action === 'stop') {
      // A direct chat with a Session: the jobs are cancelled already; only they are stopped physically. A chat without a Session (a group, a room,
      // a direct chat without the conversation runtime): AgentService applies the command in one transaction (applyChatStop) or reads its record.
      const stopped = await this.agents.stopChat(key, stopScope ?? { commandMessageId: messageId }) === true;
      return stopped ? 'agentStopped' : 'agentNothingToStop';
    }
    // Order of `/new`: the application (jobs cancelled, Session closed, generation + 1, record), then the physical stop of the recorded jobs and
    // the residents, then the distill of the old generation (a job that completed before the cancel is still in the old generation and is read).
    await this.agents.resetChat(key, messageId, closeOutcome ? { jobIds: closeOutcome.jobIds } : undefined);
    if (closeOutcome?.closed) await this.conversation!.distillRetired(closeOutcome.closed);
    return 'agentNewStarted';
  }

  /**
   * The restart gate step "commands" (before the gate opens: no judge, RESPOND or claim has run yet). Applies every pending `/stop` and `/new` of
   * every account in arrival order, the application and the physical part only. The command stays pending (effect_applied_at is not set), so the
   * acknowledgement and the mark follow at the bind of the worker, as a retry of an applied command (it only repeats the physical stop and acknowledges).
   * A failure propagates: the gate retries the step, and the gate stays closed.
   */
  async applyPendingCommands(): Promise<number> {
    const repository = this.messages as MessageRepository & { listPendingCommandRoutes?: MessageRepository['listPendingCommandRoutes'] };
    if (!repository.listPendingCommandRoutes) return 0;
    let applied = 0;
    for (const route of await repository.listPendingCommandRoutes()) {
      // As in drainPendingActions: a community command is applied, a thread has none.
      if (!isReplyChatType(route.key.chatType)) continue;
      await this.applyCommandEffect({ ...route.key, chatType: route.key.chatType }, route.messageId, route.action);
      applied += 1;
    }
    return applied;
  }

  /** Sends a text that the app wrote itself (a command reply or a notice), so it starts with the system prefix. */
  private async sendChatText(binding: BoundWorker, key: ReplyConversationKey, text: string, replyToMessageId: string): Promise<void> {
    // A thread gets only the replies of its own Agent job: no system text goes to a thread.
    if (key.chatType === 'thread') throw Object.assign(new Error('System text to a thread is refused'), { code: 'THREAD_SYSTEM_TEXT_REFUSED' });
    await this.worker.send({ type: 'sendText', ...binding, ...key, requestId: randomUUID(), text: systemPrefixed(this.locale, text), replyToMessageId });
  }

  /**
   * Quoted reply of the Primary Admin to a message of an external session. An open session gets a quote reply (text and the ids of
   * the attachments of the message) and the admin gets 「已轉給【label #n】。」. For a closed session the message already took the
   * normal Agent route; the admin gets 「【label #n】已結束，訊息交給 Agent。」. A failure never reaches the ingest path.
   */
  private async applyExternalSessionQuote(envelope: InboundEnvelope, quote: { sessionKey: string; seq: number; label: string; closed: boolean }): Promise<void> {
    const routing = this.externalSessions;
    if (!routing) return;
    const key: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
    const tag = sessionTag(quote.label, quote.seq);
    let text: string;
    if (quote.closed) text = `${tag}已結束，訊息交給 Agent。`;
    else {
      try {
        const attachmentIds: string[] = [];
        for (const descriptor of envelope.attachments) {
          const attachment = await this.messages.getAttachmentBySource(key, envelope.messageId, descriptor.id);
          if (attachment) attachmentIds.push(attachment.attachmentId);
        }
        await routing.addQuoteReply({ sessionKey: quote.sessionKey, inboundMessageId: envelope.messageId, text: envelope.text ?? '', attachmentIds });
        text = `已轉給${tag}。`;
      } catch (error) {
        this.reportFailure('persist', error);
        text = `轉給${tag}失敗，請再回覆一次。`;
      }
    }
    if (!this.sendSystemText) return;
    try { await this.sendSystemText({ runId: randomUUID(), target: key, text: systemPrefixed(this.locale, text), principalId: 'system:external_session' }); }
    catch (error) { this.reportFailure('persist', error); }
  }

  /**
   * The effect of an ACP bot route (docs/architecture/acp-bots.md): the answer to a tool question, a turn for a bot, or a `/bot` command.
   * It runs after the message is stored, so the attachments of the message exist. A failure never reaches the ingest path.
   */
  private async applyAcpBotRoute(envelope: InboundEnvelope, route: AcpBotRoute): Promise<void> {
    const bots = this.acpBots;
    if (!bots) return;
    try {
      const key: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
      const attachmentIds: string[] = [];
      if (route.kind === 'bot') {
        for (const descriptor of envelope.attachments) {
          const attachment = await this.messages.getAttachmentBySource(key, envelope.messageId, descriptor.id);
          if (attachment) attachmentIds.push(attachment.attachmentId);
        }
      }
      await bots.apply(route, { inboundMessageId: envelope.messageId, attachmentIds, text: envelope.text ?? '' });
    } catch (error) { this.reportFailure('persist', error); }
  }

  /**
   * Live message of a contact in a direct chat with an open watch of an external session
   * (docs/design/external-session-contact-reply.md). It becomes a `contact` reply of the session. The contact gets nothing back.
   * A failure never reaches the ingest path.
   */
  private async applyExternalSessionContactReply(envelope: InboundEnvelope, session: { sessionKey: string }): Promise<void> {
    const routing = this.externalSessions;
    if (!routing) return;
    try {
      const key: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
      const attachmentIds: string[] = [];
      for (const descriptor of envelope.attachments) {
        const attachment = await this.messages.getAttachmentBySource(key, envelope.messageId, descriptor.id);
        if (attachment) attachmentIds.push(attachment.attachmentId);
      }
      await routing.addContactReply({ sessionKey: session.sessionKey, inboundMessageId: envelope.messageId, text: envelope.text ?? '',
        attachmentIds, chatId: envelope.chatId, senderId: envelope.senderId });
    } catch (error) { this.reportFailure('persist', error); }
  }

  /** Primary Administrator's `/agent claude|codex|default`, or the usage hint for a served non-administrator. */
  private async applyAgentCommand(binding: BoundWorker, key: ReplyConversationKey, messageId: string, senderId: string, dispatch: AgentDispatch): Promise<void> {
    if (dispatch.type === 'agent_model') {
      await this.applyModelCommand(binding, key, messageId, dispatch.command);
      return;
    }
    const name = providerLabel;
    if (dispatch.type === 'agent_usage') {
      await this.sendChatText(binding, key, linePrompt(this.locale, 'agentSwitchUsage', { name: dispatch.provider }), messageId);
      return;
    }
    if (!await this.settings.setConversationProvider(key, dispatch.provider === 'default' ? null : dispatch.provider)) return;
    const text = dispatch.provider === 'default'
      ? linePrompt(this.locale, 'agentSwitchedDefault', { name: name(await resolveDefaultProvider(this.settings)) })
      : linePrompt(this.locale, 'agentSwitched', { name: name(dispatch.provider) });
    await this.sendChatText(binding, key, text, messageId);
  }

  /**
   * Primary Administrator's /model: shows, sets or clears the model of the provider that the next Agent job of this chat uses
   * (the chat's /agent choice, else the default provider; the same rule as the routing in handleIncoming). It never creates an Agent job.
   */
  private async applyModelCommand(binding: BoundWorker, key: ReplyConversationKey, messageId: string, command: ModelCommand): Promise<void> {
    try {
      const provider = await resolveChatProvider(this.settings, (await this.settings.getConversationAgent(key))?.provider);
      // AGY has no model setting: the command is refused with a fixed code, and nothing is stored.
      if (provider === 'agy') {
        await this.sendChatText(binding, key, '⚠️ AGY 不支援 /model，沒有任何設定被變更。（AGY_MODEL_UNSUPPORTED）', messageId);
        return;
      }
      const read = () => provider === 'codex' ? this.settings.getConversationCodexModel(key) : this.settings.getConversationClaudeModel(key);
      const write = (model: string | null) => provider === 'codex' ? this.settings.setConversationCodexModel(key, model)
        : this.settings.setConversationClaudeModel(key, model as 'haiku' | 'sonnet' | 'opus' | null);
      const current = command.action === 'show' ? await read() : null;
      let result: ReturnType<typeof normalizeModelForProvider> | undefined;
      if (command.action === 'argument') {
        result = normalizeModelForProvider(provider, command.value);
        if (result.ok && !await write(result.model)) return;
      }
      if (command.action === 'clear' && !await write(null)) return;
      await this.sendChatText(binding, key, modelReply(provider, command, current, result), messageId);
    } catch (error) { this.reportFailure('execute', error); }
  }

  private async applyQuotaCommand(binding: BoundWorker, key: ReplyConversationKey, messageId: string): Promise<void> {
    try {
      if (!this.agents.queryQuota) throw new Error('Provider quota query is unavailable');
      // One block per account source in the normalized fallback order; a source outside the rotation follows. A failed source listing
      // falls back to one block per provider.
      const rows = await this.listQuotaSources?.().catch((error) => { this.reportFailure('execute', error); return null; }) ?? null;
      const sources = rows ? [...normalizedFallbackOrder(rows).flatMap((id) => rows.filter((row) => row.sourceId === id)),
        ...rows.filter((row) => !normalizedFallbackOrder(rows).includes(row.sourceId))] : null;
      const [conversation, queried] = await Promise.all([this.settings.getConversationAgent(key),
        sources ? Promise.all(sources.map(async (row) => ({ row, snapshot: await this.quotaService.get(row.provider, { id: row.sourceId, kind: row.kind }) })))
          : this.quotaService.getAll().then((all) => all.map((snapshot) => ({ row: null, snapshot })))]);
      // AGY has no account source: one more block, read from `agy usage --json`. It is not stored (the quota state table keys account sources).
      const withAgy: Array<{ row: AccountSource | null; snapshot: ProviderQuotaSnapshot }> = [...queried, { row: null, snapshot: await this.quotaService.get('agy', { id: 'agy', kind: 'system' }) }];
      const quotas = await Promise.all(withAgy.map(async ({ row, snapshot }) => {
        if (snapshot.provider === 'agy') return { quota: { ...snapshot, blocked: false, recoveryAt: null, evidence: null }, label: undefined };
        await this.persistQuotaSnapshot?.(snapshot).catch((error)=>this.reportFailure('persist',error));
        const state=await this.loadQuotaState?.(row?.sourceId ?? snapshot.provider).catch(()=>null);
        let result=snapshot;
        if(snapshot.error && state?.snapshot && typeof state.snapshot==='object') {
          const saved=state.snapshot as ProviderQuotaSnapshot;
          if(saved.provider===snapshot.provider && Array.isArray(saved.windows)) result={...saved,requestedAt:snapshot.requestedAt,
            fetchedAt:state.snapshotFetchedAt,stale:true,error:snapshot.error};
        }
        const label = row && rows && rows.filter((other) => other.provider === row.provider).length > 1 ? row.label : undefined;
        return {quota:{...result,blocked:state?.blocked??false,recoveryAt:state?.recoveryAt??null,evidence:state?.evidence??null},label};
      }));
      const current = await resolveChatProvider(this.settings, conversation?.provider);
      const route = await this.loadQuotaRoute?.(routeKeyFor(key)).catch(() => null) ?? null;
      const routeRow = route?.sourceId ? rows?.find((row) => row.sourceId === route.sourceId) : undefined;
      const text = [[`目前聊天室 Agent：${providerLabel(current)}`,
        ...(route && routeRow ? [`目前使用來源：${routeRow.label}（${providerLabel(route.provider)}）`] : [])].join('\n'),
        ...quotas.map(({ quota, label }) => formatProviderQuota(quota, label))].join('\n\n');
      if (this.sendSystemText) {
        const result = await this.sendSystemText({ runId: randomUUID(), target: key, text: systemPrefixed(this.locale, text), principalId: 'system:provider_quota' });
        if (result.status !== 'sent') this.reportFailure('execute', new Error(`Quota status LINE send ${result.status}`));
      } else await this.sendChatText(binding, key, text, messageId);
    } catch (error) { this.reportFailure('execute', error); }
  }

  /** Primary Administrator's `/persona` in a group/room: executes it and answers with the confirmation text. */
  private async applyPersonaCommand(binding: BoundWorker, key: ReplyConversationKey, messageId: string, command: PersonaCommand): Promise<void> {
    let text: string;
    try { text = await executePersonaCommand(this.settings, key, command, this.locale); }
    catch (error) { this.reportFailure('execute', error); text = linePrompt(this.locale, 'personaFailed'); }
    await this.sendChatText(binding, key, text, messageId);
  }

  /** Primary Administrator's `/rules` in a group/room: executes it and answers with the result text. */
  private async applyRulesCommand(binding: BoundWorker, key: ReplyConversationKey, messageId: string, command: RulesCommand): Promise<void> {
    let text: string;
    try { text = await this.chatRules!.execute(key, command, this.locale); }
    catch (error) { this.reportFailure('execute', error); text = linePrompt(this.locale, 'rulesFailed'); }
    await this.sendChatText(binding, key, text, messageId);
  }

  /** Primary Administrator's `/待辦` in the one-to-one chat: executes it and answers with the result text. */
  /** `/記憶` of a person in the one-to-one chat: the principal is the account and the sender MID. Answers with the result text. */
  private async applyMemoryCommand(binding: BoundWorker, key: ReplyConversationKey, senderMid: string, messageId: string, command: MemoryCommand): Promise<void> {
    let text: string;
    try { text = await this.agents.memoryCommand!({ accountId: key.accountId, mid: senderMid }, command); }
    catch (error) { this.reportFailure('execute', error); text = MEMORY_COMMAND_FAILED; }
    await this.sendChatText(binding, key, text, messageId);
  }

  private async applyTodoCommand(binding: BoundWorker, key: ReplyConversationKey, messageId: string, command: TodoCommand): Promise<void> {
    let text: string;
    try { text = await this.todoCommands!.execute(key, command); }
    catch (error) { this.reportFailure('execute', error); text = TODO_COMMAND_FAILED; }
    await this.sendChatText(binding, key, text, messageId);
  }

  private queueAttachmentDownload(attachmentId: string, live = false): void {
    if (!this.attachments) return;
    void Promise.resolve().then(() => live ? this.attachments!.downloadById(attachmentId, undefined, true) : this.attachments!.downloadById(attachmentId)).catch(() => undefined);
  }

  async requestQrLogin(accountId: string, workerInstanceId: string, loginAttemptId: string): Promise<void> {
    const binding = this.requireBinding(accountId, workerInstanceId);
    this.qrAttempts.set(accountId, { workerInstanceId, loginAttemptId, kind: 'qr' });
    this.qrPendingSecrets.delete(accountId);
    this.secrets?.beginLogin(accountId, workerInstanceId, loginAttemptId, binding.lineTransport);
    await this.worker.send({ type: 'loginQr', accountId, workerInstanceId, controlEpoch: binding.controlEpoch, loginAttemptId });
  }

  async requestLogout(accountId: string, workerInstanceId: string, timeoutMs = 12_000): Promise<{ ok: boolean; error: string | null }> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 11_000 || timeoutMs > 30_000) throw new Error('LINE_LOGOUT_TIMEOUT_INVALID');
    const binding = this.requireBinding(accountId, workerInstanceId);
    const requestId = randomUUID();
    const { accountId: boundAccount, workerInstanceId: boundWorker, controlEpoch, transportOwnerId,
      transportGeneration, writeGrantVersion } = binding;
    const command: LineWorkerCommand = { type: 'logout', requestId, accountId: boundAccount,
      workerInstanceId: boundWorker, controlEpoch, ...(transportOwnerId ? { transportOwnerId } : {}),
      ...(transportGeneration === undefined ? {} : { transportGeneration }),
      ...(writeGrantVersion === undefined ? {} : { writeGrantVersion }) };
    const result = new Promise<{ ok: boolean; error: string | null }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingLogouts.delete(requestId);
        resolve({ ok: false, error: 'LINE_LOGOUT_FAILED' });
      }, timeoutMs);
      this.pendingLogouts.set(requestId, { binding, resolve, reject, timer });
    });
    try { await this.worker.send(command); }
    catch (error) {
      const pending = this.pendingLogouts.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingLogouts.delete(requestId);
        pending.reject(error instanceof Error ? error : new Error('LINE_LOGOUT_FAILED'));
      }
    }
    return result;
  }

  /** Kind of the pending login attempt ('qr' or 'token'), or null when this worker has no such attempt. */
  loginAttemptKind(accountId: string, workerInstanceId: string, loginAttemptId: string): 'qr' | 'token' | null {
    const attempt = this.qrAttempts.get(accountId);
    return attempt?.workerInstanceId === workerInstanceId && attempt.loginAttemptId === loginAttemptId ? attempt.kind : null;
  }

  async cancelLoginAttempt(accountId: string, workerInstanceId: string, loginAttemptId: string): Promise<void> {
    const attempt = this.qrAttempts.get(accountId);
    if (attempt?.workerInstanceId === workerInstanceId && attempt.loginAttemptId === loginAttemptId) {
      this.qrAttempts.delete(accountId);
      this.qrPendingSecrets.delete(accountId);
    }
    await this.secrets?.closeLogin(accountId, workerInstanceId, loginAttemptId);
  }

  async requestTokenLogin(accountId: string, workerInstanceId: string, loginAttemptId: string): Promise<void> {
    const binding = this.requireBinding(accountId, workerInstanceId);
    // Secrets are stored for each transport. A worker gets only the stored session of its own transport.
    const secrets = await this.secrets?.load(accountId, binding.lineTransport);
    if (!secrets?.token) throw new Error('No saved LINE token for this account');
    this.qrAttempts.set(accountId, { workerInstanceId, loginAttemptId, kind: 'token' });
    this.qrPendingSecrets.delete(accountId);
    this.secrets?.beginLogin(accountId, workerInstanceId, loginAttemptId, binding.lineTransport);
    await this.worker.send({ type: 'setSecretState', accountId, workerInstanceId,
      controlEpoch: binding.controlEpoch, loginAttemptId, secrets });
    await this.worker.send({ type: 'loginToken', accountId, workerInstanceId,
      controlEpoch: binding.controlEpoch, loginAttemptId });
  }

  private requireBinding(accountId: string, workerInstanceId: string): BoundWorker {
    const binding = this.bindings.get(workerInstanceId);
    if (!binding || binding.accountId !== accountId) throw new Error('Unknown worker binding');
    return binding;
  }

  isCurrentWorkerEvent(processInstanceId: string, event: LineWorkerEvent): boolean {
    const binding = this.bindings.get(processInstanceId);
    return !!binding && event.workerInstanceId === processInstanceId && event.accountId === binding.accountId
      && 'controlEpoch' in event && event.controlEpoch === binding.controlEpoch;
  }

  private enqueueComposedConnectionStatus(binding: BoundWorker): void {
    let lane = this.connectionHealthWrites.get(binding.accountId);
    if (!lane) {
      lane = { binding, generation: ++this.connectionHealthGeneration, pending: false, running: false };
      this.connectionHealthWrites.set(binding.accountId, lane);
    }
    lane.binding = binding;
    lane.generation = ++this.connectionHealthGeneration;
    lane.pending = true;
    if (lane.running) return;
    lane.running = true;
    void this.flushComposedConnectionStatus(lane);
  }

  private async flushComposedConnectionStatus(lane: ConnectionHealthLane): Promise<void> {
    try {
      while (lane.pending) {
        lane.pending = false;
        const binding = lane.binding;
        const generation = lane.generation;
        if (this.bindings.get(binding.workerInstanceId) !== binding) continue;
        const transport = this.transportHealth.get(binding.workerInstanceId) ?? 'disconnected';
        const catalog = this.catalogHealth.get(binding.workerInstanceId) ?? 'ready';
        const status = transport === 'suspended' ? 'reauth_required'
          : transport === 'degraded' || transport === 'unverified' || catalog === 'degraded' ? 'degraded'
          : transport === 'disconnected' ? 'disconnected' : 'connected';
        let applied: boolean | undefined;
        try { applied = await this.accounts.applyWorkerConnectionStatus(binding, status); }
        catch (error) {
          // A persistence rejection is not evidence that this binding is stale, but the status was not saved.
          this.reportFailure('persist', error);
        }
        if (lane.generation !== generation) continue;
        if (applied === false && this.bindings.get(binding.workerInstanceId) === binding) this.unbind(binding.workerInstanceId);
      }
    } finally {
      lane.running = false;
      if (lane.pending) {
        lane.running = true;
        void this.flushComposedConnectionStatus(lane);
      } else if (this.connectionHealthWrites.get(lane.binding.accountId) === lane) {
        this.connectionHealthWrites.delete(lane.binding.accountId);
      }
    }
  }

  /** One diagnostic for each worker instance, batch and reason. The set is bounded: it is cleared at 256 keys. */
  private readonly squareDiagnosticKeys = new Set<string>();

  private reportSquareOnce(binding: BoundWorker, batchId: string, diagnostic: SafeDiagnostic): void {
    const key = `${binding.workerInstanceId}:${batchId}:${diagnostic.detail ?? ''}`;
    if (this.squareDiagnosticKeys.has(key)) return;
    if (this.squareDiagnosticKeys.size >= 256) this.squareDiagnosticKeys.clear();
    this.squareDiagnosticKeys.add(key);
    try { this.onDiagnostic?.(diagnostic); } catch { /* Diagnostics cannot affect ingestion. */ }
  }

  /**
   * Community (Square) batch: it stores the batch, routes the live messages (routeCommunityBatch), then sends the ack. It sends no Talk
   * ack or read receipt and does not change the Talk cursor.
   * It does not use the account ingress lane, so it cannot take a slot from Talk batches. The repository holds its own lock.
   * It returns the message IDs of a stored batch with new rows, so the caller can refresh the renderer.
   */
  private async handleSquareBatch(binding: BoundWorker, event: Extract<LineWorkerEvent, { type: 'squareBatch' }>): Promise<readonly string[] | undefined> {
    const capability = await this.accounts.resolveCapabilities?.(event.accountId);
    const receiving = capability?.productRole === 'AGENT' && capability.connectionMode === 'SYSTEM_LOGIN'
      && await this.settings.getLineSquareReceive().catch(() => false);
    if (!receiving) {
      this.reportSquareOnce(binding, 'setting', { operation: 'ackSquareBatch', stage: 'admission', category: 'denied',
        recovery: 'check_configuration', outcome: 'not_started', detail: 'square_receive_off' });
      return;
    }
    if (!this.isCurrentWorkerEvent(binding.workerInstanceId, event)) return;
    let result: Awaited<ReturnType<MessageRepository['ingestSquareBatch']>>;
    try {
      result = await this.messages.ingestSquareBatch({ accountId: event.accountId, batchId: event.batchId, tokenBefore: event.tokenBefore,
        tokenAfter: event.tokenAfter, envelopes: event.envelopes, ...(event.titles ? { titles: event.titles } : {}),
        lease: { workerInstanceId: binding.workerInstanceId, controlEpoch: binding.controlEpoch } });
    } catch (error) {
      this.reportSquareOnce(binding, event.batchId, { ...diagnosticFailure('ackSquareBatch', 'persist', error), detail: 'square_batch:store_failed' });
      return;
    }
    if (result.status === 'token_conflict' || result.status === 'digest_conflict') {
      this.reportSquareOnce(binding, event.batchId, { operation: 'ackSquareBatch', stage: 'store', category: 'invalid_input',
        recovery: 'none', outcome: 'failed', detail: `square_batch:${result.status}` });
      return;
    }
    if (!this.isCurrentWorkerEvent(binding.workerInstanceId, event)) return;
    // The routing runs BEFORE the ack: the worker fetches the next batch only after the ack, so the batches of one account route one at a time
    // and in order (a later /stop cannot apply before an earlier prompt is admitted). The Talk ingress lane is not used.
    // If the routing throws, the failure is reported and the batch is still acked, so the community sync does not stall. The messages of
    // that batch then keep no route row; nothing routes them later (an acked batch is not sent again).
    try { await this.routeCommunityBatch(binding, event); }
    catch (error) { this.reportSquareOnce(binding, event.batchId, { ...diagnosticFailure('ackSquareBatch', 'admission', error), detail: 'square_batch:route_failed' }); }
    if (!this.isCurrentWorkerEvent(binding.workerInstanceId, event)) return;
    try {
      await this.worker.send({ type: 'ackSquareBatch', accountId: binding.accountId, workerInstanceId: binding.workerInstanceId,
        controlEpoch: binding.controlEpoch, batchId: event.batchId, tokenAfter: event.tokenAfter });
    } catch (error) {
      this.reportSquareOnce(binding, event.batchId, { ...diagnosticFailure('ackSquareBatch', 'dispatch', error), detail: 'square_batch:ack_failed' });
    }
    return result.status === 'stored' && result.inserted > 0 ? event.envelopes.map((envelope) => envelope.messageId) : undefined;
  }

  /**
   * C2: the live community messages of one stored square batch take the route of a group message: routeContext (the member grant is the
   * authority), routeTrigger, admission (a job, or a stored command route), the pending command, free mode, auto-reply.
   * The own mention matches the own member id of the community (community_own_members), never the Talk own MID.
   * A history row never routes. A row of a startup batch (`event.startup`: events queued before this worker instance started, the closed
   * period) gets an `ignore` route and no job, as the Talk startup suppression does. The commands /folder, /擴充 (with its dialogue), /persona, /rules, the help and the unknown-command reply
   * run as in a group. The group admin of a community is the PRIMARY_ADMIN member; for any other member the help texts stay ordinary text.
   * `/待辦` and `/記憶` are direct-chat commands, so in a community they are plain text, as in a group.
   * `/權限` has no dialogue in a community (the dialogue runs in the direct chat); the command gets the group hint.
   */
  private async routeCommunityBatch(binding: BoundWorker, event: Extract<LineWorkerEvent, { type: 'squareBatch' }>): Promise<void> {
    if (!this.communityGrants || binding.mode !== 'ACTIVE_CONTROL') return;
    const live = event.envelopes.filter((envelope) => envelope.accountId === binding.accountId && envelope.ingestion.source === 'live');
    if (!live.length) return;
    const batch: AdmissionBatch = { accountId: binding.accountId, workerInstanceId: binding.workerInstanceId, controlEpoch: binding.controlEpoch, envelopes: live };
    const existingRoutes = await this.messages.existingLiveRoutes(batch);
    const workspace = await this.workspaceAuthority.inspect();
    const decisions: RoutingDecision[] = [];
    const routes: Array<{ envelope: InboundEnvelope; key: ReplyConversationKey; ownMid: string | null; routed: TriggerDecision; open: boolean;
      /** True when the sender has an ACTIVE community member grant (the PRIMARY_ADMIN member counts). */
      granted?: boolean; extensionTicket?: ExtensionTicket }> = [];
    // The `/擴充` dialogues that this pass already ended (local to the pass, as in the Talk routing).
    const extensionPass: ExtensionRoutingPass = new Set<string>();
    for (const [index, envelope] of live.entries()) {
      // C4: a thread message is routed under its own key (job, session, delivery), but its authority is the community chat that holds
      // it: grants, the own member id and the `@` match read the community. `authority` is the community view of the envelope.
      const thread = envelope.chatType === 'thread';
      if (thread && envelope.parentChatId === undefined) {
        decisions.push({ eligible: false, action: 'ignore' });
        routes.push({ envelope, key: { accountId: envelope.accountId, chatType: 'thread', chatId: envelope.chatId }, ownMid: null, routed: { type: 'ignore' }, open: false });
        continue;
      }
      const key: ReplyConversationKey = { accountId: envelope.accountId, chatType: thread ? 'thread' : 'community', chatId: envelope.chatId };
      const authority: InboundEnvelope = thread ? { ...envelope, chatType: 'community', chatId: envelope.parentChatId! } : envelope;
      const own = typeof envelope.raw === 'object' && envelope.raw !== null && !Array.isArray(envelope.raw)
        && typeof envelope.raw.square === 'object' && envelope.raw.square !== null && !Array.isArray(envelope.raw.square) && envelope.raw.square.own === true;
      // A startup batch holds events that were queued before this worker instance started (the closed period): no message of it routes.
      const closed = existingRoutes.has(envelope.messageId) || own || event.startup === true;
      if (closed) {
        decisions.push({ eligible: false, action: 'ignore' });
        routes.push({ envelope, key, ownMid: null, routed: { type: 'ignore' }, open: false });
        continue;
      }
      // A failed lookup stores no route (`unrouted`) and the message gets no effect; nothing routes it later.
      let ownMid: string | null = null;
      let ctx: Awaited<ReturnType<LineService['routeContext']>>;
      try {
        ownMid = (await this.communityGrants.resolveOwnMember(authority.accountId, authority.chatId))?.ownMemberMid ?? null;
        // The key of a thread has no free-mode window: a thread message never joins the free-mode batch of its community.
        // The chat Agent setting is the one of the community chat.
        ctx = await this.routeContext(authority, ownMid, key,
          await this.settings.getConversationAgent(thread ? { accountId: authority.accountId, chatType: 'community', chatId: authority.chatId } : key), false,
          ownMid === null || envelope.senderId !== ownMid);
      } catch (error) {
        this.reportFailure('admission', error);
        decisions.push({ eligible: false, action: 'unrouted' });
        routes.push({ envelope, key, ownMid, routed: { type: 'ignore' }, open: false });
        continue;
      }
      // LINE can notify the Agent of its own thread message (event 54 has no own marker): the own member never triggers a job.
      if (thread && ownMid !== null && envelope.senderId === ownMid) {
        decisions.push({ eligible: false, action: 'ignore' });
        routes.push({ envelope, key, ownMid, routed: { type: 'ignore' }, open: false });
        continue;
      }
      if (ctx.lookupFailed) {
        decisions.push({ eligible: false, action: 'unrouted' });
        routes.push({ envelope, key, ownMid, routed: { type: 'ignore' }, open: false });
        continue;
      }
      // A number reply of an open `/擴充` dialogue belongs to the dialogue: no route, no job. Only the PRIMARY_ADMIN member can open or answer it.
      const extensionTicket = this.extensionCommands?.classify(envelope, ctx.dialogueAdmin, extensionPass) ?? null;
      if (extensionTicket && extensionTicketClaimed(extensionTicket)) {
        decisions.push({ eligible: false, action: 'ignore' });
        routes.push({ envelope, key, ownMid, routed: { type: 'ignore' }, open: true, extensionTicket });
        continue;
      }
      let routed = routeTrigger(envelope, await ctx.triggerContext());
      // A thread takes the prompt and the free-mode messages (the window of the community chat decides) only. Every command, help text
      // and auto-reply belongs to the community chat: in a thread they are `ignore`.
      if (thread && !THREAD_ROUTE_TYPES.has(routed.type)) routed = { type: 'ignore' };
      // Free mode: with the audience `whitelist`, only a sender with an ACTIVE grant joins the batch of a community. The audience `all` takes every member.
      // A plain message needs no mention, so the grant is read here.
      if (routed.type === 'free_message' && this.freeMode?.audience({ accountId: authority.accountId, chatType: authority.chatType, chatId: authority.chatId }) === 'whitelist') {
        let granted = false;
        try { granted = await this.communityGrants.resolveCommunityActor(envelope.accountId, envelope.chatId, envelope.senderId) !== null; }
        catch (error) { this.reportFailure('admission', error); }
        if (!granted) routed = { type: 'ignore' };
      }
      const authorization = grantAuthorization(ctx.primaryAdmin, ctx.friendAuthorization);
      // A lone mention calls the Agent with the recent messages of the community chat.
      const decided: TriggerDecision = routed.type === 'prompt' && routed.mentionOnly
        ? { ...routed, prompt: await composeMentionOnlyPrompt(() => this.loadMentionContext(envelope, live.slice(0, index).map((item) => ({ envelope: item })))) }
        : routed;
      if (decided.type === 'prompt') {
        decisions.push(promptDecision(workspace, { provider: decided.provider, prompt: decided.prompt, authorization, providerPinned: decided.providerPinned,
          ...(ctx.primaryAdmin ? { primaryAdminSenderId: envelope.senderId } : {}) }));
      } else if (decided.type === 'stop' || decided.type === 'new' || decided.type === 'status') {
        decisions.push({ eligible: false, action: decided.type, ...(ctx.primaryAdmin ? { primaryAdminSenderId: envelope.senderId } : {}) });
      } else decisions.push({ eligible: false, action: 'ignore' });
      routes.push({ envelope, key, ownMid, routed: decided, open: true, granted: ctx.primaryAdmin || ctx.friendAuthorization !== null,
        ...(extensionTicket ? { extensionTicket } : {}) });
    }
    const admitted = await this.messages.admitLiveBatch(batch, decisions);
    await this.messages.recordBatchRoutes(batch, admitted.routeDecisions, new Set(admitted.jobStatuses.map((status) => status.sourceMessageId)));
    this.publishCommittedJobStatuses?.(admitted.jobStatuses);
    const queued = new Set(admitted.jobMessageIds);
    for (const [index, { envelope, key, ownMid, routed, open, granted, extensionTicket }] of routes.entries()) {
      if (!open || !this.isCurrentWorkerEvent(binding.workerInstanceId, event)) continue;
      const messageId = envelope.messageId;
      const finalRoute = admitted.routeDecisions[index];
      const finalAction = finalRoute !== undefined && 'action' in finalRoute ? finalRoute.action : undefined;
      // The dialogue effect of an admitted message (a reply, an expiry notice or the end of the dialogue), in batch order.
      if (extensionTicket && finalRoute !== undefined) this.extensionCommands?.enqueue(envelope, extensionTicket);
      if (queued.has(messageId)) this.agents.kick(key);
      if (routed.type === 'stop' || routed.type === 'new' || routed.type === 'status') {
        if (finalAction === routed.type) await this.applyPendingAction(binding, key, messageId);
        continue;
      }
      // The effects below run only for a message whose requested decision is stored as `ignore` (nothing else owns it).
      if (routed.type === 'prompt' || finalAction !== 'ignore') continue;
      if (routed.type === 'free' || routed.type === 'free_range') {
        const freeKey = key as ReplyConversationKey & { chatType: 'community' };
        if (this.freeMode) this.scheduleRoomEffect(() => this.freeMode?.handleCommand(freeKey, envelope.senderId, routed, messageId));
      } else if (routed.type === 'free_message') this.freeMode?.addMessage(envelope);
      else if (routed.type === 'agent_provider' || routed.type === 'agent_usage' || routed.type === 'agent_model') {
        this.scheduleRoomEffect(() => this.applyAgentCommand(binding, key, messageId, envelope.senderId, routed));
      } else if (routed.type === 'agent_quota') this.scheduleRoomEffect(() => this.applyQuotaCommand(binding, key, messageId));
      else if (routed.type === 'app_version') {
        const version = this.appVersion;
        if (version) this.scheduleRoomEffect(() => this.sendChatText(binding, key, linePrompt(this.locale, 'appVersion', { version }), messageId));
      } else if (routed.type === 'permission_hint') {
        this.scheduleRoomEffect(() => this.sendChatText(binding, key, linePrompt(this.locale, 'permissionGroupHint'), messageId));
      } else if (routed.type === 'folder') {
        const projectFolders = this.projectFolders;
        if (projectFolders) this.scheduleRoomEffect(() => projectFolders.handleCommand(key, envelope.senderId, routed));
      } else if (routed.type === 'extension') {
        const extensionCommands = this.extensionCommands;
        if (extensionCommands) this.scheduleRoomEffect(() => extensionCommands.handleCommand(key, envelope.senderId, routed));
      } else if (routed.type === 'persona') {
        this.scheduleRoomEffect(() => this.applyPersonaCommand(binding, key, messageId, routed));
      } else if (routed.type === 'rules') {
        if (this.chatRules) this.scheduleRoomEffect(() => this.applyRulesCommand(binding, key, messageId, routed));
      } else if (routed.type === 'help') {
        // The group admin of a community is the PRIMARY_ADMIN member: it gets the group admin help text.
        this.scheduleRoomEffect(() => this.sendChatText(binding, key, lineHelpText(this.locale, 'group_admin'), messageId));
      } else if (routed.type === 'unknown_command') {
        const command = routed.command;
        this.scheduleRoomEffect(() => this.sendChatText(binding, key, linePrompt(this.locale, 'unknownCommand', { command }), messageId));
      } else if (routed.type === 'ignore' && !granted && !(extensionTicket && extensionTicketClaimed(extensionTicket))) {
        // Auto-reply rules, as in a group: a mention by a sender that the Agent does not serve (no ACTIVE community member grant; the
        // grant replaces the group whitelist) gets the auto-reply and no job. A member with a grant gets a job instead. The reply goes
        // out as a sendText command of a community chat, so the worker uses the Square send path (base square.sendMessage), never the Talk send.
        // A thread gets no auto-reply (only the replies of its own Agent job).
        const body = ownMentionBody(envelope, ownMid);
        if (key.chatType !== 'thread' && body !== null && this.roomControl?.respond) this.scheduleRoomEffect(() => this.roomControl?.respond?.(envelope, body));
      }
    }
  }

  async handleWorkerEvent(processInstanceId: string, event: LineWorkerEvent): Promise<readonly string[] | undefined> {
    if (event.type !== 'batch') return this.handleWorkerEventInLane(processInstanceId, event);
    return this.inAccountIngress(event.accountId, () => this.handleWorkerEventInLane(processInstanceId, event));
  }

  /** Explicit monitor execution origin: never participates in worker cursor, ACK or startup state. */
  async handleMonitorReceipt(receipt: ExternalMonitorAgentReceipt): Promise<void> {
    await this.inAccountIngress(receipt.agentAccountId, async () => {
      const binding = this.binding(receipt.agentAccountId);
      if (!binding || binding.controlEpoch !== receipt.controlEpoch) throw new Error('Monitor Agent is not ready');
      await this.bindingReady.get(binding.workerInstanceId);
      const observation = receipt.observation;
      const mentionRanges = normalizeMentionRanges(observation.text, observation.mentionRanges);
      const mentions = [...new Set([...(observation.mentionIds ?? []),...mentionRanges.map((range)=>range.userId)])];
      const native = bridgeNativeEnvelope(observation.nativePayload);
      const contact = native?.content?.type === 'contact' && native.content.mid && native.content.displayName
        ? { mid:native.content.mid,displayName:native.content.displayName } : undefined;
      const envelope = TalkInboundEnvelopeSchema.parse({ eventId: `monitor:${receipt.sourceId}:${receipt.observationId}`,
        accountId: receipt.agentAccountId, chatType: receipt.chatType, chatId: receipt.targetChatId,
        senderId: receipt.senderId, messageId: receipt.messageId, kind: observation.kind === 'contact' && !contact ? 'rich' : observation.kind,
        ...(contact ? {contact} : {}),
        text: observation.text, mentionIds: mentions,
        mentionRanges,
        replyToMessageId: native?.replyToMessageId ?? null,
        attachments: (observation.attachments ?? []).map(({expiresAt: _expiresAt,...descriptor}) => descriptor),
        occurredAt: observation.occurredAt, raw: {},
        // This is routing eligibility only; canonical storage retains native history provenance.
        ingestion: { source: 'live', cursor: null } });
      const cursor = { version: 1 as const, revision: '0', globalRev: '0', individualRev: '0' };
      await this.handleWorkerEventInLane(binding.workerInstanceId, { type: 'batch', ...pickWorkerBinding(binding),
        batchId: `monitor:${receipt.sourceId}:${receipt.observationId}`, cursorBefore: cursor, cursorAfter: cursor,
        envelopes: [envelope] }, { recovered: true, receiptCurrent: true, sensitive: false, monitorReceipt: receipt });
      if (this.bindings.get(binding.workerInstanceId) !== binding) throw new Error('Monitor Agent binding changed');
    });
  }

  private async inAccountIngress<T>(accountId: string, work: () => Promise<T>): Promise<T> {
    if (this.ingressClosed) throw new Error('ACCOUNT_INGRESS_CLOSED');
    const lane = this.ingressLanes.get(accountId) ?? { tail: Promise.resolve(), count: 0 };
    if (lane.count >= 2) throw new Error('ACCOUNT_INGRESS_CAPACITY');
    this.ingressLanes.set(accountId, lane);
    lane.count++;
    const operation = lane.tail.catch(() => undefined).then(() => {
      if (this.ingressClosed) throw new Error('ACCOUNT_INGRESS_CLOSED');
      return work();
    });
    lane.tail = operation;
    try { return await operation; }
    finally {
      lane.count--;
      if (!lane.count && this.ingressLanes.get(accountId) === lane) this.ingressLanes.delete(accountId);
    }
  }

  async shutdownIngress(): Promise<void> {
    this.ingressClosed = true;
    for (const timer of this.conversationRetries.values()) clearTimeout(timer);
    this.conversationRetries.clear();
    await Promise.allSettled([...this.ingressLanes.values()].map((lane) => lane.tail));
  }

  private async handleWorkerEventInLane(processInstanceId: string, event: LineWorkerEvent,
    recovered?: { recovered: true; receiptCurrent: boolean; sensitive: boolean; monitorReceipt?: ExternalMonitorAgentReceipt }): Promise<readonly string[] | undefined> {
    const binding = this.bindings.get(processInstanceId);
    if (!binding || !this.isCurrentWorkerEvent(processInstanceId, event)) return;
    if (event.type === 'logoutResult') {
      const pending = this.pendingLogouts.get(event.requestId);
      if (!pending || pending.binding.accountId !== event.accountId || pending.binding.workerInstanceId !== event.workerInstanceId
        || pending.binding.controlEpoch !== event.controlEpoch) return;
      clearTimeout(pending.timer);
      this.pendingLogouts.delete(event.requestId);
      pending.resolve({ ok: event.ok, error: event.error });
      return;
    }
    if (event.type === 'syncConfirmed') {
      // Liveness record only. It returns before drainPendingActions so it cannot change traffic timing to LINE.
      try { await this.accounts.applyWorkerSyncConfirmed(binding); }
      catch (error) { this.reportFailure('persist', error); }
      return;
    }
    if (event.type === 'startupSyncComplete') {
      const state = this.startupSync.get(processInstanceId);
      if (state && state.binding === binding) state.active = false;
      return;
    }
    if ((event.type === 'batch' || event.type === 'historyResult')
      && (await this.accounts.resolveCapabilities?.(event.accountId))?.connectionMode === 'EXTERNAL_MONITOR') return;
    if (event.type === 'batch' && event.startupSync === false) {
      const state = this.startupSync.get(processInstanceId);
      if (state?.binding === binding) state.active = false;
    }
    await this.bindingReady.get(processInstanceId);
    if (!this.isCurrentWorkerEvent(processInstanceId, event)) return;
    if (event.type === 'squareBatch') return this.handleSquareBatch(binding, event);
    // A live batch and a monitor receipt both wait for the recovery of the bind (the drain of the pending commands, then the heal of the unrouted
    // messages). The heal itself (`recovered` without a monitor receipt) must not wait for itself.
    if (binding.mode === 'ACTIVE_CONTROL' && (!recovered || recovered.monitorReceipt)) {
      const recovery = this.recoveryReady.get(processInstanceId) ?? this.drainPendingActions(binding);
      this.recoveryReady.set(processInstanceId, recovery);
      try { await recovery; } finally {
        if (this.recoveryReady.get(processInstanceId) === recovery) this.recoveryReady.delete(processInstanceId);
      }
      if (!this.isCurrentWorkerEvent(processInstanceId, event)) return;
    }
    if (event.type === 'login') {
      const account = await this.accounts.getAccount(event.accountId);
      const qrAttempt = this.qrAttempts.get(event.accountId);
      const pending = this.qrPendingSecrets.get(event.accountId);
      let accepted = false;
      if (!account?.ownMid || account.ownMid === event.ownMid) {
        accepted = await this.accounts.applyWorkerLogin(binding, event.ownMid, event.displayName, event.picturePath,
          async () => {
            if (qrAttempt?.workerInstanceId === processInstanceId && qrAttempt.loginAttemptId === event.loginAttemptId
              && pending?.workerInstanceId === processInstanceId && pending.loginAttemptId === event.loginAttemptId) {
              return this.secrets ? await this.secrets.saveRotation(event.accountId, processInstanceId, event.loginAttemptId, pending.secrets) : true;
            }
          }, qrAttempt?.kind === 'qr' && qrAttempt.workerInstanceId === processInstanceId && qrAttempt.loginAttemptId === event.loginAttemptId);
      }
      if (!accepted) {
        this.qrAttempts.delete(event.accountId);
        this.qrPendingSecrets.delete(event.accountId);
        if (qrAttempt?.workerInstanceId === processInstanceId && qrAttempt.loginAttemptId === event.loginAttemptId) {
          await this.secrets?.closeLogin(event.accountId, processInstanceId, event.loginAttemptId);
        }
        this.unbind(processInstanceId);
      } else {
        if (qrAttempt?.workerInstanceId === processInstanceId && qrAttempt.loginAttemptId === event.loginAttemptId) {
          this.qrAttempts.delete(event.accountId);
          this.qrPendingSecrets.delete(event.accountId);
        }
        const readiness = this.attachmentReadiness.get(processInstanceId);
        if (readiness?.accountId === binding.accountId && readiness.controlEpoch === binding.controlEpoch) readiness.authenticated = true;
      }
      return;
    }
    if (event.type === 'authInvalidated') {
      for (const [requestId, pending] of this.pendingLogouts) {
        if (pending.binding.accountId !== event.accountId || pending.binding.workerInstanceId !== event.workerInstanceId
          || pending.binding.controlEpoch !== event.controlEpoch) continue;
        clearTimeout(pending.timer);
        this.pendingLogouts.delete(requestId);
        pending.resolve({ ok: false, error: 'LINE_AUTH_INVALIDATED' });
      }
      const readiness = this.attachmentReadiness.get(processInstanceId);
      if (readiness?.accountId === binding.accountId && readiness.controlEpoch === binding.controlEpoch) {
        readiness.authenticated = false;
        readiness.ready = false;
      }
      this.transportHealth.set(processInstanceId, 'disconnected');
      this.enqueueComposedConnectionStatus(binding);
      return;
    }
    if (event.type === 'loginFailure') {
      const attempt = this.qrAttempts.get(event.accountId);
      if (attempt?.workerInstanceId !== processInstanceId || attempt.loginAttemptId !== event.loginAttemptId) return;
      this.qrAttempts.delete(event.accountId);
      this.qrPendingSecrets.delete(event.accountId);
      await this.secrets?.closeLogin(event.accountId, processInstanceId, event.loginAttemptId);
      // LINE rejected the stored session of a token login (HTTP 4xx). The composed status must be reauth_required, not degraded.
      const sessionRejected = attempt.kind === 'token' && event.code === 'LOGIN_FAILED' && isTokenLoginRejection(event);
      this.transportHealth.set(processInstanceId, sessionRejected ? 'suspended' : 'degraded');
      const readiness = this.attachmentReadiness.get(processInstanceId);
      if (readiness?.accountId === binding.accountId && readiness.controlEpoch === binding.controlEpoch) readiness.ready = false;
      this.enqueueComposedConnectionStatus(binding);
      return;
    }
    if (event.type === 'status') {
      const status = event.state === 'ready' ? 'connected' : event.state === 'PROTOCOL_UNVERIFIED' ? 'unverified'
        : event.state === 'degraded' ? (event.message === 'LINE_CONNECTION_SUSPENDED' ? 'suspended' : 'degraded') : 'disconnected';
      this.transportHealth.set(processInstanceId, status);
      this.enqueueComposedConnectionStatus(binding);
      const readiness = this.attachmentReadiness.get(processInstanceId);
      if (readiness?.accountId === binding.accountId && readiness.controlEpoch === binding.controlEpoch) {
        readiness.ready = event.state === 'ready' && readiness.authenticated;
        if (event.state === 'ready') readiness.protocolVerified = true;
        if (event.state === 'PROTOCOL_UNVERIFIED') readiness.protocolVerified = false;
        if (event.state === 'connecting' || event.state === 'disconnected' || event.state === 'stopped') {
          readiness.authenticated = false;
          readiness.protocolVerified = false;
        }
      }
      return;
    }
    if (event.type === 'catalogRefreshStatus') {
      this.catalogHealth.set(processInstanceId, event.state === 'degraded' ? 'degraded' : 'ready');
      this.enqueueComposedConnectionStatus(binding);
      return;
    }
    if (event.type === 'error') {
      // Operation failures are diagnostic events. The worker's status and
      // login lifecycle events remain authoritative for account readiness.
      return;
    }
    if (event.type === 'secretRotation') {
      const qrAttempt = this.qrAttempts.get(event.accountId);
      if (qrAttempt?.workerInstanceId === event.workerInstanceId && qrAttempt.loginAttemptId === event.loginAttemptId) {
        this.qrPendingSecrets.set(event.accountId, { workerInstanceId: event.workerInstanceId,
          loginAttemptId: event.loginAttemptId, secrets: structuredClone(event.secrets) });
      } else {
        await this.secrets?.saveRotation(event.accountId, event.workerInstanceId, event.loginAttemptId, event.secrets);
      }
      return;
    }
    if (event.type === 'conversationCatalog') {
      await this.messages.upsertConversationCatalog(event.accountId, event.conversations.map((conversation) => {
        const { picturePath, members, canAddMemberAsFriend, ...catalog } = conversation;
        return {
        ...catalog,
        ...(picturePath === undefined ? {} : { picturePath }),
        ...(canAddMemberAsFriend === undefined ? {} : { canAddMemberAsFriend }),
        members: members.map((member) => {
          const { picturePath: memberPicturePath, nickname, friend, ...memberData } = member;
          return { ...memberData, ...(nickname === undefined ? {} : { nickname }),
            ...(friend === undefined ? {} : { friend }),
            ...(memberPicturePath === undefined ? {} : { picturePath: memberPicturePath }) };
        }),
        title: conversation.title ?? '',
      }; }));
      return;
    }
    if (event.type === 'historyResult') {
      const attachmentIds: string[] = [];
      const changedMessageIds: string[] = [];
      for (const envelope of event.envelopes) {
        if (envelope.accountId !== binding.accountId || envelope.chatType !== event.chatType || envelope.chatId !== event.chatId) {
          throw new Error('History envelope source mismatch');
        }
        const historyEnvelope = sanitizeRoomControlEnvelope({ ...envelope, ingestion: { ...envelope.ingestion, source: 'history' as const } });
        const archived = sanitizeInbound(historyEnvelope).envelope;
        const result = await this.messages.ingestAndRoute(archived, { eligible: false });
        if (result.disposition === 'inserted' || result.messageChanged) changedMessageIds.push(archived.messageId);
        if (result.disposition === 'inserted' && this.attachments) {
          for (const descriptor of archived.attachments) {
            const item = await this.messages.getAttachmentBySource(
              { accountId: archived.accountId, chatType: archived.chatType, chatId: archived.chatId },
              archived.messageId, descriptor.id,
            );
            if (item) attachmentIds.push(item.attachmentId);
          }
        }
      }
      for (const attachmentId of attachmentIds) this.queueAttachmentDownload(attachmentId);
      return changedMessageIds;
    }
    if (event.type !== 'batch') return;
    const account = await this.accounts.getAccount(event.accountId);
    const prepared = event.envelopes.map((original) => {
      const ownMid = original.chatType === 'direct' || (original.accountId === binding.accountId && event.accountId === binding.accountId)
        ? account?.ownMid ?? null : null;
      const ingress = sanitizeInbound(sanitizeRoomControlEnvelope(original), account?.ownMid ? { ownMid: account.ownMid } : {});
      return { ...ingress, envelope: ingress.envelope,
        secretCandidate: original.accountId === binding.accountId && event.accountId === binding.accountId
          ? ingress.secretCandidate : null,
        ownMid, control: classifyRoomControl(ingress.envelope),
        ...(recovered && !recovered.monitorReceipt ? { sensitive: recovered.sensitive } : {}) };
    });
    const useIndependentIngest = typeof (this.messages as unknown as { ingestBatchSource?: unknown }).ingestBatchSource === 'function';
    if (useIndependentIngest && !recovered) await this.messages.prepareBatchConversations({ ...event, envelopes: prepared.map(({ envelope }) => envelope) });
    const sourceBatch = { ...event, envelopes: prepared.map(({ envelope }) => envelope) };
    if (!recovered?.monitorReceipt && (event.startupSync === true || (event.startupSync === undefined && this.isStartupSyncActive(binding)))) {
      const decisions: RoutingDecision[] = prepared.map(() => ({ eligible: false, action: 'ignore' }));
      let result: Awaited<ReturnType<MessageRepository['ingestBatchAndRoute']>>;
      if (useIndependentIngest && !recovered) {
        const stored = await this.messages.ingestBatchSource(sourceBatch,
          new Set(prepared.filter((item) => item.sensitive).map((item) => item.envelope.messageId)));
        const admitted = await this.messages.admitLiveBatch(sourceBatch, decisions);
        await this.messages.recordBatchRoutes(sourceBatch, admitted.routeDecisions, new Set());
        result = { ...stored, ...admitted };
      } else {
        result = await this.messages.ingestBatchAndRoute(sourceBatch, decisions);
      }
      if (result.readPositionsChanged > 0 && result.readPositionChanges?.length) {
        try { this.publishReadPositionChanges?.(result.readPositionChanges); } catch { /* UI refresh is best effort */ }
      }
      if (this.attachments) {
        const inserted = new Set(result.insertedMessageIds);
        for (const envelope of prepared.map(({ envelope }) => envelope).filter((entry) => inserted.has(entry.messageId))) {
          for (const descriptor of envelope.attachments) {
            const attachment = await this.messages.getAttachmentBySource(
              { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId },
              envelope.messageId, descriptor.id,
            );
            if (attachment) this.queueAttachmentDownload(attachment.attachmentId);
          }
        }
      }
      if (!recovered && account?.mode !== 'PAUSED') {
        const inserted = new Set(result.insertedMessageIds);
        this.notifyStartupTaskMessages(prepared.filter(({ envelope }) => inserted.has(envelope.messageId)));
        this.notifyStartupMissedTriggers(prepared.filter(({ envelope }) => inserted.has(envelope.messageId)), account?.ownMid ?? null);
      }
      await this.worker.send({ type: 'ackBatch', accountId: binding.accountId, workerInstanceId: binding.workerInstanceId,
        controlEpoch: binding.controlEpoch, batchId: event.batchId, cursorAfter: event.cursorAfter,
        ...(event.startupFinal === true ? { startupComplete: true } : {}) });
      return result.changedMessageIds;
    }
    const workspacePromise = this.workspaceAuthority.inspect();
    // A direct message, or a message that mentions the Agent or replies to someone, may get a chat job that answers a task target.
    // Its rules wake of the tasks is not part of the ingress commit: the code below sends it after the commit (after the chat job, or at once).
    const skipTaskCaptureIds = new Set<string>();
    if (this.taskChat && !recovered && account?.mode !== 'PAUSED') {
      for (const { envelope, ownMid, sensitive } of prepared) {
        if (envelope.ingestion.source === 'live' && !sensitive && ownMid !== null && envelope.senderId !== ownMid
          && (envelope.chatType === 'direct' || hasOwnMention(envelope, ownMid) || envelope.replyToMessageId !== null)) skipTaskCaptureIds.add(envelope.messageId);
      }
    }
    const sensitiveIds = new Set(prepared.filter((item) => item.sensitive).map((item) => item.envelope.messageId));
    const forwardTexts = new Map(prepared.map((item)=>[item.envelope.messageId,item.forwardText]));
    const storagePromise = useIndependentIngest && !recovered
      ? (skipTaskCaptureIds.size > 0
        ? this.messages.ingestBatchSource(sourceBatch, sensitiveIds, true, forwardTexts, skipTaskCaptureIds)
        : this.messages.ingestBatchSource(sourceBatch, sensitiveIds, true, forwardTexts))
      : null;
    const existingRoutesPromise = useIndependentIngest
      ? this.messages.existingLiveRoutes(sourceBatch)
      : Promise.resolve(new Set<string>());
    const ackPromise = storagePromise?.then(() => this.worker.send({ type: 'ackBatch', accountId: binding.accountId,
      workerInstanceId: binding.workerInstanceId, controlEpoch: binding.controlEpoch, batchId: event.batchId,
      cursorAfter: event.cursorAfter }));
    if (ackPromise) void ackPromise.catch(() => undefined);
    const administrative = new Set<string>();
    for (const { envelope, secretCandidate, ownMid } of prepared) {
      if (await this.classifyInbound?.(envelope, secretCandidate, ownMid)) administrative.add(envelope.messageId);
    }
    const existingRoutes = await existingRoutesPromise;
    const workspace = await workspacePromise;
    const actions: Array<{ key: ReplyConversationKey; decision: TriggerDecision }> = [];
    const decisions: RoutingDecision[] = [];
    const permissionTickets = new Map<object, PermissionTicket>();
    const extensionTickets = new Map<object, ExtensionTicket>();
    // The `/擴充` dialogues that this routing pass already ended; local to the pass, so a message that is not admitted changes no stored state.
    const extensionPass: ExtensionRoutingPass = new Set<string>();
    const freeDispatches = new Map<string, FreeDispatch>();
    const agentDispatches = new Map<string, AgentDispatch>();
      const quotaDispatches = new Set<string>();
      const versionDispatches = new Set<string>();
    const permissionHintDispatches = new Set<string>();
    const helpDispatches = new Set<string>();
    const unknownCommandDispatches = new Map<string, string>();
    const groupAdminHelpIds = new Set<string>();
    const primaryAdminMessageIds = new Set<string>();
    const noAutoReplyIds = new Set<string>();
    const taskJudgeIds = new Set<string>();
    // Messages of a task target that the chat job answers (the task wakes after the job), and direct messages without a chat job that wait for the end of the turn.
    const chatTaskById = new Map<string, TaskChatMatch[]>();
    const turnHeldById = new Map<string, TaskChatMatch[]>();
    // Messages that enter the conversation Session (with the provider of `/agent <provider> <text>`), and the commands that end the collecting of a Session.
    const sessionMessages = new Map<string, { providerOverride?: AgentProvider }>();
    const respondNowIds = new Set<string>();
    const folderDispatches = new Map<string, FolderCommand>();
    const extensionDispatches = new Map<string, ExtensionCommand>();
    const folderAdminCommandIds = new Set<string>();
    const personaAdminCommandIds = new Set<string>();
    const personaDispatches = new Map<string, PersonaCommand>();
    const rulesDispatches = new Map<string, RulesCommand>();
    const todoDispatches = new Map<string, TodoCommand>();
    const memoryDispatches = new Map<string, MemoryCommand>();
    const primaryAdminLookupFailedIds = new Set<string>();
    const quoteDispatches = new Map<string, { sessionKey: string; seq: number; label: string; closed: boolean }>();
    const acpBotDispatches = new Map<string, AcpBotRoute>();
    const contactSessionDispatches = new Map<string, { sessionKey: string }>();
    let monitorLiveFallback = false;
    for (const [preparedIndex, { envelope, ownMid, control, sensitive }] of prepared.entries()) {
      const key: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
      const conversation = await this.settings.getConversationAgent(key);
      const directAdmin = envelope.chatType === 'direct'
        ? await this.admins?.isPrimaryAdministrator(envelope.accountId, envelope.chatId, envelope.senderId) === true
        : false;
      const permissionTicket = this.permissionCommands?.classify(envelope, directAdmin === true) ?? null;
      if (permissionTicket) permissionTickets.set(envelope, permissionTicket);
      const routeCtx = await this.routeContext(envelope, ownMid, key, conversation, directAdmin,
        control.type === 'none' && envelope.ingestion.source === 'live' && envelope.senderId !== ownMid && !administrative.has(envelope.messageId));
      const { primaryAdmin, friendAuthorization, groupAdmin } = routeCtx;
      const primaryAdminLookupFailed = routeCtx.lookupFailed;
      if (primaryAdminLookupFailed) primaryAdminLookupFailedIds.add(envelope.messageId);
      // The `/擴充` dialogue considers only the Primary Admin (the strict `/folder` decision) in any chat type.
      // A message that `/權限` claims stays claimed by `/權限` and ends an open `/擴充` dialogue of the chat: the newest dialogue owns the numbers.
      const extensionTicket = permissionTicketClaimed(permissionTicket) ? this.extensionCommands?.clearTicket(envelope, routeCtx.dialogueAdmin, extensionPass) ?? null
        : primaryAdminLookupFailed || control.type !== 'none' || sensitive || administrative.has(envelope.messageId) ? null
        : this.extensionCommands?.classify(envelope, routeCtx.dialogueAdmin, extensionPass) ?? null;
      if (extensionTicket) extensionTickets.set(envelope, extensionTicket);
      // A message that the `/權限` or the `/擴充` dialogue claims gets no route, no Agent job and no auto-reply.
      const permissionClaimed = permissionTicketClaimed(permissionTicket) || extensionTicketClaimed(extensionTicket);
      const routedTrigger = permissionClaimed || primaryAdminLookupFailed ? { type: 'ignore' as const }
        : routeTrigger(envelope, await routeCtx.triggerContext());
      // Free mode with the audience `whitelist`: a sender outside the whitelist is not added to the batch; the route is `ignore`, as with free mode off.
      const routedBase = routedTrigger.type === 'free_message' && !await routeCtx.freeSenderAllowed() ? { type: 'ignore' as const } : routedTrigger;
      // Conversation Session (design 12-b). A live message of a direct chat enters the Session when the Agent serves the sender: a prompt
      // (`routedBase` is `prompt`: the Primary Admin or a sender with a friend grant), or any message that is not text from such a sender
      // (`senderIsPrimaryAdmin` of the trigger context has the same meaning for both). The checks that need later results (task owner, external
      // session) are added where the decision is made. Closed routes and messages of the account itself never enter. A live message that missed its
      // routing (the restart heal, an external monitor receipt) enters by the same rules; a history message (source is not live) never enters.
      // A recovered message whose receipt is not current has a closed route (`routeIsClosed`), so it never enters either.
      const sessionBase = this.conversation !== undefined && envelope.chatType === 'direct' && envelope.ingestion.source === 'live'
        && ownMid !== null && envelope.senderId !== ownMid && control.type === 'none' && !sensitive && !administrative.has(envelope.messageId)
        && !permissionClaimed && !primaryAdminLookupFailed && !existingRoutes.has(envelope.messageId);
      // One workspace rule for every message kind: without an available workspace no message enters the Session. A text message then takes the
      // ingest path (a failed job with INVALID_WORKSPACE), any other message the ignore path. The end-of-collecting of a command (`respondNow`)
      // does not depend on the workspace: a Session that already exists still ends its collecting.
      const sessionCandidate = sessionBase && workspace.status === 'available' && envelope.kind !== 'event'
        && (routedBase.type === 'prompt'
          || (routedBase.type === 'ignore' && envelope.kind !== 'text' && (await routeCtx.triggerContext()).senderIsPrimaryAdmin));
      // A live message that matches the message trigger of an open Agent task belongs to that task: no chat Agent job, no auto-reply.
      // The Primary Admin in the direct chat, command routes and a failed check keep the current route. A free-mode message is checked too.
      let taskOwned = false;
      // A direct message, or a message that mentions the Agent, of a person that an open task watches (by the rules) goes to the chat job.
      // The prompt gets the task block, and the task wakes after the job. A direct file or image of such a person waits for the end of the turn.
      let chatTaskContext = '';
      if (this.taskChat && skipTaskCaptureIds.has(envelope.messageId) && directAdmin !== true && control.type === 'none'
        && !administrative.has(envelope.messageId) && !permissionClaimed && !primaryAdminLookupFailed) {
        const probe: TaskTriggerProbe = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId, senderId: envelope.senderId,
          mentionIds: envelope.mentionIds, replyToMessageId: envelope.replyToMessageId, text: envelope.text ?? '', messageId: envelope.messageId, kind: envelope.kind };
        if (routedBase.type === 'prompt') {
          const matches = await this.taskChat.match(probe);
          if (matches.length > 0) { chatTaskById.set(envelope.messageId, matches); chatTaskContext = await this.taskChat.context(matches); }
        } else if ((sessionCandidate || this.directTurnGate) && envelope.chatType === 'direct' && routedBase.type === 'ignore' && envelope.kind !== 'text') {
          const triggerContext = await routeCtx.triggerContext();
          // The old turn gate held a message only when the chat switch was on; a Session message needs only that the Agent serves the sender.
          if (sessionCandidate || (triggerContext.agentEnabled && triggerContext.senderIsPrimaryAdmin)) {
            const matches = await this.taskChat.match(probe);
            if (matches.length > 0) turnHeldById.set(envelope.messageId, matches);
          }
        }
      }
      // In a direct chat a prompt always goes to the chat job; a task never takes it over.
      const directPrompt = envelope.chatType === 'direct' && routedBase.type === 'prompt' && this.taskChat !== undefined;
      if (this.matchesTaskTrigger && !directPrompt && !chatTaskById.has(envelope.messageId) && !turnHeldById.has(envelope.messageId)
        && envelope.ingestion.source === 'live' && envelope.senderId !== ownMid && directAdmin !== true
        && control.type === 'none' && !sensitive && !administrative.has(envelope.messageId) && !permissionClaimed
        && (routedBase.type === 'prompt' || routedBase.type === 'free_message' || (routedBase.type === 'ignore' && ownMentionBody(envelope, ownMid) !== null))) {
        try {
          taskOwned = await this.matchesTaskTrigger({ accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId, senderId: envelope.senderId,
            mentionIds: envelope.mentionIds, replyToMessageId: envelope.replyToMessageId, text: envelope.text ?? '',
            messageId: envelope.messageId, kind: envelope.kind });
        } catch { /* Keep the current route; the check never blocks ingest. */ }
      }
      // The messages that the post-commit task callback may judge: the same exclusions as the probe, without the routing condition.
      if (envelope.ingestion.source === 'live' && envelope.senderId !== ownMid && directAdmin !== true && control.type === 'none' && !sensitive
        && !administrative.has(envelope.messageId) && !permissionClaimed && !chatTaskById.has(envelope.messageId) && !turnHeldById.has(envelope.messageId)) taskJudgeIds.add(envelope.messageId);
      // A lone Agent mention calls the Agent with the recent messages of the chat; the batch messages before it are not stored yet.
      const routedPrompt: TriggerDecision = taskOwned ? { type: 'ignore' }
        : routedBase.type === 'prompt' && routedBase.mentionOnly
        && !existingRoutes.has(envelope.messageId) && control.type === 'none' && !administrative.has(envelope.messageId) && !sensitive
        ? { ...routedBase, prompt: await composeMentionOnlyPrompt(() => this.loadMentionContext(envelope,
          prepared.slice(0, preparedIndex).filter((item) => item.control.type === 'none' && !item.sensitive && !administrative.has(item.envelope.messageId)))) }
        : routedBase;
      // The task block (data) follows the prompt of a chat job for a task target.
      const routed: TriggerDecision = routedPrompt.type === 'prompt' && chatTaskContext !== ''
        ? { ...routedPrompt, prompt: `${routedPrompt.prompt}\n\n${chatTaskContext}` } : routedPrompt;
      if (!['prompt','ignore','stop','new','status'].includes(routed.type)) monitorLiveFallback=true;
      // Free-mode decisions are applied after ingestion; for storage and admission they are plain ignored messages.
      const freeDispatch: FreeDispatch | null = !this.freeMode ? null : routed.type === 'free' || routed.type === 'free_range' ? { command: routed }
        : routed.type === 'free_message' ? { message: true } : null;
      if (primaryAdmin === true || groupAdmin) primaryAdminMessageIds.add(envelope.messageId);
      if (groupAdmin && routed.type === 'help') groupAdminHelpIds.add(envelope.messageId);
      // The auto-reply answers only a sender that the Agent does not serve in any other way.
      if (taskOwned || turnHeldById.has(envelope.messageId) || primaryAdmin === true || friendAuthorization !== null || routed.type !== 'ignore'
        || permissionClaimed) noAutoReplyIds.add(envelope.messageId);
      const agentDispatch = routed.type === 'agent_provider' || routed.type === 'agent_usage' || routed.type === 'agent_model' ? routed : null;
      if (routed.type === 'agent_quota') quotaDispatches.add(envelope.messageId);
      if (routed.type === 'app_version' && !permissionClaimed && control.type === 'none' && !sensitive) versionDispatches.add(envelope.messageId);
      const todoRouted = routed.type === 'todo_list' || routed.type === 'todo_set' || routed.type === 'todo_usage' ? routed : null;
      if (todoRouted && this.todoCommands && !permissionClaimed && control.type === 'none' && !sensitive) todoDispatches.set(envelope.messageId, todoRouted);
      if (routed.type === 'permission_hint' && !permissionClaimed && control.type === 'none' && !sensitive) permissionHintDispatches.add(envelope.messageId);
      if (routed.type === 'help' && !permissionClaimed && control.type === 'none' && !sensitive) helpDispatches.add(envelope.messageId);
      if (routed.type === 'unknown_command' && !permissionClaimed && control.type === 'none' && !sensitive) unknownCommandDispatches.set(envelope.messageId, routed.command);
      const memoryRouted = routed.type === 'memory_list' || routed.type === 'memory_archive' || routed.type === 'memory_usage' ? routed : null;
      if (memoryRouted && this.agents.memoryCommand && !permissionClaimed && control.type === 'none' && !sensitive) memoryDispatches.set(envelope.messageId, memoryRouted);
      const routedDecision: Exclude<TriggerDecision, FreeCommand | FolderCommand | ExtensionCommand | PersonaCommand | RulesCommand | TodoCommand | MemoryCommand | { type: 'free_message' } | AgentDispatch> = routed.type === 'memory_list' || routed.type === 'memory_archive' || routed.type === 'memory_usage' || routed.type === 'todo_list' || routed.type === 'todo_set' || routed.type === 'todo_usage' || routed.type === 'free' || routed.type === 'free_range' || routed.type === 'folder' || routed.type === 'extension'
        || routed.type === 'persona' || routed.type === 'rules' || routed.type === 'free_message' || routed.type === 'agent_provider' || routed.type === 'agent_usage' || routed.type === 'agent_model'
        || routed.type === 'agent_quota' || routed.type === 'app_version' || routed.type === 'permission_hint' || routed.type === 'help' || routed.type === 'unknown_command' ? { type: 'ignore' } : routed;
      const authorization = grantAuthorization(primaryAdmin, friendAuthorization);
      const routeIsClosed = existingRoutes.has(envelope.messageId) || (recovered && !recovered.receiptCurrent);
      // The two ownership lookups below also run for a recovered live message (the restart heal, a monitor receipt): a message that an external
      // session owns never enters the Conversation Session. The no-replay rule stays: the dispatch effects (the quote notice, the forward to the
      // session) run only for messages in `admitted`, which a heal of the restart never has, so an owned recovered message is stored as ignored.
      // A live message of the Primary Admin in the direct chat that quotes a message sent for an external session
      // (docs/design/external-session-reply.md). Commands win: only a plain prompt (or a non-text message) is a candidate.
      // An open session gets the message and no Agent job. A closed session leaves the normal Agent route and gets a notice.
      // A failed ownership lookup fails closed (for a live, a recovered and a monitor-receipt message alike): the message gets no route, no Session
      // entry and no job, and no effect runs for it. It stays unrouted, so the next heal at a bind (or the next monitor receipt) asks again.
      let ownerLookupFailed = false;
      let quotedSession: { sessionKey: string; seq: number; label: string; closed: boolean } | null = null;
      if (this.externalSessions && envelope.chatType === 'direct' && directAdmin === true && !routeIsClosed
        && envelope.ingestion.source === 'live' && envelope.replyToMessageId !== null && envelope.senderId !== ownMid
        && control.type === 'none' && !sensitive && !permissionClaimed && !administrative.has(envelope.messageId)
        && (routed.type === 'prompt' || (routed.type === 'ignore' && envelope.kind !== 'text'))) {
        try { quotedSession = await this.externalSessions.findQuoted(envelope.accountId, envelope.replyToMessageId); }
        catch (error) { this.reportFailure('persist', error); ownerLookupFailed = true; primaryAdminLookupFailedIds.add(envelope.messageId); }
        // A closed session keeps the Agent route, which exists only for a prompt.
        if (quotedSession?.closed && routed.type !== 'prompt') quotedSession = null;
      }
      if (quotedSession) quoteDispatches.set(envelope.messageId, quotedSession);
      // A live message of the Primary Admin in the direct chat that an ACP bot takes (docs/architecture/acp-bots.md): the answer to a tool
      // question, a quote of a bot message, `@名稱` or `/bot`. It comes after the external session quote and before the Agent job. The same
      // conditions as the session quote apply; a message that an open session owns is not a candidate. The bot gets the message and the Agent no job.
      // A failed lookup fails closed like the ownership lookup of the session.
      let acpBotRoute: AcpBotRoute | null = null;
      if (this.acpBots && envelope.chatType === 'direct' && directAdmin === true && !routeIsClosed
        && envelope.ingestion.source === 'live' && envelope.senderId !== ownMid
        && control.type === 'none' && !sensitive && !permissionClaimed && !administrative.has(envelope.messageId)
        && !(quotedSession && !quotedSession.closed)
        && (routed.type === 'prompt' || (routed.type === 'ignore' && envelope.kind !== 'text' && envelope.replyToMessageId !== null))) {
        try {
          acpBotRoute = await this.acpBots.route({ accountId: envelope.accountId, text: envelope.kind === 'text' ? envelope.text : null,
            replyToMessageId: envelope.replyToMessageId, hasAttachments: envelope.attachments.length > 0 });
        } catch (error) { this.reportFailure('persist', error); ownerLookupFailed = true; primaryAdminLookupFailedIds.add(envelope.messageId); }
      }
      if (acpBotRoute) { acpBotDispatches.set(envelope.messageId, acpBotRoute); noAutoReplyIds.add(envelope.messageId); }
      // A live message of a contact (not the Primary Admin, not the account itself) in a direct chat that has an open watch of an
      // external session (docs/design/external-session-contact-reply.md). Commands win. The session gets the message; no Agent job,
      // no auto-reply. A chat without an open watch keeps its route.
      let contactSession: { sessionKey: string } | null = null;
      if (this.externalSessions && envelope.chatType === 'direct' && directAdmin !== true && !routeIsClosed
        && envelope.ingestion.source === 'live' && envelope.senderId !== ownMid && ownMid !== null
        && control.type === 'none' && !sensitive && !permissionClaimed && !administrative.has(envelope.messageId)
        && (routed.type === 'prompt' || routed.type === 'ignore')) {
        try {
          contactSession = await this.externalSessions.findContactSession({ accountId: envelope.accountId, chatId: envelope.chatId,
            quotedMessageId: envelope.replyToMessageId });
        } catch (error) { this.reportFailure('persist', error); ownerLookupFailed = true; primaryAdminLookupFailedIds.add(envelope.messageId); }
      }
      if (contactSession) { contactSessionDispatches.set(envelope.messageId, contactSession); noAutoReplyIds.add(envelope.messageId); }
      const decision: typeof routedDecision = (quotedSession && !quotedSession.closed) || contactSession || acpBotRoute ? { type: 'ignore' } : routedDecision;
      // The Session takes the message when no other owner has it: not an open external session, not a contact session, not an ACP bot, not a task target.
      const enteringSession = sessionCandidate && !taskOwned && !routeIsClosed && !ownerLookupFailed && !(quotedSession && !quotedSession.closed) && !contactSession && !acpBotRoute;
      if (enteringSession) {
        const providerOverride = envelope.kind === 'text' ? parseAgentPromptPrefix(envelope.text ?? '')?.provider : undefined;
        sessionMessages.set(envelope.messageId, providerOverride ? { providerOverride } : {});
      }
      // A command of a served sender in a direct chat ends the collecting of the Session before it runs (`/stop` and `/new` have their own calls).
      if (this.conversation !== undefined && sessionBase && !routeIsClosed && !['ignore', 'prompt', 'stop', 'new', 'free_message'].includes(routed.type)) {
        respondNowIds.add(envelope.messageId);
      }
      // `/folder` is applied after ingestion like free mode; for storage and admission it is a plain ignored message.
      if (routed.type === 'folder') folderAdminCommandIds.add(envelope.messageId);
      if (routed.type === 'folder' && this.projectFolders && !routeIsClosed && !permissionClaimed && control.type === 'none'
        && !administrative.has(envelope.messageId) && !sensitive) folderDispatches.set(envelope.messageId, routed);
      // `/擴充` is handled like `/folder`: it shares the admin-command id set, so it never reaches auto-reply or the Agent.
      if (routed.type === 'extension') folderAdminCommandIds.add(envelope.messageId);
      if (routed.type === 'extension' && this.extensionCommands && !routeIsClosed && !permissionClaimed && control.type === 'none'
        && !administrative.has(envelope.messageId) && !sensitive) extensionDispatches.set(envelope.messageId, routed);
      // `/persona` is applied after ingestion like `/agent`; for storage and admission it is a plain ignored message.
      if (routed.type === 'persona') personaAdminCommandIds.add(envelope.messageId);
      if (routed.type === 'persona' && !routeIsClosed && !permissionClaimed && control.type === 'none'
        && !administrative.has(envelope.messageId) && !sensitive) personaDispatches.set(envelope.messageId, routed);
      // `/rules` is handled like `/persona`: it shares the admin-command id set, so it never reaches auto-reply or the Agent.
      if (routed.type === 'rules') personaAdminCommandIds.add(envelope.messageId);
      if (routed.type === 'rules' && this.chatRules && !routeIsClosed && !permissionClaimed && control.type === 'none'
        && !administrative.has(envelope.messageId) && !sensitive) rulesDispatches.set(envelope.messageId, routed);
      actions.push({ key, decision: routeIsClosed ? { type: 'ignore' } : decision });
      if (freeDispatch && !routeIsClosed && !permissionClaimed && control.type === 'none' && !administrative.has(envelope.messageId) && !sensitive) {
        freeDispatches.set(envelope.messageId, freeDispatch);
      }
      if (agentDispatch && !routeIsClosed && !permissionClaimed && control.type === 'none' && !administrative.has(envelope.messageId) && !sensitive) {
        agentDispatches.set(envelope.messageId, agentDispatch);
      }
      const primaryAdminAdmission = envelope.chatType !== 'direct' && primaryAdmin && decision.type !== 'ignore'
        ? { primaryAdminSenderId: envelope.senderId } : {};
      if (existingRoutes.has(envelope.messageId) || (recovered && !recovered.receiptCurrent)
        || permissionClaimed || control.type !== 'none' || administrative.has(envelope.messageId) || sensitive) {
        decisions.push({ eligible: false, action: 'ignore' });
      }
      // The ownership lookup failed: no route and no job (the heal asks again later).
      else if (ownerLookupFailed) decisions.push({ eligible: false, action: 'unrouted' });
      // A Session message gets no job here: the Session makes one job for the whole Turn when the person finished the turn.
      else if (enteringSession) decisions.push({ eligible: false, action: 'session' });
      else if (decision.type !== 'prompt') decisions.push({ eligible: false, action: decision.type, ...primaryAdminAdmission });
      else decisions.push(promptDecision(workspace, { provider: decision.provider, prompt: decision.prompt, authorization, providerPinned: decision.providerPinned,
        primaryAdminSenderId: 'primaryAdminSenderId' in primaryAdminAdmission ? primaryAdminAdmission.primaryAdminSenderId : undefined }));
    }
    // Configuration/dialogue effects retain their existing live receiver. Do not close their canonical route.
    if (recovered?.monitorReceipt && ((!existingRoutes.size && decisions.every((decision)=>!decision.eligible && !('workspaceFailure' in decision) && decision.action==='ignore'))
      || monitorLiveFallback || primaryAdminLookupFailedIds.size || permissionTickets.size || extensionTickets.size || freeDispatches.size || folderDispatches.size || extensionDispatches.size
      || personaDispatches.size || rulesDispatches.size || agentDispatches.size || quotaDispatches.size || versionDispatches.size || todoDispatches.size || memoryDispatches.size || administrative.size
      || prepared.some(({ control, sensitive }) => control.type !== 'none' || sensitive))) return [];
    const admissionPromise = useIndependentIngest
      ? this.messages.admitLiveBatch(sourceBatch, decisions, recovered?.monitorReceipt)
      : null;
    if (admissionPromise) void admissionPromise.catch(() => undefined);
    // Auto-replies are an independent automation branch. Start the bounded effect
    // from the inbound routing decision, without waiting for canonical storage.
    if (useIndependentIngest && !recovered?.monitorReceipt && this.roomControl?.respond) {
      for (const [index, { envelope, ownMid, control, sensitive }] of prepared.entries()) {
        const decision = decisions[index]!;
        const promptAdmitted = decision.eligible || 'workspaceFailure' in decision;
        const primaryAdminAction = Boolean('action' in decision && decision.action !== 'ignore'
          && 'primaryAdminSenderId' in decision && decision.primaryAdminSenderId);
        if (envelope.ingestion.source !== 'live' || control.type !== 'none'
          || (recovered && !recovered.receiptCurrent) || existingRoutes.has(envelope.messageId)
          || administrative.has(envelope.messageId) || sensitive || primaryAdminAction || promptAdmitted
          || primaryAdminLookupFailedIds.has(envelope.messageId) || agentDispatches.has(envelope.messageId)
          || noAutoReplyIds.has(envelope.messageId)
          || (isFreeCommandText(envelope, ownMid) && primaryAdminMessageIds.has(envelope.messageId))
          || folderAdminCommandIds.has(envelope.messageId) || personaAdminCommandIds.has(envelope.messageId)) continue;
        const body = ownMentionBody(envelope, ownMid);
        if (body !== null) this.scheduleRoomEffect(() => this.roomControl?.respond?.(envelope, body));
      }
    }
    type StoredBatch = Awaited<ReturnType<MessageRepository['ingestBatchSource']>>;
    type AdmittedBatch = Awaited<ReturnType<MessageRepository['admitLiveBatch']>>;
    let result: StoredBatch & Partial<Pick<AdmittedBatch, 'jobIds' | 'jobMessageIds' | 'jobStatuses'
      | 'primaryAdminActionMessageIds' | 'routeDecisions'>>;
    let admissionResult: Awaited<ReturnType<MessageRepository['admitLiveBatch']>> | null = null;
    if (useIndependentIngest && recovered) {
      const admittedBatch: AdmittedBatch = await admissionPromise!.catch((error: unknown) => {
        if (recovered.monitorReceipt) throw error;
        this.reportFailure('admission', error);
        return { jobIds: [], jobMessageIds: [], jobStatuses: [], primaryAdminActionMessageIds: [], routeDecisions: decisions };
      });
      try { await this.messages.recordBatchRoutes(sourceBatch, admittedBatch.routeDecisions,
        new Set(admittedBatch.jobStatuses.map((status) => status.sourceMessageId))); } catch (error) {
        if (recovered.monitorReceipt) throw error;
        this.reportFailure('persist', error);
      }
      admissionResult = admittedBatch;
      result = { inserted: 0, duplicate: 0,
        insertedMessageIds: recovered.monitorReceipt ? prepared.map(({ envelope }) => envelope.messageId).filter((id) => !existingRoutes.has(id)) : [], changedMessageIds: [],
        readPositionsChanged: 0, readPositionChanges: [], ...admittedBatch };
    } else if (useIndependentIngest) {
      try { result = await storagePromise!; }
      catch (error) { await admissionPromise?.catch(() => undefined); throw error; }
      await ackPromise;
      const committedAdmission: AdmittedBatch = await admissionPromise!.then((value) => value,
        (error: unknown) => { this.reportFailure('admission', error); return { jobIds: [], jobMessageIds: [], jobStatuses: [], primaryAdminActionMessageIds: [], routeDecisions: decisions }; });
      admissionResult = committedAdmission;
      try {
        await this.messages.recordBatchRoutes(sourceBatch, committedAdmission.routeDecisions,
          new Set(committedAdmission.jobStatuses.map((status) => status.sourceMessageId)));
      } catch (error) {
        // Route projection is best effort; source provenance remains available for replay.
        this.reportFailure('persist', error);
      }
      result = { ...result, ...committedAdmission };
    } else {
      result = await this.messages.ingestBatchAndRoute(sourceBatch, decisions);
      this.publishCommittedJobStatuses?.(result.jobStatuses);
    }
    if (admissionResult) this.publishCommittedJobStatuses?.(admissionResult.jobStatuses);
    // One refresh per affected conversation (deduplicated by the repository); a publish failure never blocks ingest or ACK.
    if (result.readPositionsChanged > 0 && result.readPositionChanges?.length) {
      try { this.publishReadPositionChanges?.(result.readPositionChanges); } catch { /* UI refresh is best effort */ }
    }
    const inserted = new Set(result.insertedMessageIds);
    const primaryAdminActions = new Set(result.primaryAdminActionMessageIds ?? []);
    const committedAgentActions = new Set(result.jobStatuses?.map((status) => status.sourceMessageId) ?? []);
    const consumed = new Set<string>();
    const admitted = prepared.filter(({ envelope }) => {
      if (!inserted.has(envelope.messageId) || consumed.has(envelope.messageId)) return false;
      consumed.add(envelope.messageId);
      return envelope.accountId === binding.accountId && envelope.ingestion.source === 'live';
    });
    for (const { envelope, secretCandidate, ownMid } of recovered?.monitorReceipt ? [] : admitted) {
      if (!this.isCurrentWorkerEvent(processInstanceId, event)) break;
      if (primaryAdminLookupFailedIds.has(envelope.messageId)) continue;
      if (await this.onInboundEnvelope?.(envelope, secretCandidate, ownMid, binding)) administrative.add(envelope.messageId);
    }
    if (!recovered && account?.mode !== 'PAUSED') {
      for (const { envelope } of admitted) {
        if (taskJudgeIds.has(envelope.messageId) && !administrative.has(envelope.messageId) && !primaryAdminLookupFailedIds.has(envelope.messageId)) this.notifyTaskMessageStored(envelope);
      }
    }
    const queued = new Set(result.jobMessageIds);
    // The route that was recorded for each message (the admission may replace the requested decision). A Session message has the action `session`.
    const finalRoutes = result.routeDecisions ?? decisions;
    const routeActionAt = (index: number): string | undefined => {
      const route = finalRoutes[index];
      return route !== undefined && 'action' in route ? route.action : undefined;
    };
    const sessionRouted = new Set<string>();
    for (const [index, { envelope }] of prepared.entries()) {
      if (sessionMessages.has(envelope.messageId) && routeActionAt(index) === 'session' && envelope.accountId === binding.accountId) sessionRouted.add(envelope.messageId);
    }
    const attachmentIds: string[] = [];
    // An attachment of a message that this worker ingested as live downloads at once. Any other source keeps the normal pacing.
    const liveAttachmentIds = new Set<string>();
    if (this.attachments && !recovered?.monitorReceipt) {
      for (const envelope of prepared.map(({ envelope }) => envelope).filter((envelope) => inserted.has(envelope.messageId))) {
        for (const descriptor of envelope.attachments) {
          const attachment = await this.messages.getAttachmentBySource(
            { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId },
            envelope.messageId, descriptor.id,
          );
          if (attachment) {
            attachmentIds.push(attachment.attachmentId);
            if (!recovered && envelope.accountId === binding.accountId && envelope.ingestion.source === 'live') liveAttachmentIds.add(attachment.attachmentId);
          }
        }
      }
    }
    // The wake of the tasks for the messages whose ingress capture was skipped. A chat job that waits in the queue answers the message first;
    // any other message wakes the tasks by the rules now (rules mode).
    if (this.taskChat && skipTaskCaptureIds.size > 0) {
      for (const { envelope } of admitted) {
        if (!skipTaskCaptureIds.has(envelope.messageId)) continue;
        const source = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId, messageId: envelope.messageId };
        const chatMatches = chatTaskById.get(envelope.messageId);
        const heldMatches = turnHeldById.get(envelope.messageId);
        // The tasks of a Session message wake after the job of its Turn (the conversation service calls the task link when the job is queued).
        if (sessionRouted.has(envelope.messageId) && (chatMatches || heldMatches)) continue;
        if (chatMatches && queued.has(envelope.messageId)) this.taskChat.expectJob(source, chatMatches);
        else if (heldMatches) this.taskChat.holdForTurn(source, heldMatches);
        else this.taskChat.wakeByRules(source);
      }
    }
    const admittedIds = new Set(admitted.map(({ envelope }) => envelope.messageId));
    for (const [index, action] of actions.entries()) {
      const { envelope, ownMid } = prepared[index]!;
      const messageId = envelope.messageId;
      // The conversation Session first: a message goes to `receive`; a command ends the collecting before it runs. The calls run in batch
      // order, so a command sees every earlier message of the batch.
      if (this.conversation && envelope.chatType === 'direct') {
        await this.feedConversation(this.conversation, envelope, {
          session: sessionRouted.has(messageId) ? sessionMessages.get(messageId) ?? {} : null, respondNow: respondNowIds.has(messageId) });
      }
      if (this.directTurnGate && envelope.chatType === 'direct' && envelope.senderId !== ownMid && !recovered && !sessionRouted.has(messageId)
        && (queued.has(messageId) || (turnHeldById.has(messageId) && admittedIds.has(messageId)))) {
        // A slash command is never held: the hold of the chat ends and the job starts.
        if ((envelope.text ?? '').trim().startsWith('/')) { this.directTurnGate.flush(action.key); if (queued.has(messageId)) this.agents.kick(action.key); }
        else this.directTurnGate.submit(action.key, { messageId, kind: envelope.kind, hasJob: queued.has(messageId) });
      } else if (queued.has(messageId)) this.agents.kick(action.key);
      await this.applyPendingAction(binding, action.key, messageId);
    }
    if (!useIndependentIngest && !recovered?.monitorReceipt) {
      // Keep the legacy path for narrow service test doubles; production ACK is issued from storagePromise above.
      await this.worker.send({ type: 'ackBatch', accountId: binding.accountId, workerInstanceId: binding.workerInstanceId,
        controlEpoch: binding.controlEpoch, batchId: event.batchId, cursorAfter: event.cursorAfter });
    }
    // Only admitted (newly inserted) messages advance the /權限 dialogue, in batch order; duplicates and
    // failed ingestion never reach enqueue(), so a replay leaves the pending state untouched. enqueue() is
    // synchronous and bounded; replies go through the shared transport and never hold ingest or ack.
    for (const { envelope } of admitted) {
      const ticket = permissionTickets.get(envelope);
      if (ticket && this.bindings.get(binding.workerInstanceId) === binding) this.permissionCommands?.enqueue(envelope, ticket);
    }
    for (const { envelope } of admitted) {
      const dispatch = freeDispatches.get(envelope.messageId);
      if (!dispatch || !this.freeMode || primaryAdminLookupFailedIds.has(envelope.messageId)
        || this.bindings.get(binding.workerInstanceId) !== binding) continue;
      const freeKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId } as ReplyConversationKey & { chatType: 'group' | 'room' };
      if ('command' in dispatch) this.scheduleRoomEffect(() => this.freeMode?.handleCommand(freeKey, envelope.senderId, dispatch.command, envelope.messageId));
      else this.freeMode.addMessage(envelope);
    }
    for (const { envelope } of admitted) {
      const folder = folderDispatches.get(envelope.messageId);
      if (!folder || !this.projectFolders || primaryAdminLookupFailedIds.has(envelope.messageId)
        || this.bindings.get(binding.workerInstanceId) !== binding) continue;
      const folderKey: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
      this.scheduleRoomEffect(() => this.projectFolders?.handleCommand(folderKey, envelope.senderId, folder));
    }
    // `/擴充` commands and dialogue tickets of admitted messages enter one per-chat queue in batch order.
    for (const { envelope } of admitted) {
      const ticket = extensionTickets.get(envelope);
      if (ticket && this.bindings.get(binding.workerInstanceId) === binding) this.extensionCommands?.enqueue(envelope, ticket);
      const extension = extensionDispatches.get(envelope.messageId);
      if (!extension || !this.extensionCommands || primaryAdminLookupFailedIds.has(envelope.messageId)
        || this.bindings.get(binding.workerInstanceId) !== binding) continue;
      const extensionKey: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
      this.scheduleRoomEffect(() => this.extensionCommands?.handleCommand(extensionKey, envelope.senderId, extension));
    }
    for (const { envelope } of admitted) {
      const persona = personaDispatches.get(envelope.messageId);
      if (!persona || primaryAdminLookupFailedIds.has(envelope.messageId) || this.bindings.get(binding.workerInstanceId) !== binding) continue;
      const personaKey: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
      this.scheduleRoomEffect(() => this.applyPersonaCommand(binding, personaKey, envelope.messageId, persona));
    }
    for (const { envelope } of admitted) {
      const rules = rulesDispatches.get(envelope.messageId);
      if (!rules || primaryAdminLookupFailedIds.has(envelope.messageId) || this.bindings.get(binding.workerInstanceId) !== binding) continue;
      const rulesKey: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
      this.scheduleRoomEffect(() => this.applyRulesCommand(binding, rulesKey, envelope.messageId, rules));
    }
    for (const { envelope } of admitted) {
      const dispatch = agentDispatches.get(envelope.messageId);
      if (!dispatch || primaryAdminLookupFailedIds.has(envelope.messageId) || this.bindings.get(binding.workerInstanceId) !== binding) continue;
      const agentKey: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
      this.scheduleRoomEffect(() => this.applyAgentCommand(binding, agentKey, envelope.messageId, envelope.senderId, dispatch));
    }
    for (const { envelope } of admitted) {
      if (!quotaDispatches.has(envelope.messageId) || primaryAdminLookupFailedIds.has(envelope.messageId)
        || this.bindings.get(binding.workerInstanceId) !== binding) continue;
      const quotaKey: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
      this.scheduleRoomEffect(() => this.applyQuotaCommand(binding, quotaKey, envelope.messageId));
    }
    for (const { envelope } of admitted) {
      if (!versionDispatches.has(envelope.messageId) || !this.appVersion || administrative.has(envelope.messageId)
        || primaryAdminLookupFailedIds.has(envelope.messageId) || this.bindings.get(binding.workerInstanceId) !== binding) continue;
      const versionKey: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
      const version = this.appVersion;
      this.scheduleRoomEffect(() => this.sendChatText(binding, versionKey, linePrompt(this.locale, 'appVersion', { version }), envelope.messageId));
    }
    for (const { envelope } of admitted) {
      const todoCommand = todoDispatches.get(envelope.messageId);
      if (!todoCommand || administrative.has(envelope.messageId)
        || primaryAdminLookupFailedIds.has(envelope.messageId) || this.bindings.get(binding.workerInstanceId) !== binding) continue;
      const todoKey: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
      this.scheduleRoomEffect(() => this.applyTodoCommand(binding, todoKey, envelope.messageId, todoCommand));
    }
    for (const { envelope } of admitted) {
      const memoryCommand = memoryDispatches.get(envelope.messageId);
      if (!memoryCommand || administrative.has(envelope.messageId)
        || primaryAdminLookupFailedIds.has(envelope.messageId) || this.bindings.get(binding.workerInstanceId) !== binding) continue;
      const memoryKey: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
      this.scheduleRoomEffect(() => this.applyMemoryCommand(binding, memoryKey, envelope.senderId, envelope.messageId, memoryCommand));
    }
    for (const { envelope } of admitted) {
      if (!permissionHintDispatches.has(envelope.messageId) || administrative.has(envelope.messageId)
        || primaryAdminLookupFailedIds.has(envelope.messageId) || this.bindings.get(binding.workerInstanceId) !== binding) continue;
      const hintKey: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
      this.scheduleRoomEffect(() => this.sendChatText(binding, hintKey, linePrompt(this.locale, 'permissionGroupHint'), envelope.messageId));
    }
    for (const { envelope } of admitted) {
      if (!helpDispatches.has(envelope.messageId) || administrative.has(envelope.messageId)
        || primaryAdminLookupFailedIds.has(envelope.messageId) || this.bindings.get(binding.workerInstanceId) !== binding) continue;
      const helpKey: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
      this.scheduleRoomEffect(() => this.sendChatText(binding, helpKey, lineHelpText(this.locale,
        groupAdminHelpIds.has(envelope.messageId) ? 'group_admin' : 'primary_admin'), envelope.messageId));
    }
    for (const { envelope } of admitted) {
      const unknownCommand = unknownCommandDispatches.get(envelope.messageId);
      if (unknownCommand === undefined || administrative.has(envelope.messageId)
        || primaryAdminLookupFailedIds.has(envelope.messageId) || this.bindings.get(binding.workerInstanceId) !== binding) continue;
      const unknownKey: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
      this.scheduleRoomEffect(() => this.sendChatText(binding, unknownKey, linePrompt(this.locale, 'unknownCommand', { command: unknownCommand }), envelope.messageId));
    }
    for (const { envelope } of admitted) {
      const quote = quoteDispatches.get(envelope.messageId);
      if (!quote || this.bindings.get(binding.workerInstanceId) !== binding) continue;
      this.scheduleRoomEffect(() => this.applyExternalSessionQuote(envelope, quote));
    }
    for (const { envelope } of admitted) {
      const botRoute = acpBotDispatches.get(envelope.messageId);
      if (!botRoute || this.bindings.get(binding.workerInstanceId) !== binding) continue;
      this.enqueueAcpBotRoute(envelope.accountId, () => this.applyAcpBotRoute(envelope, botRoute));
    }
    for (const { envelope } of admitted) {
      const contactSession = contactSessionDispatches.get(envelope.messageId);
      if (!contactSession || this.bindings.get(binding.workerInstanceId) !== binding) continue;
      this.scheduleRoomEffect(() => this.applyExternalSessionContactReply(envelope, contactSession));
    }
    for (const attachmentId of attachmentIds) this.queueAttachmentDownload(attachmentId, liveAttachmentIds.has(attachmentId));
    for (const { control, envelope, ownMid } of admitted) {
      if (primaryAdminLookupFailedIds.has(envelope.messageId)) continue;
      if (!useIndependentIngest && control.type === 'none' && !administrative.has(envelope.messageId)
        && !primaryAdminActions.has(envelope.messageId) && !committedAgentActions.has(envelope.messageId)
        && !agentDispatches.has(envelope.messageId) && !quotaDispatches.has(envelope.messageId)
        && !noAutoReplyIds.has(envelope.messageId)
        && !(isFreeCommandText(envelope, ownMid) && primaryAdminMessageIds.has(envelope.messageId))
        && !folderAdminCommandIds.has(envelope.messageId) && !personaAdminCommandIds.has(envelope.messageId) && this.roomControl?.respond) {
        const body = ownMentionBody(envelope, ownMid);
        if (body !== null) this.scheduleRoomEffect(() => this.roomControl?.respond?.(envelope, body));
      }
    }
    return [...new Set([...result.insertedMessageIds, ...(result.changedMessageIds ?? [])])];
  }

  /** Fire and forget: the task callback never blocks or fails ingest, and its error is dropped (it can name message data). */
  private notifyTaskMessageStored(envelope: InboundEnvelope): void {
    const callback = this.onTaskMessageStored;
    if (!callback) return;
    const message: TaskStoredMessage = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId, messageId: envelope.messageId,
      senderId: envelope.senderId, text: envelope.text ?? '', kind: envelope.kind, replyToMessageId: envelope.replyToMessageId, occurredAt: new Date(envelope.occurredAt) };
    void Promise.resolve().then(() => callback(message)).catch(() => undefined);
  }

  private startupTaskChain: Promise<void> = Promise.resolve();

  /**
   * Fire and forget, in message order, one at a time: the stored messages of a startup sync wake the tasks like live messages do.
   * Skipped: a message that is not live, sensitive, a control message, sent by the Agent, a Primary Admin message in the direct chat, or a permission command.
   * The ack never waits for this. Every error is dropped.
   */
  private notifyStartupTaskMessages(items: ReadonlyArray<{ envelope: InboundEnvelope; ownMid: string | null; control: { type: string }; sensitive?: boolean }>): void {
    const callback = this.onTaskMessageStored;
    if (!callback || items.length === 0) return;
    const work = async (): Promise<void> => {
      for (const { envelope, ownMid, control, sensitive } of items) {
        try {
          if (envelope.ingestion.source !== 'live' || sensitive === true || control.type !== 'none' || envelope.senderId === ownMid) continue;
          const directAdmin = envelope.chatType === 'direct'
            ? await this.admins?.isPrimaryAdministrator(envelope.accountId, envelope.chatId, envelope.senderId) === true : false;
          if (directAdmin || permissionTicketClaimed(this.permissionCommands?.classify(envelope, directAdmin) ?? null)) continue;
          await callback({ accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId, messageId: envelope.messageId,
            senderId: envelope.senderId, text: envelope.text ?? '', kind: envelope.kind, replyToMessageId: envelope.replyToMessageId,
            occurredAt: new Date(envelope.occurredAt), startup: true });
        } catch { /* The task callback never fails ingest; its error can name message data. */ }
      }
    };
    this.startupTaskChain = this.startupTaskChain.then(work, work);
  }

  /**
   * The authorization values and the `routeTrigger` context of one inbound message; the live path and the startup notice share it.
   * `groupCheckBase` is the caller part of the group check (a plain live message of another sender). A lookup failure of the
   * Primary User check is returned as `lookupFailed`; the caller decides what it means. No effect runs here.
   */
  private async routeContext(envelope: InboundEnvelope, ownMid: string | null, key: ReplyConversationKey,
    conversation: Awaited<ReturnType<SettingsRepository['getConversationAgent']>>, directAdmin: boolean, groupCheckBase: boolean): Promise<{
    lookupFailed: boolean; primaryAdmin: boolean; friendAuthorization: { grantId: string; version: number } | null;
    groupAdmin: boolean; dialogueAdmin: boolean; triggerContext: () => Promise<Parameters<typeof routeTrigger>[1]>;
    /** Talk group or room: true when the sender may feed the free-mode batch of this chat (the audience check). */
    freeSenderAllowed: () => Promise<boolean>;
  }> {
    // A community sender is a Square member (p...). Its authority comes only from community_member_grants (resolveCommunityActor),
    // never from the Talk whitelist or the Primary User check. A member without an ACTIVE grant is not served.
    const community = envelope.chatType === 'community';
    // The free-mode window of the chat. A thread is routed with the community view of its envelope, so this is the community chat.
    const freeKey: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
    const groupChatType = envelope.chatType === 'group' || envelope.chatType === 'room' ? envelope.chatType : null;
    const shouldCheckGroupAuthorization = (groupChatType !== null || community) && groupCheckBase && envelope.kind === 'text'
      && (hasOwnMention(envelope, ownMid) || isFreeCommandText(envelope, ownMid) || isFolderCommandText(envelope, ownMid) || isExtensionCommandText(envelope, ownMid) || isPersonaCommandText(envelope, ownMid) || isRulesCommandText(envelope, ownMid)
        || isPermissionCommandText(envelope, ownMid) || (this.freeMode?.isActive(freeKey) === true && isAgentSwitchText(envelope, ownMid)));
    let lookupFailed = false;
    let communityActor: Awaited<ReturnType<NonNullable<LineService['communityGrants']>['resolveCommunityActor']>> = null;
    if (community && shouldCheckGroupAuthorization) {
      try { communityActor = await this.communityGrants?.resolveCommunityActor(envelope.accountId, envelope.chatId, envelope.senderId) ?? null; }
      catch { lookupFailed = true; }
    }
    const primaryAdmin = envelope.chatType === 'direct'
      ? directAdmin
      : community
        ? communityActor?.role === 'PRIMARY_ADMIN'
        : shouldCheckGroupAuthorization
        ? await this.admins?.isPrimaryUser(envelope.accountId, envelope.senderId).catch(() => {
          lookupFailed = true;
          return false;
        }) === true : false;
    const friendAuthorization: { grantId: string; version: number } | null = primaryAdmin || lookupFailed ? null
      : community ? (communityActor ? { grantId: communityActor.grantId, version: communityActor.version } : null)
      : envelope.chatType === 'direct' || shouldCheckGroupAuthorization
        ? await this.friendWhitelist?.getActiveAuthorization(envelope.accountId, envelope.senderId,
          envelope.chatType === 'direct' || groupChatType === null ? { kind: 'ACCOUNT' } : { kind: 'CHAT', chatType: groupChatType, chatId: envelope.chatId }) ?? null : null;
    // A group admin is a member with a friend authorization for this chat plus an active group-admin row. It gets the Primary Admin
    // routing in its own group or room only; `/folder` stays with the Primary Admin. In a community the group admin is the PRIMARY_ADMIN member (isGroupAdmin of agent-permissions.ts
    // gives the same answer), so the gates of the group admin (/help, the unknown-command reply) open for that member and no other.
    const groupAdmin = community ? communityActor?.role === 'PRIMARY_ADMIN'
      : envelope.chatType !== 'direct' && shouldCheckGroupAuthorization && !primaryAdmin && friendAuthorization !== null
      && await this.isGroupAdmin?.(key, envelope.senderId).catch(() => false) === true;
    const roomAgentEnabled = envelope.chatType === 'direct'
      ? conversation?.enabled ?? false
      : primaryAdmin || (shouldCheckGroupAuthorization && friendAuthorization !== null);
    const senderIsPrimaryAdmin = envelope.chatType === 'direct'
      ? primaryAdmin || friendAuthorization !== null
      : primaryAdmin || groupAdmin;
    // The sender of the `/擴充` dialogue: the same strict decision as `/folder`. In a group with an open dialogue the Primary User check
    // also runs for a message that needs no other check; its result is used for the dialogue only, so the routing context stays unchanged.
    // A failed lookup there counts as not the Primary Admin.
    // In a community the same dialogue check asks for the PRIMARY_ADMIN member grant (a failed lookup counts as not the Primary Admin).
    const dialogueAdmin = envelope.chatType === 'direct' || shouldCheckGroupAuthorization ? primaryAdmin
      : groupCheckBase && envelope.kind === 'text' && this.extensionCommands?.hasDialogue(envelope) === true
        ? community
          ? await this.communityGrants?.resolveCommunityActor(envelope.accountId, envelope.chatId, envelope.senderId).then((actor) => actor?.role === 'PRIMARY_ADMIN').catch(() => false) === true
          : await this.admins?.isPrimaryUser(envelope.accountId, envelope.senderId).catch(() => false) === true : false;
    // Free-mode audience check for a Talk group or room. Only audience `whitelist` needs it, so no other message pays for the lookup.
    // A plain message did not run the group check above, so the Primary User and the whitelist are read here, with the same calls as above.
    // A group admin always holds a whitelist authorization (see `groupAdmin`), so the authorization check covers it. A lookup failure: not allowed.
    const freeSenderAllowed = async (): Promise<boolean> => {
      if (groupChatType === null || this.freeMode?.audience(key) !== 'whitelist') return true;
      if (primaryAdmin || friendAuthorization !== null || groupAdmin) return true;
      if (shouldCheckGroupAuthorization) return false; // the values above are final
      try {
        if (await this.admins?.isPrimaryUser(envelope.accountId, envelope.senderId) === true) return true;
        return await this.friendWhitelist?.getActiveAuthorization(envelope.accountId, envelope.senderId,
          { kind: 'CHAT', chatType: groupChatType, chatId: envelope.chatId }) != null;
      } catch { return false; }
    };
    return { lookupFailed, primaryAdmin, friendAuthorization, groupAdmin, dialogueAdmin, freeSenderAllowed, triggerContext: async () => ({ ownMid,
      agentEnabled: roomAgentEnabled, defaultProvider: await resolveChatProvider(this.settings, conversation?.provider),
      senderIsPrimaryAdmin, primaryAdmin: primaryAdmin === true || groupAdmin, senderIsFolderAdmin: primaryAdmin, groupAdmin,
      workspaceConfigured: true, freeModeActive: this.freeMode?.isActive(freeKey) ?? false }) };
  }

  private readonly startupMissedNotified = new Set<string>();

  /**
   * Fire and forget: a message stored by the startup sync that would have called the Agent or run a command is not replayed.
   * The chat gets one notice per app start. The route comes from `routeTrigger` with the live-path context; no effect runs.
   * Skipped: not live, sensitive, a control message, sent by the Agent, older than 60 minutes, a message that an open task owns,
   * a permission command, and the routes `ignore` and `free_message`. Every error is dropped; the ack never waits for this.
   */
  private notifyStartupMissedTriggers(items: ReadonlyArray<{ envelope: InboundEnvelope; ownMid: string | null; control: { type: string }; sensitive?: boolean }>,
    accountOwnMid: string | null): void {
    if (!this.sendSystemText || items.length === 0) return;
    const send = this.sendSystemText;
    const work = async (): Promise<void> => {
      const chats = new Map<string, ReplyConversationKey>();
      for (const { envelope, ownMid, control, sensitive } of items) {
        try {
          if (envelope.ingestion.source !== 'live' || sensitive === true || control.type !== 'none' || envelope.senderId === ownMid
            || (accountOwnMid !== null && envelope.senderId === accountOwnMid)) continue;
          if (Date.now() - new Date(envelope.occurredAt).getTime() > 60 * 60 * 1000) continue;
          const key: ReplyConversationKey = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId };
          const chatKey = `${key.accountId}\u0000${key.chatType}\u0000${key.chatId}`;
          if (chats.has(chatKey) || this.startupMissedNotified.has(chatKey)) continue;
          const conversation = await this.settings.getConversationAgent(key);
          const directAdmin = envelope.chatType === 'direct'
            ? await this.admins?.isPrimaryAdministrator(envelope.accountId, envelope.chatId, envelope.senderId) === true : false;
          const permissionClaimed = permissionTicketClaimed(this.permissionCommands?.classify(envelope, directAdmin) ?? null);
          if (permissionClaimed) continue;
          const routeCtx = await this.routeContext(envelope, ownMid, key, conversation, directAdmin, true);
          if (routeCtx.lookupFailed) continue;
          const routed = routeTrigger(envelope, await routeCtx.triggerContext());
          if (routed.type === 'ignore' || routed.type === 'free_message') continue;
          if (this.matchesTaskTrigger && directAdmin !== true && routed.type === 'prompt') {
            const owned = await this.matchesTaskTrigger({ accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId,
              senderId: envelope.senderId, mentionIds: envelope.mentionIds, replyToMessageId: envelope.replyToMessageId, text: envelope.text ?? '',
              messageId: envelope.messageId, kind: envelope.kind }).catch(() => false);
            if (owned) continue;
          }
          chats.set(chatKey, key);
        } catch { /* The notice never fails ingest. */ }
      }
      for (const [chatKey, key] of chats) {
        if (this.startupMissedNotified.has(chatKey)) continue;
        this.startupMissedNotified.add(chatKey);
        try { await send({ runId: randomUUID(), target: key, text: systemPrefixed(this.locale, linePrompt(this.locale, 'startupMissed')), principalId: 'system:startup_notice' }); }
        catch { /* Dropped: the text holds no message data, but a failed notice never blocks the sync. */ }
      }
    };
    void work().catch(() => undefined);
  }

  async idleRoomEffects(): Promise<void> {
    while (this.roomEffects.size || this.acpBotChains.size) await Promise.allSettled([...this.roomEffects, ...this.acpBotChains.values()]);
  }

  /**
   * The bot routes of one account run one after the other in arrival order. There is no limit and nothing is dropped
   * (scheduleRoomEffect drops at 64 and runs effects at the same time). A failed route does not stop the next one.
   */
  private enqueueAcpBotRoute(accountId: string, work: () => Promise<void>): void {
    const previous = this.acpBotChains.get(accountId) ?? Promise.resolve();
    const next: Promise<void> = previous.then(work).catch((error: unknown) => this.reportFailure('execute', error));
    this.acpBotChains.set(accountId, next);
    void next.then(() => { if (this.acpBotChains.get(accountId) === next) this.acpBotChains.delete(accountId); });
  }

  private scheduleRoomEffect(work: (() => Promise<void> | undefined) | undefined): void {
    if (!work || this.roomEffects.size >= 64) return;
    let operation: Promise<void>;
    try { operation = Promise.resolve(work()).then(() => undefined); }
    catch (error) { this.reportFailure('execute', error); return; }
    this.roomEffects.add(operation);
    void operation.finally(() => this.roomEffects.delete(operation)).catch((error: unknown) => this.reportFailure('execute', error));
  }
}

interface SupervisedWorker {
  send(command: LineWorkerCommand): Promise<void>;
  waitModeAck(mode: AccountMode, timeoutMs: number): Promise<boolean>;
  killAndWait(): Promise<void>;
}

interface WorkerFactory {
  spawn(accountId: string, workerInstanceId: string, controlEpoch: number, mode: AccountMode): Promise<SupervisedWorker>;
}

/** Serializes account authority changes and treats DB epoch as the only durable grant. */
export class AccountSupervisor {
  private active: { binding: BoundWorker; worker: SupervisedWorker } | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private readonly accounts: AccountRepository, private readonly factory: WorkerFactory,
    private readonly acknowledgementTimeoutMs = 3000,
    private readonly onPhase?: (phase: 'idle' | 'revoking' | 'granting' | 'failed', targetAccountId: string | null) => void,
    private readonly cancelAgentJob?: (jobId: string) => Promise<void>,
    private readonly onJobStatus?: (projection: AgentJobStatusProjection) => void,
    /** First ack after a fresh spawn also covers child boot + init; draining a running worker keeps acknowledgementTimeoutMs. */
    private readonly bootAcknowledgementTimeoutMs = acknowledgementTimeoutMs) {}

  async revokeControlAndCancel(expectedEpoch: number) {
    const revoked = await this.accounts.revokeControl(expectedEpoch);
    const cancellations = revoked.inFlightJobIds.map((jobId) => {
      try { return Promise.resolve(this.cancelAgentJob?.(jobId)); }
      catch (error) { return Promise.reject(error); }
    });
    for (const projection of revoked.cancelledJobs ?? []) this.onJobStatus?.(projection);
    const results = await Promise.allSettled(cancellations);
    const failed = results.find((item): item is PromiseRejectedResult => item.status === 'rejected');
    if (failed) throw failed.reason;
    return revoked;
  }

  binding(accountId: string): BoundWorker | null {
    return this.active?.binding.accountId === accountId ? this.active.binding : null;
  }

  isCurrent(binding: WorkerBinding): boolean {
    const current = this.active?.binding;
    return current?.accountId === binding.accountId && current.workerInstanceId === binding.workerInstanceId
      && current.controlEpoch === binding.controlEpoch;
  }

  runLifecycle<T>(operation: () => Promise<T>): Promise<T>;
  runLifecycle<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T | undefined>;
  runLifecycle<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
    if (!signal) {
      const result = this.tail.then(operation);
      this.tail = result.catch(() => undefined);
      return result;
    }
    if (signal.aborted) return Promise.resolve(undefined as T);

    let started = false;
    let cancelBeforeStart!: () => void;
    const cancelled = new Promise<T>((resolve) => { cancelBeforeStart = () => resolve(undefined as T); });
    const onAbort = () => {
      if (!started) cancelBeforeStart();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const scheduled = this.tail.then(() => {
      if (signal.aborted) return undefined as T;
      started = true;
      signal.removeEventListener('abort', onAbort);
      return operation();
    });
    this.tail = scheduled.catch(() => undefined);
    return Promise.race([scheduled, cancelled]).finally(() => signal.removeEventListener('abort', onAbort));
  }

  retireWithinLifecycle(binding: WorkerBinding): boolean {
    if (!this.isCurrent(binding)) return false;
    this.active = null;
    return true;
  }

  retire(binding: WorkerBinding): Promise<boolean> {
    return this.runLifecycle(async () => this.retireWithinLifecycle(binding));
  }

  adopt(binding: BoundWorker, worker: SupervisedWorker, acknowledged = false): Promise<boolean> {
    return this.runLifecycle(async () => this.adoptWithinLifecycle(binding, worker, acknowledged));
  }

  async adoptWithinLifecycle(binding: BoundWorker, worker: SupervisedWorker, acknowledged = false): Promise<boolean> {
    const state = await this.accounts.getControlState();
    if (binding.mode !== 'ACTIVE_CONTROL' || state.activeAccountId !== binding.accountId
      || state.controlEpoch !== binding.controlEpoch
      || !await this.accounts.isCurrentActiveWorkerBinding(binding)) return false;
    this.active = { binding, worker };
    try {
      if (acknowledged || await this.waitBounded(worker.waitModeAck('ACTIVE_CONTROL', this.bootAcknowledgementTimeoutMs), this.bootAcknowledgementTimeoutMs)) return true;
      throw Object.assign(new Error('Restored active worker did not acknowledge control'), { name: 'TimeoutError' });
    } catch (error) {
      try { await worker.killAndWait(); }
      catch (stopError) { throw stopError; }
      this.active = null;
      await this.revokeControlAndCancel(binding.controlEpoch);
      throw error;
    }
  }

  switchTo(accountId: string): Promise<BoundWorker> {
    return this.runLifecycle(() => this.switchWithinLifecycle(accountId));
  }

  async switchWithinLifecycle(accountId: string): Promise<BoundWorker> {
    this.onPhase?.('revoking', accountId);
    try {
      const binding = await this.performSwitch(accountId);
      this.onPhase?.('idle', null);
      return binding;
    } catch (error) {
      this.onPhase?.('failed', accountId);
      throw error;
    }
  }

  private async performSwitch(accountId: string): Promise<BoundWorker> {
    const state = await this.accounts.getControlState();
    if (state.activeAccountId === accountId && this.active?.binding.accountId === accountId
      && this.active.binding.controlEpoch === state.controlEpoch) return this.active.binding;
    let revokedWorker: { binding: BoundWorker; worker: SupervisedWorker } | null = null;
    let revokedWorkerKilled = false;
    if (state.activeAccountId) {
      if (this.active && this.active.binding.accountId === state.activeAccountId
        && this.active.binding.controlEpoch === state.controlEpoch) {
        const { binding, worker } = this.active;
        revokedWorker = { binding, worker };
        let drained = false;
        try {
          drained = await this.waitBounded((async () => {
            await worker.send({ type: 'revokeControl', accountId: binding.accountId,
              workerInstanceId: binding.workerInstanceId, controlEpoch: binding.controlEpoch });
            return worker.waitModeAck('MONITOR_ONLY', this.acknowledgementTimeoutMs);
          })());
        } catch { drained = false; }
        if (!drained) {
          await worker.killAndWait();
          revokedWorkerKilled = true;
        }
      }
      this.active = null;
      const revoked = await this.revokeControlAndCancel(state.controlEpoch);
      if (!revoked.revoked) throw new Error('Account control changed while switching');
      if (revokedWorkerKilled && revokedWorker) {
        const monitorBinding: BoundWorker = { accountId: revokedWorker.binding.accountId,
          workerInstanceId: randomUUID(), controlEpoch: revoked.controlEpoch, mode: 'MONITOR_ONLY' };
        const monitor = await this.factory.spawn(monitorBinding.accountId, monitorBinding.workerInstanceId,
          monitorBinding.controlEpoch, monitorBinding.mode);
        try {
          if (!await this.waitBounded(monitor.waitModeAck('MONITOR_ONLY', this.bootAcknowledgementTimeoutMs), this.bootAcknowledgementTimeoutMs)) {
            throw new Error('Replacement monitor worker did not acknowledge monitoring');
          }
        } catch (error) {
          await monitor.killAndWait();
          throw error;
        }
      }
    }
    const vacant = await this.accounts.getControlState();
    this.onPhase?.('granting', accountId);
    const grant = await this.accounts.activateControl(accountId, vacant.controlEpoch);
    if (!grant.activated) throw new Error('Unable to activate requested account');
    const binding: BoundWorker = { accountId, workerInstanceId: randomUUID(),
      controlEpoch: grant.controlEpoch, mode: 'ACTIVE_CONTROL' };
    let worker: SupervisedWorker | undefined;
    try {
      worker = await this.factory.spawn(accountId, binding.workerInstanceId, binding.controlEpoch, binding.mode);
      if (!await this.waitBounded(worker.waitModeAck('ACTIVE_CONTROL', this.bootAcknowledgementTimeoutMs), this.bootAcknowledgementTimeoutMs)) {
        throw new Error('New worker did not acknowledge control grant');
      }
      this.active = { binding, worker };
      return binding;
    } catch (error) {
      await worker?.killAndWait();
      await this.revokeControlAndCancel(binding.controlEpoch);
      throw error;
    }
  }

  private async waitBounded(ack: Promise<boolean>, timeoutMs = this.acknowledgementTimeoutMs): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([ack, new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }
}
