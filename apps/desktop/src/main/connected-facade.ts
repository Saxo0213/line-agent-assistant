import { randomUUID } from 'node:crypto';
import { AgentTaskRepository, ChatNotesRepository, ConversationReplyItemsRepository, ConversationRepository, ScheduleForwardRepository, TodoRepository } from '@line-agent/database';
import { isScheduleRequest, handleScheduleRequest } from './facade/ipc-dispatch/schedules.js';
import { isAcpBotRequest, handleAcpBotRequest } from './facade/ipc-dispatch/acp-bots.js';
import { isCommunityGrantRequest, handleCommunityGrantRequest } from './facade/ipc-dispatch/community-grants.js';
import { AcpBotService } from './services/acp-bot-service.js';
import { isTasksTodosFoldersRequest, handleTasksTodosFoldersRequest } from './facade/ipc-dispatch/tasks-todos-folders.js';
import { isMcpPermissionsRequest, handleMcpPermissionsRequest } from './facade/ipc-dispatch/mcp-permissions.js';
import { isAgentConfigRequest, handleAgentConfigRequest } from './facade/ipc-dispatch/agent-config.js';
import { isAgentJobsRequest, handleAgentJobsRequest } from './facade/ipc-dispatch/agent-jobs.js';
import { isSettingsRequest, handleSettingsRequest } from './facade/ipc-dispatch/settings.js';
import { isMessagingRequest, handleMessagingRequest } from './facade/ipc-dispatch/messaging.js';
import { isLineLoginRequest, handleLineLoginRequest } from './facade/ipc-dispatch/line-login.js';
import { isLineAccountRequest, handleLineAccountRequest } from './facade/ipc-dispatch/line-account.js';
import { ReplyPlanService } from './services/reply-plan-service.js';
import { ChatNotesService } from './services/chat-notes-service.js';
import { ScheduleForwardService } from './services/schedule-forward-service.js';
import { PhotoTextService } from './services/photo-text-service.js';
import { createPhotoOcrEngine } from './services/photo-ocr.js';
import { resolveManagedAttachment } from './security.js';
import type { ForwardNotify } from './services/forward-notifier.js';
import type { Pool } from 'pg';
import type {
  AgentCliProvider, AgentEvent, AgentProvider, AgentRunRequest, ResumeSessionValidationResult, ConversationKey, DiagnosticIdentity, IpcEvent, IpcRequest, IpcResult, LineWorkerCommand,
  LineWorkerEvent, WorkerBinding, ComponentHealth, LineServerErrorCode, LineTransportKind, ChromeLtsmUnavailableStatus,
} from '@line-agent/contracts';
import { CHROME_LTSM_UNAVAILABLE_CODE, resolveLineTransport, type ContactRelation } from '@line-agent/contracts';
import { CHROME_EXTENSION_VERSION } from '@line-agent/line-chrome';
import type { ChromeLtsmControl } from './services/chrome-ltsm-service.js';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DEFAULT_AGENT_RESIDENT_LIMITS, AGENT_SCHEDULE_QUEUE_KEY, DEFAULT_AGENT_STATUS_ICONS, DEFAULT_DOWNLOAD_BRIDGE_INTERVALS, isWritableChatType } from '@line-agent/contracts';
import {
  AccountRepository, AdminRepository, CommunityMemberGrantRepository, AgentExtensionsRepository, AgentPermissionRepository, AGENT_RUNTIME_DEFAULTS, AgentRepository, AgentWorkerRepository, AgentScheduleRepository, resolveAccountRef, resolveSendTarget, resolveJobPolicy, isGroupAdmin, resolveUserPermissions, deriveToolPolicy, FREE_MODE_MEMBER_ID, AlbumNotificationTaskRepository, ChatAlbumCatalogRepository, type AlbumNotificationTaskChat, type AlbumNotificationTaskErrorCode, walkAlbumTaskMessagePages, AutoResponderRepository, ExternalMonitorRepository, FriendWhitelistRepository, McpTokenRepository, MessageRepository, AttachmentStorageRepository, ProjectFolderRepository, RoomFreeModeRepository, ExternalSessionRepository, SettingsRepository, ProviderQuotaRepository, AccountSourceRepository, PendingTurnRepository, effectiveDefaultId, normalizedFallbackOrder, migrate,
} from '@line-agent/database';
import type { Attachment, FailoverScope } from '@line-agent/database';
import type { DesktopServiceFacade } from './service-facade.js';
import { PRIMARY_ADMIN_LINE_LOGIN_ENABLED } from '../primary-admin-line-login.js';
import type { AgentJobStatusProjection, LogAuditRow } from '@line-agent/database';
import type { Locale } from '../locale.js';

import { AccountSupervisor, LineService } from './services/line-service.js';
import { ProviderFailoverProbe } from './services/provider-failover-probe.js';
import type { AgentUpgradeNotice } from './services/agent-upgrade-notice.js';
import { AgentWorkerService } from './services/agent-worker-service.js';
import { AgentService, type AgentFailover, type AgentRunner, type ConversationTurnsPort, type InternalMcpLauncher } from './services/agent-service.js';
import { AgentScheduleService } from './services/agent-schedule-service.js';
import { AgentTaskService } from './services/agent-task-service.js';
import { FreeModeService } from './services/free-mode-service.js';
import { TodoJudgeService } from './services/todo-judge-service.js';
import { JevTodoJudge } from './services/jev-todo-judge.js';
import { JevTurnJudge } from './services/jev-turn-judge.js';
import { JevMidTurnJudge } from './services/jev-mid-turn-judge.js';
import { InterruptController, type TurnInterruptPort } from './services/conversation/interrupt-controller.js';
import { DirectTurnGate, type TurnJudgment, type TurnVerdict } from './services/direct-turn-gate.js';
import { TaskChatLink } from './services/task-chat-link.js';
import { ConversationService } from './services/conversation/conversation-service.js';
import { createRestartGate } from './services/conversation/restart-gate.js';
import { LocalMemoryEmbedder } from './memory-embedder.js';
import { resolveMemoryEmbedderWorker } from './resources.js';
import { OutputGate } from './services/conversation/output-gate.js';
import { SessionDistillService } from './services/conversation/session-distill.js';
import { TurnReviewService } from './services/conversation/turn-review.js';
import { createCheckpointService } from './services/conversation/checkpoint.js';
import { handleResidentReaped } from './services/conversation/resident-reap.js';
import { createConversationTurnsPort, settleConversationTurns, type ConversationRuntimePortDeps } from './services/conversation/conversation-runtime-port.js';
import { createConversationWiring } from './services/conversation/conversation-wiring.js';
import { TodoCommandService } from './services/todo-command.js';
import { CodexAssistService } from './services/codex-assist-service.js';
import { createReplyContextResolver, createSteerAttachmentPreparer } from './services/agent-reply-context.js';
import { resolveEffectivePersona } from './services/agent-persona.js';
import { defaultProjectPathPolicy } from './services/project-folder-path.js';
import { ProjectFolderService } from './services/project-folder-service.js';
import { ExtensionCommandService } from './services/extension-command.js';
import { createScheduleMessageReader } from './services/agent-schedule-reader.js';
import { createAgentScheduleTargetResolver } from './services/agent-schedule-targets.js';
import { composeSummaryGuide, loadLinejsMcpSkill, loadLinejsSummarySkill, readChatSummaryRule, resetLinejsSummarySkill, saveLinejsSummarySkill } from './services/mcp-skill.js';
import { AgentJobEnvironmentService } from './services/agent-job-environment.js';
import { mapNetworkDrivePaths } from './services/network-drive-path.js';
import { AgentExtensionsService, BackendSecretCodec } from './services/agent-extensions-service.js';
import { AgentMcpRegistrationService } from './services/agent-mcp-registration-service.js';
import { McpOAuthService } from './services/mcp-oauth.js';
import { defaultImportLocations, type AgentExtensionImportLocations } from './services/agent-extension-import.js';
import { ChatFolderService } from './services/chat-folders.js';
import { mapDispatchError } from './facade/ipc-dispatch/error-map.js';
import { ChatRulesService } from './services/chat-rules-service.js';
import { findGitExecutable } from './services/chat-rules-git.js';
import { AlbumArchiveFailure, albumFailureContextFrom, albumTaskFailureStage, ChatResourceArchiveService, nativePostNotificationSubtype,
  type ChatResourceBinding, type ChatResourceRequest, type ChatResourceReadResult, type ChatResourceStore } from './services/chat-resources.js';
import { AlbumNotificationDispatcher, archiveAlbumContinuations } from './services/album-notification-dispatcher.js';
import { ChatResourceAccountAdmission } from './services/chat-resource-admission.js';
import { ChatResourceArchive, createChatResourceStoreAdapter } from './services/chat-resource-archive.js';
import { createChatResourceDiagnostics, parseChatResourceDiagnostic } from './services/chat-resource-diagnostics.js';
import { createMcpChatResourceArchiveReader } from './services/mcp-chat-resource-reader.js';
import { type TrackedOperationContext } from './tracked-operation.js';
import { WorkspaceAuthority } from './services/workspace-authority.js';
import { AttachmentService } from './services/attachment-service.js';
import { AttachmentStorageService } from './services/attachment-storage-service.js';
import { createAttachmentCopyRestore } from './services/attachment-copy-restore.js';
import { buildClassifierPrompt, classifierFailure, CLASSIFIER_SYSTEM_PROMPT, CLASSIFIER_TIMEOUT_MS } from './services/attachment-classifier.js';
import { createWindowsAttachmentBroker, resolveWindowsAttachmentBrokerPath } from '@line-agent/line-worker/attachment-storage';
import { DeliveryService } from './services/delivery-service.js';
import { AgentLineSendService, type SystemTextResult } from './services/agent-line-send-service.js';
import { ExternalSessionService } from './services/external-session-service.js';
import { redactAppPaths } from './services/line-reply-path-redaction.js';
import { PermissionCommandService, type PermissionCommandOptions, type PermissionCommandTransport } from './services/permission-command.js';
import { ContentReprojectionService } from './services/content-reprojection-service.js';
import { HealthService } from './services/health-service.js';
import { createAdminPairingFlow } from './facade/admin-pairing-flow/index.js';
import { OfficialDownloadBridgeService } from './services/official-download-bridge/official-download-bridge-service.js';
import { bridgeDiagnosticFailure } from './services/official-download-bridge/errors.js';
import { OfficialDownloadBridgeDownloader, randomIntervalMs } from './services/official-download-bridge/bridge-download.js';
import type { BridgeKind } from './services/official-download-bridge/bridge-verification.js';
import { createBridgeAttachmentStore } from './services/official-download-bridge/bridge-attachment-store.js';
import type { OfficialThumbKeyService } from './services/local-cache/official-thumb-key-service.js';
import { OfficialThumbKeyProbe } from './services/local-cache/official-thumb-key-probe.js';
import { OfficialCacheCollector, defaultOfficialCacheRoot, type LocalCacheResultCode } from './services/local-cache/official-cache-collector.js';
import { FriendEnrollmentService } from './services/friend-enrollment-service.js';
import { OwnQrService } from './services/own-qr-service.js';
import { LogCommandService } from './services/log-command-service.js';
import { RestartCommandService, type RestartControl } from './services/restart-command-service.js';
import { UpdateCommandService, type UpdateControl } from './services/update-command-service.js';
import { RoomAutomationService, type RoomAutomationTransport } from './services/room-automation.js';
import { McpService } from './services/mcp-service.js';
import { AgentApprovalBroker } from './services/agent-approval-broker.js';
import { resolveWritePathEvidence } from './services/write-path-evidence.js';
import { McpHttpServer } from './services/mcp-http-server.js';
import { McpLocalClients } from './services/mcp-local-clients.js';
import { DpapiUserSecretBackend, type SecretBackend, type SecretStore } from './services/secret-store.js';
import { JevSettings } from './services/jev-settings.js';
import { JevUsageTracker } from './services/jev-usage.js';
import { JevTaskJudge, type JevJudgeResult } from './services/jev-task-judge.js';
import { applyJevExtras, wakeRulesMatchedTasks } from './services/task-drift.js';
import { AttachmentPreviewService, createRepositoryPreviewAuthority, type PreviewPresenter } from './attachment-preview.js';
import { createAttachmentIntegrity } from './attachment-integrity.js';
import { AttachmentOpenService, resolveStoredAttachmentFolder } from './attachment-open.js';
import { LineMediaService } from './line-media.js';
import { createCoalescedSnapshotPublisher } from './domain-event-publisher.js';
import type { OfficialBuildTrustService } from './services/official-build-trust.js';
import {probeInitialProviderAuth} from './provider-auth.js';
import {applyAgyInstallStatus} from './agy-status.js';
import {AgyAvailability} from './agy-availability.js';
import { type OperationalAudit } from './services/operational-audit.js';
import { resolveChatProvider, resolveDefaultProvider } from './services/default-provider.js';
import { AccountSourceService } from './services/account-source-service.js';
import { ProviderFailoverService } from './services/provider-failover-service.js';
import { ProviderQuotaService } from './services/provider-quota-service.js';
import { homeDirectoryFrom, providerFailureResetAt, slimReason, transcriptBytes } from '@line-agent/agent-bridge';
import { parseResidentKey, residentSessionKey } from './services/agent-resident.js';
import { DIAGNOSTIC_DETAIL_PATTERN, diagnosticFailure, parseSafeDiagnostic, safeErrorCode, type SafeDiagnostic } from '@line-agent/contracts';
import type { AuditEventsReadResult } from './services/operational-audit-runtime.js';
import { createSystemSnapshot } from './facade/system-snapshot/index.js';
import { createSnapshotBuilder } from './facade/snapshot-publisher/index.js';
import { createFacadeReads } from './facade/facade-reads/index.js';
import { createBridgeVerification } from './facade/bridge-verification/index.js';
import { createOwnAvatarRefresher } from './facade/own-avatar/index.js';
import { createPeriodicWork, createTodoPurge } from './facade/periodic-work/index.js';
import { runCleanupInOrder, StartupCleanup } from './startup-cleanup.js';
import type { DirectMonitorPage, ImportCatalogPage, ImportCursor, ImportDirectoryPage, ImportProgress, ImportRow } from './services/js-external-reader/protocol.js';
import { classifyExternalMonitorFailure, ExternalMonitorDiagnosticFailure, externalMonitorBootstrapReason, externalMonitorFailureDetail, recordExternalMonitorDiagnostic as persistExternalMonitorDiagnostic, type ExternalMonitorDiagnosticProducer, type ExternalMonitorFailureDetail, type ExternalMonitorFailurePhase } from './services/external-monitor-diagnostics.js';
import { linePrompt, systemPrefixed } from './services/line-prompts.js';
import { createLineWatchdog } from './services/line-watchdog.js';
import { createReconnectSequence, type ReconnectSequence } from './services/reconnect-sequence.js';
import { createOwnAvatarRefreshScheduler, runOwnAvatarRefreshes } from './services/own-avatar-refresh-scheduler.js';
import { cleanupStaleManualMedia } from './services/manual-media-staging.js';
import { createManualMediaAdmission } from './services/manual-media-admission.js';
import { ManualSendNotStartedError } from './services/manual-send-errors.js';
import { createAccountLifecycle } from './facade/account-lifecycle/index.js';
import { createWorkerEventRouter } from './facade/worker-event-router/index.js';
import { createFacadeRuntime } from './facade/runtime/index.js';
import { createRuntimeSettings } from './facade/runtime-settings/index.js';
import { sameJsonValue, toExternalObservation } from './facade/external-monitor/observation.js';
import { createExternalAttachments } from './facade/external-monitor/attachments.js';
import { createExternalAdminBinding } from './facade/external-monitor/admin-binding.js';
import { createExternalMonitorRun } from './facade/external-monitor/index.js';
import { createExternalImportPurge } from './facade/external-monitor/import-purge.js';
import { auditSecretClear as auditSecretClearOf, auditWorkerStop as auditWorkerStopOf, recordAttachmentServerResult, recordKnownServerResult, recordWorkerDiagnostic } from './facade/worker-diagnostics/index.js';

type Bound = WorkerBinding & { mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED' };
type SendResult = Extract<LineWorkerEvent, { type: 'sendResult' }>;
function asChatResourceBinding(binding: (Bound | null) | undefined): ChatResourceBinding | null {
  if (!binding || binding.mode !== 'ACTIVE_CONTROL' || typeof binding.transportOwnerId !== 'string'
    || typeof binding.transportGeneration !== 'number' || typeof binding.writeGrantVersion !== 'number') return null;
  return { accountId: binding.accountId, workerInstanceId: binding.workerInstanceId, controlEpoch: binding.controlEpoch,
    transportOwnerId: binding.transportOwnerId, transportGeneration: binding.transportGeneration,
    writeGrantVersion: binding.writeGrantVersion, mode: binding.mode };
}
function sameCapturedBinding(left: ChatResourceBinding, right: Bound | undefined): boolean {
  return !!right && left.accountId === right.accountId && left.workerInstanceId === right.workerInstanceId
    && left.controlEpoch === right.controlEpoch && left.transportOwnerId === right.transportOwnerId
    && left.transportGeneration === right.transportGeneration && left.writeGrantVersion === right.writeGrantVersion;
}
function cursorCycleDetector(): (cursor: string) => boolean {
  let anchor: string | undefined;
  let power = 1;
  let length = 0;
  return (cursor) => {
    if (anchor === undefined) { anchor = cursor; return false; }
    length += 1;
    if (cursor === anchor) return true;
    if (length === power) { anchor = cursor; power *= 2; length = 0; }
    return false;
  };
}
/** Caller-supplied part of a media send; the gateway adds owner fields, ids, permit and timeout. */
export type SendMediaRequest = Pick<Extract<LineWorkerCommand, { type: 'sendMedia' }>,
  'accountId' | 'workerInstanceId' | 'controlEpoch' | 'chatType' | 'chatId' | 'requestId' | 'kind' | 'filePath' | 'fileName' | 'sizeBytes' | 'sha256' | 'manualSend'>;

export interface IntegratedWorkerGateway {
  onEvent(listener: (workerInstanceId: string, event: LineWorkerEvent) => Promise<void>): (() => void) | void;
  onBinding?(listener: (binding: Bound, signal: AbortSignal) => Promise<void> | void): (() => void) | void;
  onRestartBinding?(listener: (binding: Bound, signal: AbortSignal) => Promise<void> | void): (() => void) | void;
  onModeChange?(listener: (binding: Bound, signal: AbortSignal) => Promise<void> | void): (() => void) | void;
  onWorkerExit?(listener: (binding: WorkerBinding) => void): (() => void) | void;
  /** Observer of manual and Agent send outcomes: 'unknown' (timeout or unknown result) or 'definite' (sent or failed). */
  onSendOutcome?(listener: (report: { accountId: string; workerInstanceId: string; outcome: 'unknown' | 'definite' }) => void): (() => void) | void;
  /** All tries of the reconnect sequence failed: the gateway refused an automatic restart of this account. */
  onRestartExhausted?(listener: (accountId: string) => void): (() => void) | void;
  /** Kill the worker of this binding so the automatic restart replaces it. False when the binding is not the current child. */
  requestRestart?(binding: WorkerBinding): boolean;
  health?(): Promise<ComponentHealth> | ComponentHealth;
  inventory?(): { activeWorkers: number; launchingWorkers: number; restartTimers: number; pendingTasks: number; ownedTimers: number; ownedListeners: number };
  start(accountId: string, binding: Bound): Promise<Bound>;
  binding(accountId: string): Promise<Bound | null>;
  send(command: LineWorkerCommand, signal?: AbortSignal): Promise<SendResult>;
  unsend?(command: Extract<LineWorkerCommand, { type: 'unsendMessage' }>, signal?: AbortSignal): Promise<Extract<LineWorkerEvent, { type: 'unsendResult' }>>;
  sendManual(command: Extract<LineWorkerCommand, { type: 'sendText' }>, signal?: AbortSignal): Promise<SendResult>;
  /** Internal only (agent send tools); one media send at a time gateway-wide. */
  sendMedia?(command: SendMediaRequest, signal?: AbortSignal): Promise<SendResult>;
  isCurrentActiveControlBinding(binding: WorkerBinding): boolean;
  isCurrentManualSendBinding(binding: WorkerBinding): boolean;
  checkFriendRelation(command: Extract<LineWorkerCommand, { type: 'checkFriendRelation' }>): Promise<Extract<LineWorkerEvent, { type: 'friendRelationResult' }>>;
  refreshOwnProfile?(command: Extract<LineWorkerCommand, { type: 'refreshOwnProfile' }>): Promise<Extract<LineWorkerEvent, { type: 'ownProfileResult' }>>;
  /** One `getContactsV3` read of the relation of a contact (the APK reads it before it shows the add-friend button of a group member). */
  readContactRelation?(command: Extract<LineWorkerCommand, { type: 'readContactRelation' }>): Promise<Extract<LineWorkerEvent, { type: 'contactRelationResult' }>>;
  addFriendByMid(command: Extract<LineWorkerCommand, { type: 'addFriendByMid' }>): Promise<Extract<LineWorkerEvent, { type: 'addFriendResult' }>>;
  addFriendByBasis?(command: Extract<LineWorkerCommand, { type: 'addFriendByBasis' }>): Promise<Extract<LineWorkerEvent, { type: 'addFriendResult' }>>;
  generateOwnTicket?(command: Extract<LineWorkerCommand, { type: 'generateOwnTicket' }>): Promise<Extract<LineWorkerEvent, { type: 'ownTicketResult' }>>;
  download(command: Extract<LineWorkerCommand, { type: 'downloadAttachment' }>, signal?: AbortSignal): Promise<Extract<LineWorkerEvent, { type: 'attachmentResult' }>>;
  readChatResource?(command: ChatResourceRequest, signal?: AbortSignal): Promise<ChatResourceReadResult>;
  /** Effective per-operation bound of the gateway (child boot/protocol guard and in-flight sends). */
  readonly responseTimeoutMs?: number;
  waitModeAck(accountId: string, mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY', timeoutMs: number): Promise<boolean>;
  /** Resolves on the child protocol ack, before restart adoption finishes. */
  waitRawModeAck?(accountId: string, mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY', timeoutMs: number): Promise<boolean>;
  stop(accountId: string): Promise<void>;
  stopBinding(binding: WorkerBinding): Promise<void>;
  shutdown(): Promise<void>;
}

export interface IntegratedAgent extends AgentRunner {
  getAuthStatus(provider: AgentProvider, account?: { id: string; kind: 'system' | 'managed' }): Promise<{ status: 'authenticated' | 'logged_out' | 'not_installed' | 'error'; detail?: string }>;
  agentRefreshStatus(provider: AgentProvider, account?: { id: string; kind: 'system' | 'managed' }): Promise<{ status: 'authenticated' | 'logged_out' | 'not_installed' | 'error'; detail?: string }>;
  /** `sourceId` names the account source that the status belongs to. It is absent for a status without an account. */
  onAuthStatus?(listener: (status: { provider: AgentProvider; status: 'not_installed' | 'logged_out' | 'authenticated' | 'error';
    sourceId?: string; detail?: string }) => void): (() => void) | void;
  /** Install state of AGY from the executable resolver. It starts no AGY process. */
  health?(provider: AgentProvider): Promise<{ provider: AgentProvider; installed: boolean; version?: string }>;
  /** Changes the resident limits after the bridge exists: the most live processes and the idle time of the reaper. Takes effect at once. */
  setResidentLimits?(limits: { maxResidents?: number; idleMs?: number }): void;
  openLogin(provider: AgentProvider, account?: { id: string; kind: 'system' | 'managed' }): Promise<{ ok: boolean; detail?: string }>;
  logout(provider: AgentProvider, account?: { id: string; kind: 'system' | 'managed' }): Promise<{ ok: boolean; detail?: string }>;
  /** One tool-less, read-only fast-model turn (group free-mode judge). */
  judge?(request: { provider: AgentProvider; prompt: string; systemPrompt: string; workspacePath: string; resumeSessionId?: string;
    timeoutMs?: number; account?: { id: string; kind: 'system' | 'managed' }; imagePaths?: string[] }): Promise<{ text: string; sessionId: string }>;
  /** One Codex turn with a workspace-write sandbox and its own tools (codex_assist). Absent: the tool is not offered. */
  assist?(request: { prompt: string; workspacePath: string; timeoutMs: number; account?: { id: string; kind: 'system' | 'managed' } }):
    Promise<{ text: string; threadId: string; generatedImages: string[] }>;
  shutdown(): Promise<void>;
}

export interface ConnectedFacadeOptions {
  /** Immutable effective locale captured by the main process during startup. */
  locale?: Locale;
  /** Packaged desktop version (`app.getVersion()`), shown by the LINE command `/ver`. */
  appVersion?: string;
  /** True for an installed (packaged) app; shown in the header of the `/log` file. */
  appPackaged?: boolean;
  pool: Pool;
  workers: IntegratedWorkerGateway;
  agent: IntegratedAgent;
  workspaceAuthority?: WorkspaceAuthority;
  attachmentRoot: string;
  /** `userData/llm-accounts`: the directories of the managed CLI accounts. Without it the account source actions are unavailable. */
  accountsDirectory?: string;
  /** The one-time notice for the first resumed job of a session that existed before an app version change. */
  agentUpgradeNotice?: AgentUpgradeNotice;
  /**
   * The resume check of segment jobs. The facade sets `check` when the Agent service exists. The main process calls it in the resume
   * validation of the bridge: a result means the check decided; null means the stored-session check decides.
   */
  segmentResume?: { check?: (request: AgentRunRequest) => Promise<ResumeSessionValidationResult | null> };
  attachmentBrokerHelperPath?: string;
  /** App-managed empty directory used as the working directory of the free-mode judge. */
  freeModeJudgeDirectory?: string;
  /** App-managed directory (a sibling of the free-mode judge directory) for the image copies of the attachment classifier. */
  attachmentClassifierDirectory?: string;
  previewCacheRoot?: string;
  mediaCacheRoot?: string;
  /** Handle-anchored Main archive store; absent adapters fail closed. */
  chatResourceStore?: ChatResourceStore;
  chatResourceDiagnosticsDirectory?: string;
  /** App-owned locations (data, installation) that a /folder project folder may never be, contain or sit inside. */
  projectFolderProtectedPaths?: readonly string[];
  /** The app update service for the LINE `/更新` command. Absent (tests, development): the command answers "development build". */
  updateControl?: UpdateControl;
  /** The restart hooks for the LINE `/restart` command. Main always supplies them; without them (tests) the command is not handled. */
  restartControl?: RestartControl;
  openAttachmentPath?: (file: string) => Promise<string>;
  /** Opens a chat folder in Explorer (shell.openPath); falls back to openAttachmentPath. Resolves to '' on success. */
  openFolderPath?: (folder: string) => Promise<string>;
  /** Opens the OS folder picker for Settings → 資料夾; resolves to the chosen path, or null when cancelled. */
  chooseProjectFolder?: () => Promise<string | null>;
  secretStore?: SecretStore;
  /** Updates PATH of the Main process from the registry, so a CLI installed after the app started is found by the status checks. */
  refreshProcessEnvironment?: () => Promise<void>;
  /** Support for CHROMEOS login: the ltsm asset service, the native folder picker and the Chrome Web Store opener. If absent, CHROMEOS is not available. */
  chromeLogin?: { ltsm: ChromeLtsmControl; chooseFolder(): Promise<string | null>; openStore(url: string): Promise<void> };
  audit?: OperationalAudit & { listEvents?: (limit?: number, onUpdate?: (result: AuditEventsReadResult) => void, since?: string) => Promise<AuditEventsReadResult>; waitForReadDrain?: () => Promise<void>;
    listRawSince?: (since: string) => Promise<LogAuditRow[]> };
  publish?: (event: IpcEvent) => void;
  /** Shows one desktop notification of a message rule; resolves false when it cannot be shown. Absent = no notification is shown. */
  forwardNotify?: ForwardNotify;
  /** The reconnect sequence the gateway restart policy uses. Created by the facade when absent. */
  reconnectSequence?: ReconnectSequence;
  migrationDirectory?: string;
  closePoolOnShutdown?: boolean;
  runMigrations?: boolean;
  /** Starts the one-per-process content-bridge re-projection job after migrations (production only). */
  contentReprojection?: boolean;
  previewPresenter?: PreviewPresenter;
  beforeMcpListen?: () => void | Promise<void>;
  mcpHttpPort?: number;
  /** Moves a file to the Recycle Bin (Electron `shell.trashItem`) for the MCP tool delete_files. Absent means the tool is never offered. */
  trashItem?: (path: string) => Promise<void>;
  /** Injectable local MCP client config paths; production defaults use APPDATA/CODEX_HOME/USERPROFILE. */
  mcpLocalClientPaths?: { claudeDesktop?: string; codex?: string };
  /** Injectable sources of the Agent extension import and the seal for their secrets; production uses the user's config files and DPAPI. */
  agentExtensionImport?: Partial<AgentExtensionImportLocations>;
  agentExtensionSecretBackend?: SecretBackend;
  /** Opens a URL in the system browser (Electron `shell.openExternal`): the authorization page of an MCP OAuth login. Absent means a login fails with `open_browser_failed`. */
  openExternal?: (url: string) => Promise<void>;
  mcpLocalClientExecPath?: string;
  mcpLocalClientBridgePath?: string;
  mcpLocalClientAppPath?: string;
  mcpLocalClientPackaged?: boolean;
  /** Packaged app-owned Skills directory (contains linejs-mcp/SKILL.md). */
  skillsDirectory?: string;
  /** Editable Skills directory under userData; holds the editable copy of linejs-summary. */
  userSkillsDirectory?: string;
  /**
   * The local memory embedder (step P4). `packaged` selects the worker file (resolveMemoryEmbedderWorker); `modelsDirectory` holds the model
   * files (userData/models). Absent: no embedder is made and the memory uses the word similarity only.
   */
  memoryEmbedder?: { packaged: boolean; modelsDirectory: string };
  officialSnapshotImporter?: OfficialSnapshotImporter;
  /** Reason code of a failed reader bootstrap. Used only when `officialSnapshotImporter` is missing. */
  officialSnapshotImporterFailure?: ExternalMonitorFailureDetail;
  /** Creates the importer again when the bootstrap failed. The facade calls it at most once for each start. */
  createOfficialSnapshotImporter?: () => Promise<OfficialSnapshotImporter>;
  externalImportProgressPath?: string;
  externalMonitorDiagnosticPath?: string;
  /** Persisted official LINE build trust; drives the Primary Admin build status and signer approval. */
  officialBuildTrust?: OfficialBuildTrustService;
  /** Sealed thumbnail key of the official LINE account. Without it the collector makes no thumbnail preview. */
  officialThumbKeys?: OfficialThumbKeyService;
  /** App folder of the Primary Admin download bridge (`ext/`, `profile/`, `login.json`). Absent = the bridge is not available. */
  downloadBridgeRoot?: string;
}

export function resolveMcpLocalClientBridgePath(appPath: string, packaged: boolean): string {
  const root = packaged ? appPath.replace(/app\.asar(?:\\|\/)?$/, 'app.asar.unpacked') : appPath;
  return path.join(root, 'dist', 'mcp-stdio-bridge.js');
}

export type OfficialIdentityRead =
  | { status: 'supported'; mid: string; displayName: string | null; picturePath?: string | null; candidateCount: number }
  | { status: 'unsupported'; errorCode: string };

export type OfficialSourceVerification =
  | Readonly<{ status: 'supported' }>
  | Readonly<{ status: 'unsupported'; errorCode: string }>;

export type OfficialSnapshotImporter = {
  verifyOfficialSource?(input: { expectedMid: string; signal: AbortSignal }): Promise<OfficialSourceVerification>;
  /** Read-only identity of the account the official LINE is currently logged in to (active database only). */
  readOfficialIdentity?(input: { signal: AbortSignal; onPhase?(phase: 'locating' | 'reading_identity'): void }): Promise<OfficialIdentityRead>;
  /** Thumbnail key from the pinned LINE process memory, validated against `thumbBlocks` (2 to 8 blocks of 16 bytes). */
  readThumbKey?(input: { thumbBlocks: readonly Buffer[]; signal: AbortSignal }): Promise<
    | Readonly<{ status: 'supported'; key: Buffer; build: Readonly<{ version: string; bytes?: number; sha256: string }> }>
    | Readonly<{ status: 'unsupported'; errorCode: string }>>;
  readOfficialSnapshot(input: {
    expectedMid: string;
    signal: AbortSignal;
    onProgress(progress: { phase: string; bytesCopied: string | null; totalBytes: string | null; rowsScanned: string | null; eligibleCount: string | null }): void;
    onReady(metadata: { sourceIdentityDigest: string; snapshotDigest: string; schemaVersion: string;
      highWatermark: { createdTime: string; id: string } | null; eligibleCount: string | null }):
      Promise<{ createdTime: string; id: string } | null> | { createdTime: string; id: string } | null;
    onCatalogPage(page: ImportCatalogPage, signal?: AbortSignal): Promise<void> | void;
    onDirectoryPage?(page: ImportDirectoryPage, signal?: AbortSignal): Promise<void> | void;
    onPage(page: { pageNumber: number; batchDigest: string; rows: readonly ImportRow[];
      lastCursor: { createdTime: string; id: string } | null; hasMore: boolean }): Promise<void> | void;
  }): Promise<{ sourceIdentityDigest: string; snapshotDigest: string; pageCount: number; rowCount: number;
    highWatermark: { createdTime: string; id: string } | null }>;
  readOfficialMonitor?(input: {
    expectedMid: string;
    sourceIdentityDigest: string;
    cursor: ImportCursor | null;
    signal: AbortSignal;
    onPhase?(phase: ExternalMonitorFailurePhase): void;
    onProgress(progress: ImportProgress): void;
    onReady?(signal?: AbortSignal): Promise<void> | void;
    onDirectoryPage?(page: ImportDirectoryPage, signal?: AbortSignal): Promise<void> | void;
    onPage(page: DirectMonitorPage, signal?: AbortSignal): Promise<ImportCursor | null> | ImportCursor | null;
  }): Promise<void>;
};

const accepted = (requestId: string): IpcResult => ({ type: 'accepted', requestId, ok: true });
const failure = (requestId: string, code: string, message: string, retryable = false,
  serverErrorCode?: LineServerErrorCode): IpcResult =>
  ({ type: 'error', requestId, ok: false, code, message, retryable,
    ...(serverErrorCode ? { serverErrorCode } : {}) });
/** Main refused a CHROMEOS login or start because the ltsm assets are not usable. It has the status and no path. */
class ChromeLtsmUnavailableError extends Error {
  readonly code = CHROME_LTSM_UNAVAILABLE_CODE;
  constructor(readonly status: ChromeLtsmUnavailableStatus) { super('LINE Chrome assets are unavailable'); this.name = 'ChromeLtsmUnavailableError'; }
}
function chromeLtsmMessage(status: ChromeLtsmUnavailableStatus): string {
  if (status.kind === 'wrong-version') return `偵測到的 LINE Chrome 擴充功能版本（${status.detected.join('、') || '未知'}）與所需的 ${status.required} 不符，無法使用 Chrome 登入。`;
  if (status.kind === 'corrupt') return 'LINE Chrome 安全模組檔案驗證失敗，請重新偵測或重新選擇檔案。';
  return `尚未安裝 LINE Chrome 擴充功能 ${status.required} 的安全模組檔案，請先偵測或選擇檔案。`;
}
const chromeLtsmUnavailable = (requestId: string, status: ChromeLtsmUnavailableStatus): IpcResult =>
  ({ type: 'error', requestId, ok: false, code: CHROME_LTSM_UNAVAILABLE_CODE, message: chromeLtsmMessage(status), retryable: false,
    chromeLtsmStatus: status });
const ADMIN_MONITOR_ONLY = 'ADMIN_MONITOR_ONLY';

function applyProviderAuthStatus(health: HealthService, auth: {
  provider: AgentProvider; status: 'not_installed' | 'logged_out' | 'authenticated' | 'error'; detail?: string;
}): void {
  const authenticated = auth.status === 'authenticated';
  health.setProviderAuthStatus(auth.provider, {
    status: authenticated ? 'logged_in' : auth.status === 'not_installed' ? 'not_installed'
      : auth.status === 'error' ? 'error' : 'logged_out',
    detail: auth.detail ?? null,
  });
}

export { toExternalObservation, sameJsonValue } from './facade/external-monitor/observation.js';
export { recordWorkerDiagnostic, recordKnownServerResult, recordAttachmentServerResult } from './facade/worker-diagnostics/index.js';

/** Production composition root. Every external process and OS effect is supplied explicitly. */
export function createPermissionCommandService(
  repository: Pick<AgentPermissionRepository, 'getExecutionPolicy' | 'setExecutionPolicy' | 'getState' | 'setPermission' | 'setGroupAdmin'>
    & Partial<Pick<AgentPermissionRepository, 'getCommunityRules'>>,
  transport: PermissionCommandTransport,
  onPolicyChanged: () => void,
  locale: Locale | string = 'en',
  onDiagnostic?: (diagnostic: import('@line-agent/contracts').SafeDiagnostic) => void,
  onPermissionsChanged?: () => void,
  groupMembers?: PermissionCommandOptions['groupMembers'],
  acpBots?: PermissionCommandOptions['acpBots'],
  communityChats?: PermissionCommandOptions['communityChats'],
): PermissionCommandService {
  return new PermissionCommandService(repository, transport, { onPolicyChanged, locale, ...(onDiagnostic ? { onDiagnostic } : {}),
    ...(onPermissionsChanged ? { onPermissionsChanged } : {}), ...(groupMembers ? { groupMembers } : {}), ...(acpBots ? { acpBots } : {}),
    ...(communityChats ? { communityChats } : {}) });
}

export async function createConnectedFacade(options: ConnectedFacadeOptions): Promise<DesktopServiceFacade> {
  const cleanup = new StartupCleanup();
  await cleanupStaleManualMedia();
  try {
    const facade = await createConnectedFacadeInternal(options, cleanup);
    cleanup.commit();
    return facade;
  } catch (error) {
    await cleanup.unwind(error);
    throw error;
  }
}

/** Fallback when the gateway does not expose its effective bound; equals the gateway default. */
const DEFAULT_WORKER_RESPONSE_TIMEOUT_MS = 30_000;
// Shutdown: the longest wait for the users of the LINE workers to end before the workers stop.
const WORKER_STOP_GRACE_MS = 5_000;
/** External monitor retry: first delay 30 s, doubled after each failure, at most 10 minutes. */
const MONITOR_RETRY_INITIAL_MS = 30_000;
const MONITOR_RETRY_MAX_MS = 600_000;
/** Transient failure codes only. The codes that need user action (stale authority, changed checkpoint or source) never retry. */
const MONITOR_RETRY_CODES: ReadonlySet<string> = new Set([
  'external_monitor_database_failed', 'external_monitor_reader_failed',
  'external_monitor_reader_startup_failed', 'external_monitor_unknown',
]);

async function createConnectedFacadeInternal(options: ConnectedFacadeOptions, startupCleanup: StartupCleanup): Promise<DesktopServiceFacade> {
  /**
   * The first argument is the safe error code (for example a SQLSTATE) or undefined. It goes into the audit row only.
   * The local diagnostic file keeps its whitelist and never receives it.
   */
  async function recordExternalMonitorDiagnostic(errorCode: string | undefined,
    ...args: Parameters<typeof persistExternalMonitorDiagnostic>): Promise<void> {
    const correlationId = options.audit?.failure({ operation: 'external_monitor', stage: args[4] ?? (args[1] === 'startup' ? 'bootstrap' : 'execute'),
      reason: args[2], category: args[2] === 'external_monitor_database_failed' ? 'persistence_failed'
        : args[2] === 'external_monitor_authority_stale' || args[2] === 'external_monitor_source_changed' ? 'stale_binding' : 'unknown',
      recovery: 'check_configuration',
      ...(errorCode && DIAGNOSTIC_DETAIL_PATTERN.test(`code:${errorCode}`) ? { detail: `code:${errorCode}` } : {}) });
    await persistExternalMonitorDiagnostic(args[0], args[1], args[2], args[3], args[4], args[5],
      () => { options.audit?.failure(diagnosticFailure('external_monitor', 'write')); }, correlationId);
  }
  const runtime = createFacadeRuntime({ onFailure: (diagnostic, identity) => options.audit?.failure(diagnostic, identity) });
  let shutdownPromise: Promise<void> | undefined;
  const manualMediaAdmission = createManualMediaAdmission();
  const externalMonitor = new ExternalMonitorRepository(options.pool);
  /**
   * The official snapshot importer. A failed bootstrap does not stay for the whole app run: when it is missing at the time of a
   * start, `ensureOfficialSnapshotImporter` calls the factory once for that start. A success is kept for later calls.
   */
  let officialImporter = options.officialSnapshotImporter;
  let officialImporterFailure = options.officialSnapshotImporterFailure;
  let officialImporterCreation: Promise<OfficialSnapshotImporter | undefined> | undefined;
  function ensureOfficialSnapshotImporter(): Promise<OfficialSnapshotImporter | undefined> {
    if (officialImporter || !options.createOfficialSnapshotImporter) return Promise.resolve(officialImporter);
    const create = options.createOfficialSnapshotImporter;
    officialImporterCreation ??= create().then((created) => { officialImporter = created; officialImporterFailure = undefined; return created; },
      (error: unknown) => {
        officialImporterFailure = externalMonitorBootstrapReason(error);
        const failed = diagnosticFailure('native_reader', 'bootstrap', error);
        options.audit?.failure(officialImporterFailure ? { ...failed, detail: `reader:${officialImporterFailure}` } : failed);
        return undefined;
      }).finally(() => { officialImporterCreation = undefined; });
    return officialImporterCreation;
  }
  type ExternalImportProgress = NonNullable<import('@line-agent/contracts').LineAccountSummary['externalImportProgress']>;
  const externalImportProgress = new Map<string, ExternalImportProgress>();
  let externalImportOwner: { accountId: string; abort: AbortController; task?: Promise<unknown> } | null = null;
  /**
   * One retry timer for the external monitor. It starts again after a transient failure only.
   * The retry reads local official LINE data through the existing reader and sends nothing to LINE servers.
   */
  let monitorRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let monitorRetryDelayMs = MONITOR_RETRY_INITIAL_MS;
  function clearMonitorRetry(): void {
    if (monitorRetryTimer) clearTimeout(monitorRetryTimer);
    monitorRetryTimer = null;
  }
  function scheduleMonitorRetry(code: string | null | undefined): void {
    if (runtime.isClosing() ||!code || !MONITOR_RETRY_CODES.has(code)) return;
    clearMonitorRetry();
    const delay = monitorRetryDelayMs;
    monitorRetryDelayMs = Math.min(delay * 2, MONITOR_RETRY_MAX_MS);
    monitorRetryTimer = setTimeout(() => {
      monitorRetryTimer = null;
      if (runtime.isClosing() ||externalImportOwner) return;
      void resumeExternalMonitor('auto_retry');
    }, delay);
    monitorRetryTimer.unref();
  }
  /** Shared by the startup resume and the retry timer. A failure schedules the next retry. */
  function resumeExternalMonitor(producer: ExternalMonitorDiagnosticProducer): Promise<void> {
    return track(() => resumeExternalMonitorOnStartup(producer), { operation: 'external_monitor', identity: { background: true }, reportFailure: false })
      .catch((error: unknown) => {
        const stage = error instanceof ExternalMonitorDiagnosticFailure ? error.stage : 'startup';
        const code = classifyExternalMonitorFailure(error, stage);
        void recordExternalMonitorDiagnostic(error instanceof ExternalMonitorDiagnosticFailure ? error.errorCode : safeErrorCode(error),
          options.externalMonitorDiagnosticPath, stage, code, externalMonitorFailureDetail(error),
          error instanceof ExternalMonitorDiagnosticFailure ? error.phase : 'facade_startup_selection', producer);
        console.warn(`[external-monitor] ${producer === 'auto_retry' ? 'retry' : 'startup resume'} failed:`, code);
        scheduleMonitorRetry(code);
      });
  }
  /** At most one read-only official identity read at a time (admin binding preview / confirm). */
  let abortIdentityRead: () => void = () => undefined;
  const recoveryTimers = new Set<ReturnType<typeof setTimeout>>();
  let ownAvatarRefreshScheduler: ReturnType<typeof createOwnAvatarRefreshScheduler> | undefined;
  let unsubscribeAuth: (() => void) | void;
  let unsubscribeWorkerExit: (() => void) | void;
  let unsubscribeEvent: (() => void) | void;
  let unsubscribeBinding: (() => void) | void;
  let unsubscribeRestartBinding: (() => void) | void;
  let unsubscribeModeChange: (() => void) | void;
  let mcpService!: McpService;
  let mcpHttpServer!: McpHttpServer;
  let mcpLocalClients!: McpLocalClients;
  let stopMcpService: () => Promise<void> = async () => undefined;
  let stopMcpHttpServer: () => Promise<void> = async () => undefined;
  let stopAcpBots: () => Promise<void> = async () => undefined;
  let agentService!: AgentService;
  // The app workers of the Codex main Agent (late bound: the MCP service and the Agent service are built before it).
  const agentWorkerRepository = new AgentWorkerRepository(options.pool);
  let agentWorkerService!: AgentWorkerService;
  let stopAgentService: () => Promise<void> = async () => undefined;
  let stopAgentSchedules: () => Promise<void> = async () => undefined;
  let freeMode: FreeModeService | undefined;
  let projectFolders: ProjectFolderService | undefined;
  let delivery!: DeliveryService;
  let stopDelivery: () => Promise<void> = async () => undefined;
  let failoverProbe: ProviderFailoverProbe | null = null;
  let stopLineSend: () => Promise<void> = async () => undefined;
  let attachmentService!: AttachmentService;
  let stopAttachmentService: () => Promise<void> = async () => undefined;
  let stopAttachmentStorageService: () => Promise<void> = async () => undefined;
  let previewService: AttachmentPreviewService | null = null;
  let stopPreview: () => Promise<void> = async () => undefined;
  let attachmentOpenService: AttachmentOpenService | null = null;
  let stopAttachmentOpen: () => Promise<void> = async () => undefined;
  let lineMedia!: LineMediaService;
  let stopLineMedia: () => Promise<void> = async () => undefined;
  let publishSnapshot!: ReturnType<typeof createCoalescedSnapshotPublisher>;
  let accountSourceService: AccountSourceService | null = null;
  let stopPublishSnapshot: () => Promise<void> = async () => undefined;
  let stopContentReprojection: () => Promise<void> = async () => undefined;
  let downloadBridge: OfficialDownloadBridgeService | undefined;
  let stopDownloadBridge: () => Promise<void> = async () => undefined;
  let lineService!: LineService;
  let lineServiceReady = false;
  let monitorDispatchFlight: Promise<void> | null = null;
  function requestMonitorDispatch(): void {
    if (runtime.isClosing() ||!lineServiceReady || monitorDispatchFlight) return;
    monitorDispatchFlight = track(async () => {
      const ready = await options.pool.query<{ account_id: string }>("SELECT account_id FROM line_accounts WHERE product_role='AGENT' AND mode='ACTIVE_CONTROL'");
      for (const row of ready.rows) {
        if (runtime.isClosing() ||!lineService.binding(row.account_id)) continue;
        const receipts = await externalMonitor.listPendingAgentDispatchReceipts(row.account_id,50);
        for (const receipt of receipts) {
          if (runtime.isClosing())return;
          try {
            await lineService.handleMonitorReceipt(receipt);
            await externalMonitor.finishAgentDispatchReceipt(receipt);
          } catch (error) {
            options.audit?.failure(diagnosticFailure('line_ingest','recover',error));
            // One unavailable receipt cannot block independent later messages in this bounded pass.
          }
        }
      }
    }, { operation:'external_monitor',identity:{background:true} }).finally(() => { monitorDispatchFlight=null; });
    void monitorDispatchFlight.catch(() => undefined);
  }
  const monitorDispatchTimer = setInterval(requestMonitorDispatch,1000);
  monitorDispatchTimer.unref();
  startupCleanup.add(() => clearInterval(monitorDispatchTimer));
  startupCleanup.add(clearMonitorRetry);
  // Disposes the memory embedder. It is set when the embedder exists. Both close paths call it before AgentService stops, so no caller waits
  // for the embedder during the drain (an open or a later embed call returns null at once).
  let disposeMemoryEmbedder: () => Promise<void> = async () => undefined;
  startupCleanup.beforeUnwind(async () => {
    runtime.markClosing();
    await disposeMemoryEmbedder();
    clearMonitorRetry();
    manualMediaAdmission.shutdown();
    externalImportOwner?.abort.abort();
    abortIdentityRead();
    const earlyErrors = await runCleanupInOrder([
      () => ownAvatarRefreshScheduler?.shutdown(),
      () => { for (const timer of recoveryTimers) clearTimeout(timer); recoveryTimers.clear(); },
      () => unsubscribeAuth?.(), () => unsubscribeWorkerExit?.(), () => unsubscribeEvent?.(),
      () => unsubscribeBinding?.(), () => unsubscribeRestartBinding?.(), () => unsubscribeModeChange?.(),
    ]);
    const earlyOwners = await Promise.allSettled([
      stopAcpBots, stopMcpHttpServer, stopMcpService, stopLineSend, stopAgentService, stopDelivery, stopDownloadBridge,
      stopAttachmentService, stopAttachmentStorageService, stopLineMedia, stopPreview, stopAttachmentOpen, stopPublishSnapshot, stopContentReprojection,
    ].map((cleanup) => Promise.resolve().then(cleanup)));
    earlyErrors.push(...earlyOwners.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map((result) => result.reason));
    await runtime.drainInFlight();
    const roomErrors = lineServiceReady ? await runCleanupInOrder([() => lineService.idleRoomEffects()]) : [];
    if (earlyErrors.length || roomErrors.length) {
      throw new AggregateError([...earlyErrors, ...roomErrors], 'Startup admission drain encountered cleanup errors');
    }
  });
  startupCleanup.add(() => { for (const timer of recoveryTimers) clearTimeout(timer); recoveryTimers.clear(); });
  function track<T>(work: () => Promise<T>, context: TrackedOperationContext): Promise<T> { return runtime.track(work, context); }
  function admitted<T>(work: () => Promise<T>, context: TrackedOperationContext): Promise<T> { return runtime.admitted(work, context); }
  function onceCleanup(action: () => void | Promise<void>): () => Promise<void> { return runtime.onceCleanup(action); }
  async function stopExternalImportForAccount(accountId: string): Promise<void> {
    clearMonitorRetry();
    const owner = externalImportOwner;
    if (owner?.accountId === accountId) {
      owner.abort.abort();
      await owner.task;
    }
  }
  if (options.runMigrations !== false) await migrate(options.pool, options.migrationDirectory);
  if (options.contentReprojection === true) {
    const reprojection = new ContentReprojectionService(options.pool, {
      onError: (error) => options.audit?.failure(diagnosticFailure('database', 'persist', error)) });
    stopContentReprojection = onceCleanup(() => reprojection.shutdown());
    startupCleanup.add(stopContentReprojection);
    reprojection.start();
  }
  const accounts = new AccountRepository(options.pool);
  const canWriteLine = async (accountId: string): Promise<boolean> =>
    (await accounts.resolveCapabilities(accountId))?.canWriteLine === true;
  const assertLineWriteAllowed = async (accountId: string): Promise<void> => {
    if (!await canWriteLine(accountId)) throw new ManualSendNotStartedError('EXTERNAL_MONITOR_READ_ONLY');
  };
  const catalogRefreshAt = new Map<string, number>();
  const sendLineCommand = async (command: LineWorkerCommand, signal?: AbortSignal): Promise<SendResult> => {
    if (command.type === 'sendText' || command.type === 'reactMessage' || command.type === 'unsendMessage') await assertLineWriteAllowed(command.accountId);
    return options.workers.send(command, signal);
  };
  const messages = new MessageRepository(options.pool);
  /** Stores the relation of a server read in the local contact row. A failure is audited and never changes the result of the caller. */
  const storeContactRelation = async (accountId: string, mid: string, relation: ContactRelation,
    ipcAction: 'addFriendFromChat' | 'readChatMemberCard', requestId: string): Promise<void> => {
    try { await messages.storeContactRelation(accountId, mid, relation); }
    catch (error) { options.audit?.failure({ ...diagnosticFailure('database', 'persist', error), ipcAction }, { accountId, requestId }); }
  };
  const attachmentStorage = new AttachmentStorageRepository(options.pool);
  // One local memory embedder for the injection, the MCP memory tools, the distill save and the backfill. The log has no memory text.
  const memoryEmbedder = options.memoryEmbedder
    ? new LocalMemoryEmbedder({
      workerFile: resolveMemoryEmbedderWorker(options.memoryEmbedder.packaged, path.dirname(fileURLToPath(import.meta.url)), process.resourcesPath),
      modelsDir: options.memoryEmbedder.modelsDirectory,
      log: (message, detail) => console.warn(`[memory-embedder] ${message}`, detail ?? '') })
    : undefined;
  if (memoryEmbedder) disposeMemoryEmbedder = () => memoryEmbedder.dispose();
  // The two memory thresholds come from app_settings and are read at each use, so a change applies without a restart.
  // No value, an invalid value or a failed read gives undefined: the code default applies.
  const memoryThresholdSettings = new SettingsRepository(options.pool);
  const readMemoryThresholds = async (): ReturnType<SettingsRepository['getMemoryThresholds']> => memoryThresholdSettings.getMemoryThresholds().catch(() => ({}));
  const memoryDuplicateThreshold = async (): Promise<number | undefined> => (await readMemoryThresholds()).duplicateThreshold;
  const memoryVectorMinMargin = async (): Promise<number | undefined> => (await readMemoryThresholds()).vectorMinMargin;
  const agents = new AgentRepository(options.pool, { ...(memoryEmbedder ? { memoryEmbedder } : {}), memoryVectorMinMargin });
  const providerQuota = new ProviderQuotaRepository(options.pool);
  // AGY has no quota row (no account source): its login and limit state for the failover router stays in memory.
  const agyAvailability = new AgyAvailability();
  const accountSources = new AccountSourceRepository(options.pool);
  /** The source of a job (its recorded source when it has one), else the effective default source of the provider. */
  const quotaAccount = async (provider: AgentCliProvider, sourceId?: string | null): Promise<{ id: string; kind: 'system' | 'managed' }> => {
    const row = (sourceId ? await accountSources.get(sourceId) : null) ?? await accountSources.effectiveDefault(provider);
    return { id: row.sourceId, kind: row.kind };
  };
  /** The account of a judge call. AGY has no account source: its judge call has no account. */
  const judgeAccount = async (provider: AgentProvider): Promise<{ id: string; kind: 'system' | 'managed' } | undefined> =>
    provider === 'agy' ? undefined : quotaAccount(provider);
  const settings = new SettingsRepository(options.pool);
  const jevUsage = new JevUsageTracker(settings);
  const jevSettings = options.secretStore ? new JevSettings(settings, options.secretStore, jevUsage) : undefined;
  const taskRepository = new AgentTaskRepository(options.pool);
  // The Jev judge of the Agent task message watch. Its unavailable codes are audited without any text (at most once per code in 10 minutes).
  const jevJudge = jevSettings ? new JevTaskJudge({ settings: jevSettings, usage: jevUsage, store: taskRepository,
    onUnavailable: (code) => { options.audit?.failure({ operation: 'agent', stage: 'response', category: code === 'jev_timeout' ? 'timeout' : 'unavailable', recovery: 'retry', detail: code }); } }) : undefined;
  const judgeTaskMessage = async (message: Parameters<JevTaskJudge['judge']>[0]): Promise<JevJudgeResult> =>
    jevJudge ? jevJudge.judge(message) : { kind: 'unavailable', code: 'jev_not_configured' };
  // Link between the normal chat job and the open Agent tasks: a task target gets the chat job, and the task wakes after the job.
  const taskChatLink = new TaskChatLink({ store: taskRepository, jevEnabled: () => settings.getJevEnabled().catch(() => false),
    onError: (error) => { options.audit?.failure(diagnosticFailure('agent', 'execute', error)); } });
  // Toggle of the automatic bridge download for new messages. Default false. Loaded once here and updated on each set.
  const initialExternalBridgeAutoDownload = await settings.getExternalBridgeAutoDownload().catch(() => false);
  // Switch of the add friend from a chat. Default off (a missing row means off); a read error counts as off. Loaded once here and updated on each set; the admission reads the stored value.
  const initialAddFriendBasisEnabled = await settings.getLineAddFriendBasis().catch(() => false);
  // Intervals between two non-live bridge downloads, for each kind. Loaded once here and updated on each set (no restart).
  const initialExternalBridgeDownloadIntervals = await settings.getExternalBridgeDownloadIntervals().catch(() => DEFAULT_DOWNLOAD_BRIDGE_INTERVALS);
  // Switch that allows every Chrome extension download of the bridge. Default false. Loaded once here and updated on each set.
  const initialExternalBridgeDownloadEnabled = await settings.getExternalBridgeDownloadEnabled().catch(() => false);
  let initialConversationSettingsError: string | null = null;
  const initialConversationSettings = await settings.getConversationSettings().catch((error: unknown) => {
    options.audit?.failure(diagnosticFailure('database', 'read', error));
    initialConversationSettingsError = 'Unable to load conversation settings';
    return { attachmentAutoAttemptLimit: 3, showAgentStatusMarkers: true, agentStatusIcons: DEFAULT_AGENT_STATUS_ICONS,
      agentStatusRotationIntervalSeconds: 10 };
  });
  // Resident Claude settings: read once here (no UI). A failed read keeps the defaults.
  const agentRuntime = await settings.getAgentRuntimeSettings().catch((error: unknown) => {
    options.audit?.failure(diagnosticFailure('database', 'read', error));
    return AGENT_RUNTIME_DEFAULTS;
  });
  // Resident limits set in Settings → System: read here and applied on each save. A failed read keeps the defaults.
  const initialAgentResidentLimits = await settings.getAgentResidentLimits().catch((error: unknown) => {
    options.audit?.failure(diagnosticFailure('database', 'read', error));
    return DEFAULT_AGENT_RESIDENT_LIMITS;
  });
  options.agent.setResidentLimits?.({ maxResidents: initialAgentResidentLimits.maxResidents, idleMs: initialAgentResidentLimits.idleMinutes * 60_000 });
  // The values that the IPC dispatch replaces at run time. Every reader reads the value at call time.
  const runtimeSettings = createRuntimeSettings({
    externalBridgeAutoDownload: initialExternalBridgeAutoDownload,
    addFriendBasisEnabled: initialAddFriendBasisEnabled,
    externalBridgeDownloadIntervals: initialExternalBridgeDownloadIntervals,
    externalBridgeDownloadEnabled: initialExternalBridgeDownloadEnabled,
    conversationSettingsError: initialConversationSettingsError as string | null,
    conversationSettings: initialConversationSettings,
    agentResidentLimits: initialAgentResidentLimits,
    settingsTail: Promise.resolve() as Promise<void>,
  });
  // Video and audio use the file interval.
  const bridgeDownloadGapMs = (kind: BridgeKind): number => randomIntervalMs(runtimeSettings.get('externalBridgeDownloadIntervals')[kind === 'image' ? 'image' : 'file']);
  const friendWhitelist = new FriendWhitelistRepository(options.pool);
  const autoresponders = new AutoResponderRepository(options.pool);
  const workspace = options.workspaceAuthority ?? await WorkspaceAuthority.load(settings);
  const admins = new AdminRepository(options.pool);
  const permissionRepository = new AgentPermissionRepository(options.pool);
  const communityGrants = new CommunityMemberGrantRepository(options.pool);
  const chatFolders = new ChatFolderService(permissionRepository, workspace);
  // The summary rules: the packaged default, the editable global copy under userData, and the chat rule `rules/摘要.md` of a chat.
  const summaryGuideChatRule = async (chat: { accountId: string; chatType: string; chatId: string }): Promise<string | null> => {
    try {
      const folder = await chatFolders.resolveExisting(chat.accountId, chat.chatType, chat.chatId);
      return folder ? await readChatSummaryRule(folder.path) : null;
    } catch { return null; }
  };
  const summaryGuide = options.skillsDirectory ? {
    read: async (chat: { accountId: string; chatType: string; chatId: string } | null): Promise<string | null> => {
      const base = await loadLinejsSummarySkill(options.skillsDirectory!, options.userSkillsDirectory);
      if (!base) return null;
      const rule = chat ? await summaryGuideChatRule(chat) : null;
      return rule ? composeSummaryGuide(base, [{ text: rule }]) : base;
    },
    /** The text of a scheduled summary run: the global text and the chat rule of each target chat. */
    forChats: async (chats: ReadonlyArray<{ accountId: string; chatType: string; chatId: string; title: string }>): Promise<string | null> => {
      const base = await loadLinejsSummarySkill(options.skillsDirectory!, options.userSkillsDirectory);
      if (!base) return null;
      const rules: Array<{ title: string; text: string }> = [];
      for (const chat of chats) {
        const text = await summaryGuideChatRule(chat);
        if (text) rules.push({ title: chat.title.trim() || chat.chatId, text });
      }
      return composeSummaryGuide(base, rules);
    },
    write: async (text: string) => options.userSkillsDirectory ? saveLinejsSummarySkill(options.userSkillsDirectory, text) : 'io' as const,
    reset: async () => options.userSkillsDirectory ? resetLinejsSummarySkill(options.skillsDirectory!, options.userSkillsDirectory) : false,
  } : undefined;
  const attachmentBroker = createWindowsAttachmentBroker({ helperPath: options.attachmentBrokerHelperPath ?? resolveWindowsAttachmentBrokerPath() });
  const attachmentStorageService = new AttachmentStorageService({ repository: attachmentStorage, messages, attachmentRoot: options.attachmentRoot,
    windowsSafetyBroker: attachmentBroker,
    chatAttachmentsRoot: async (key) => (await chatFolders.resolveAttachments(key.accountId, key.chatType, key.chatId, 'system:attachment-copy')).attachmentsPath,
    protectedPaths: options.projectFolderProtectedPaths ?? [],
    workspaceRoot: async () => { const inspection = await workspace.inspect(); return inspection.status === 'available' ? inspection.path : inspection.configuredPath; },
    ownChatWorkspaceFolder: async (key) => (await chatFolders.resolveExisting(key.accountId,key.chatType,key.chatId))?.path ?? null,
    onError: (error) => options.audit?.failure(diagnosticFailure('attachment','persist',error)),
    // A chat with 2 or more extra folders: a tool-less judge turn picks the folder of each new attachment.
    // The provider is the one of the chat, the account is the effective default source of that provider, and no session is resumed.
    ...(options.attachmentClassifierDirectory ? { classifierDirectory: options.attachmentClassifierDirectory } : {}),
    classifier: {
      run: async (request) => {
        const agent = options.agent;
        const directory = options.attachmentClassifierDirectory;
        if (!agent.judge || !directory) throw classifierFailure(new Error('Agent support is disabled'));
        let image: Awaited<ReturnType<typeof attachmentStorageService.prepareClassifierImage>> = null;
        try {
          // An AGY chat runs its own AGY judge call (no MCP, every tool refused); there is no fallback to another provider.
          const provider = await resolveChatProvider(settings, (await settings.getConversationAgent(request.key))?.provider);
          const account = await judgeAccount(provider);
          await mkdir(directory, { recursive: true });
          // Only Codex reads an image in the tool-less judge turn. Claude and AGY get the file name and the text only.
          if (provider === 'codex' && request.imageRelativePath) image = await attachmentStorageService.prepareClassifierImage(request.imageRelativePath).catch(() => null);
          const result = await agent.judge({ provider, prompt: buildClassifierPrompt(request.input, image !== null), systemPrompt: CLASSIFIER_SYSTEM_PROMPT,
            workspacePath: directory, timeoutMs: CLASSIFIER_TIMEOUT_MS, ...(account ? { account } : {}), ...(image ? { imagePaths: [image.path] } : {}) });
          return result.text;
        } catch (error) { throw classifierFailure(error); }
        finally { await image?.cleanup(); }
      },
      onFailure: (error) => options.audit?.failure(diagnosticFailure('attachment', 'execute', error)),
    } });
  const diagnostics = options.chatResourceDiagnosticsDirectory
    ? createChatResourceDiagnostics({ appDataDirectory: options.chatResourceDiagnosticsDirectory,
      onSinkFailure: (stage) => options.audit?.failure({ operation: 'chat_resource', stage,
        category: stage === 'queue' ? 'queue_full' : 'persistence_failed', recovery: 'check_configuration' }) }) : undefined;
  let archiveOwner: ChatResourceArchive | undefined;
  let chatResourceStore = options.chatResourceStore;
  if (!chatResourceStore && process.versions.electron && process.platform === 'win32') {
    archiveOwner = new ChatResourceArchive({ workspaceRoot: await workspace.current() });
    chatResourceStore = createChatResourceStoreAdapter({ archive: archiveOwner, folders: chatFolders });
  }
  if (diagnostics) startupCleanup.add(() => diagnostics.shutdown());
  const chatResources = new ChatResourceArchiveService({
    readChatResource: (command, signal) => {
      if (!options.workers.readChatResource) throw new Error('LINE Note and Album reads are unavailable in this worker.');
      return options.workers.readChatResource(command, signal);
    },
    isWritableAccount: canWriteLine,
    ...(chatResourceStore ? { store: chatResourceStore } : {}),
    catalog: new ChatAlbumCatalogRepository(options.pool),
    recordDiagnostic: (record) => {
      const safe = parseChatResourceDiagnostic(record);
      const correlationId = safe?.status === 'failure' && safe.errorCode !== 'CANCELLED' ? options.audit?.failure({
        operation: safe.action, stage: safe.failureStage === 'gateway_admission' ? 'admission'
          : safe.failureStage === 'archive_contains' ? 'archive_contains' : 'response',
        category: safe.errorCode === 'TIMEOUT' ? 'timeout' : 'invalid_response', recovery: 'retry',
        ...(safe.failureCategory ? { reason: safe.failureCategory } : {}),
        ...(safe.failureKind ? { failureKind: safe.failureKind } : {}),
        ...(safe.upstreamStatus === undefined ? {} : { upstreamStatus: safe.upstreamStatus }),
        ...(safe.upstreamCode === undefined ? {} : { upstreamCode: safe.upstreamCode }),
        ...(safe.chatType === undefined && safe.upstreamMessage === undefined ? {} : { detail: [safe.chatType,
          safe.upstreamMessage === undefined ? undefined : safe.upstreamMessage.replace(/[^A-Za-z0-9_.:-]+/g, '_')]
          .filter((part): part is string => part !== undefined).join(':').slice(0, 160) }),
        ...(typeof safe.responseCode === 'number' ? { statusCode: safe.responseCode } : {}) }, { accountId: safe.accountId }) : undefined;
      if (safe) diagnostics?.record({ ...safe, ...(correlationId ? { correlationId } : {}) });
    },
    ...(options.audit ? { audit: options.audit } : {}),
    getBinding: async (accountId) => {
      const binding = await options.workers.binding(accountId);
      if (!binding || typeof binding.transportOwnerId !== 'string' || typeof binding.transportGeneration !== 'number'
        || typeof binding.writeGrantVersion !== 'number') return null;
      return { ...binding, transportOwnerId: binding.transportOwnerId, transportGeneration: binding.transportGeneration,
        writeGrantVersion: binding.writeGrantVersion };
    },
    isCurrentBinding: (binding) => binding.mode === 'ACTIVE_CONTROL' && lineService.isAuthenticatedReady(binding)
      && options.workers.isCurrentActiveControlBinding(binding),
    conversationExists: async (key) => (await options.pool.query('SELECT 1 FROM conversations WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3 LIMIT 1',
      [key.accountId, key.chatType, key.chatId])).rowCount === 1,
    // Read only. The notebook and album notifications (POSTNOTIFICATION rows) of a direct chat carry the "o" + 32 hex chat id in contentMetadata.chatId.
    directHomeChatId: async (key) => (await options.pool.query<{ home: string }>(
      `SELECT COALESCE(raw->'message'->'contentMetadata'->>'chatId', raw->'contentMetadata'->>'chatId') AS home
         FROM messages WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3
          AND COALESCE(raw->'message'->'contentMetadata'->>'chatId', raw->'contentMetadata'->>'chatId') ~ '^o[0-9a-f]{32}$'
        ORDER BY occurred_at DESC LIMIT 1`, [key.accountId, key.chatType, key.chatId])).rows[0]?.home ?? null,
  });
  const reconcileAlbumChat = async (key: ConversationKey, binding: ChatResourceBinding): Promise<void> => {
    let albumCursor: string | null = null;
    const albumCursorRepeats = cursorCycleDetector();
    do {
      let albums: Awaited<ReturnType<typeof chatResources.listAlbums>>;
      try { albums = await chatResources.listAlbums(key, albumCursor, undefined, 'notification', binding); }
      catch (error) {
        if (!options.workers.isCurrentActiveControlBinding(binding)) throw error;
        throw new AlbumArchiveFailure({ action: 'album_list', stage: 'resource_read', code: 'ALBUM_RECONCILIATION_FAILED' });
      }
      for (const album of albums.albums) {
        await archiveAlbumContinuations((cursor, photoIndex) =>
          chatResources.openAlbum(key, album.albumId, undefined, 'notification', binding, cursor, photoIndex));
      }
      albumCursor = albums.nextCursor;
      if (albumCursor !== null && albumCursorRepeats(albumCursor)) throw new AlbumArchiveFailure({ action: 'album_list', stage: 'pagination', code: 'ALBUM_RECONCILIATION_FAILED' });
    } while (albumCursor !== null);
  };
  const albumNotificationTasks = new AlbumNotificationTaskRepository(options.pool);
  const albumTaskRecovery = new Set<string>();
  const albumDispatcher = new AlbumNotificationDispatcher(async (accountId, binding, target, dispatchOptions) => {
    const isCurrent = () => !runtime.isClosing() &&options.workers.isCurrentActiveControlBinding(binding);
    if (!isCurrent()) return null;
    if (dispatchOptions.recover) {
      await albumNotificationTasks.recoverRunning(accountId);
      albumTaskRecovery.add(accountId);
    }
    if (dispatchOptions.backfill) {
      const current = await walkAlbumTaskMessagePages((afterMessageId) => albumNotificationTasks.backfillMissingPage({
        accountId, ...(afterMessageId ? { afterMessageId } : {}), limit: 64,
      }), isCurrent);
      if (!current) return null;
    }
    if (!albumTaskRecovery.has(accountId)) {
      await albumNotificationTasks.recoverRunning(accountId);
      albumTaskRecovery.add(accountId);
    }
    const skipInvalid = (chat?: AlbumNotificationTaskChat) => walkAlbumTaskMessagePages((afterMessageId) =>
      albumNotificationTasks.skipInvalidPage({ accountId, ...(afterMessageId ? { afterMessageId } : {}), limit: 64,
        ...(chat ? { chat } : {}) }), isCurrent);
    const targetTaskChat = target && (target.chatType === 'direct' || target.chatType === 'group' || target.chatType === 'room')
      ? { chatType: target.chatType, chatId: target.chatId } : undefined;
    if (!await skipInvalid(dispatchOptions.sweep ? undefined : targetTaskChat)) return null;
    let nextRetryAt: number | null = null;
    const processChat = async (key: ConversationKey): Promise<'continue' | 'retry' | 'stale'> => {
      if (runtime.isClosing() ||!options.workers.isCurrentActiveControlBinding(binding)) return 'stale';
      const claim = await albumNotificationTasks.claimChat(key);
      if (claim.retryAt !== null) { nextRetryAt = claim.retryAt; return 'retry'; }
      if (!claim.claimed) {
        const taskChat = key.chatType === 'direct' || key.chatType === 'group' || key.chatType === 'room'
          ? { chatType: key.chatType, chatId: key.chatId } : undefined;
        if (taskChat && !await skipInvalid(taskChat)) return 'stale';
        return 'continue';
      }
      if (runtime.isClosing() ||!options.workers.isCurrentActiveControlBinding(binding)) return 'stale';
      try {
        await reconcileAlbumChat(key, binding);
        if (runtime.isClosing() ||!options.workers.isCurrentActiveControlBinding(binding)) return 'stale';
        if (!await albumNotificationTasks.completeClaimedChat(key, binding)) return 'stale';
      } catch (error) {
        chatResources.recordNotificationFailure(key, error);
        const failureContext = albumFailureContextFrom(error);
        const safeCode: AlbumNotificationTaskErrorCode = failureContext?.code ?? (error instanceof Error && error.message === 'ALBUM_ARCHIVE_INCOMPLETE'
          ? 'ALBUM_ARCHIVE_INCOMPLETE' : error instanceof Error && error.message === 'ALBUM_PHOTO_CURSOR_LOOP'
            ? 'ALBUM_PHOTO_CURSOR_LOOP' : 'ALBUM_RECONCILIATION_FAILED');
        const retryAt = await albumNotificationTasks.retryClaimedChat(key, binding, { stage: failureContext ? albumTaskFailureStage(failureContext) : 'archive_scan', code: safeCode });
        if (retryAt === null && !isCurrent()) return 'stale';
        if (retryAt !== null) { nextRetryAt = retryAt; return 'retry'; }
      }
      return 'continue';
    };
    if (!dispatchOptions.sweep && target) {
      const result = await processChat(target);
      if (result === 'stale') return null;
    } else {
      let after: AlbumNotificationTaskChat | undefined;
      for (;;) {
        if (runtime.isClosing() ||!options.workers.isCurrentActiveControlBinding(binding)) return nextRetryAt;
        const page = await albumNotificationTasks.dueChatsPage({ accountId, ...(after ? { after } : {}), limit: 32 });
        if (!page.chats.length) break;
        for (const chat of page.chats) {
          const result = await processChat({ accountId, ...chat });
          if (result === 'stale') return nextRetryAt;
          if (result === 'retry') return nextRetryAt;
          after = chat;
        }
        if (!page.nextChat) break;
      }
    }
    return nextRetryAt ?? await albumNotificationTasks.nextRetryAt(accountId);
  }, async (accountId) => {
    const current = await options.workers.binding(accountId);
    if (!current || current.mode !== 'ACTIVE_CONTROL' || typeof current.transportOwnerId !== 'string'
      || typeof current.transportGeneration !== 'number' || typeof current.writeGrantVersion !== 'number'
      || !lineService.isAuthenticatedReady(current) || !options.workers.isCurrentActiveControlBinding(current)) return null;
    return { ...current, transportOwnerId: current.transportOwnerId, transportGeneration: current.transportGeneration,
      writeGrantVersion: current.writeGrantVersion };
  });
  const chatResourceAdmission = new ChatResourceAccountAdmission(chatResources,
    (binding) => lineService.isAuthenticatedReady(binding) && options.workers.isCurrentActiveControlBinding(binding));
  startupCleanup.add(() => chatResources.shutdown());
  const agentExtensionsRepository = new AgentExtensionsRepository(options.pool, new BackendSecretCodec(options.agentExtensionSecretBackend ?? new DpapiUserSecretBackend()));
  // OAuth login of http MCP servers. The notice to the Primary Admin goes through agentMcpRegistration (created below; set right after it).
  let notifyOAuthLoginRequired: (name: string) => Promise<void> = async () => undefined;
  const mcpOAuth = new McpOAuthService({
    repository: agentExtensionsRepository,
    openExternal: (url) => options.openExternal ? options.openExternal(url) : Promise.reject(new Error('External browser unavailable')),
    notifyLoginRequired: (name) => notifyOAuthLoginRequired(name),
    onChanged: () => { options.publish?.({ type: 'agentExtensionsChanged' }); },
    onError: (error) => { options.audit?.failure(diagnosticFailure('agent', 'execute', error)); } });
  startupCleanup.add(() => mcpOAuth.dispose());
  const agentExtensions = new AgentExtensionsService(
    agentExtensionsRepository,
    () =>({ ...defaultImportLocations(), ...options.agentExtensionImport }), mcpOAuth);
  // Chat work notes: the tools, the 筆記 window and the prompt block of a chat job share this one service.
  const chatNotes = new ChatNotesService({ notes: new ChatNotesRepository(options.pool), folders: permissionRepository });
  // Group todo list: the 待辦 page and the todo tools share this repository. A closed todo is deleted 90 days later (at startup, then daily).
  const todoRepository = new TodoRepository(options.pool);
  // Reply plan of a direct-chat Agent job: the reply tools and AgentService share this one service. The send path (delivery) and the
  // job rows (agents) are read only when a tool runs or a job ends, after both exist.
  // The Output Gate of the Turn runtime (design 14). The Interrupt Controller sets `outputGateSettle.whenSettled` to its
  // `whenSettled(sessionId, timeoutMs)` when it is built (below). Until then it resolves at once.
  const outputGateSettle = { whenSettled: async (_sessionId: string, _timeoutMs: number): Promise<void> => undefined };
  const outputGate = new OutputGate({ pool: options.pool, settle: (sessionId, timeoutMs) => outputGateSettle.whenSettled(sessionId, timeoutMs) });
  const replyPlan = new ReplyPlanService({ items: new ConversationReplyItemsRepository(options.pool),
    getJob: (jobId) => agents.getJob(jobId),
    turnMessageIds: (jobId) => agents.listJobMessageIds(jobId),
    sendInterim: async (jobId, text, firstOfRun, subjectMessageId) => {
      // A reply_item answer goes before the queued progress sends of the chat.
      const outcome = await delivery.sendInterimOutcome(jobId, text, firstOfRun, 'answer', subjectMessageId);
      return outcome === 'dropped' ? 'dropped' : outcome === 'sent';
    },
    appendEvent: (jobId, event) => agents.appendEvent(jobId, event),
    // The first confirmed answer moves the Session of the Turn to RESPONDING (the port checks the Session under its lock).
    segmentSent: async (jobId, segment, meta) => {
      const job = await agents.getJob(jobId);
      if (!job || job.sourceType !== 'line' || !job.turnId || !job.accountId || !job.chatId) return;
      await boundTurnsPort().segmentSent?.({ jobId, turnId: job.turnId, accountId: job.accountId, chatId: job.chatId }, segment, meta);
    },
    report: (error, jobId) => options.audit?.failure(diagnosticFailure('agent', 'execute', error), { jobId }) });
  // Read-only Agent task view (the 任務 page).
  const agentTaskView = new AgentTaskRepository(options.pool);
  const { stopTodoPurge } = createTodoPurge({ todoRepository });
  startupCleanup.add(() => stopTodoPurge());
  // Todo judge: decides the pending candidates of the automatic capture one at a time (a fast, tool-less judge turn in the empty judge folder,
  // on the default provider and its default account). It runs once at startup and after each stored message. A failure leaves the todo open.
  // The Jev judge decides first (same settings, daily limit and usage count as the task judge); the CLI judge is the fallback.
  const todoJudge = new TodoJudgeService({ store: todoRepository,
    ...(jevSettings ? { jev: new JevTodoJudge({ settings: jevSettings, usage: jevUsage,
      onUnavailable: (code) => { options.audit?.failure({ operation: 'agent', stage: 'response', category: code === 'jev_timeout' ? 'timeout' : 'unavailable', recovery: 'retry', detail: code }); } }) } : {}),
    ...(options.agent.judge && options.freeModeJudgeDirectory ? { judge: async ({ prompt, systemPrompt, timeoutMs }) => {
      // An AGY default runs the AGY judge call; there is no fallback to another provider.
      const provider = await resolveDefaultProvider(settings);
      const account = await judgeAccount(provider);
      await mkdir(options.freeModeJudgeDirectory!, { recursive: true });
      return (await options.agent.judge!({ provider, prompt, systemPrompt, workspacePath: options.freeModeJudgeDirectory!, timeoutMs, ...(account ? { account } : {}) })).text;
    } } : {}),
    onSettled: () => { if (!runtime.isClosing())options.publish?.({ type: 'todosChanged' }); },
    onError: (error) => { options.audit?.failure(diagnosticFailure('agent', 'execute', error)); } });
  startupCleanup.add(() => todoJudge.stop());
  todoJudge.kick();
  // Per-chat Agent rules (AGENTS.md, CLAUDE.md, rules/): /rules, the start-of-job sync and the end-of-job protection.
  // A restore is recorded as chat_rules_restored; the bounded diagnostic detail holds the counts.
  const chatRules = new ChatRulesService({ folders: chatFolders, gitExecutable: () => findGitExecutable(),
    onRestored: (info) => { options.audit?.observed('chat_rules_restored', { initiator: 'system',
      ...(info.accountId ? { accountId: info.accountId } : {}), jobId: info.jobId,
      diagnostic: { operation: 'agent', stage: 'cleanup', category: 'unknown', recovery: 'none', outcome: 'recovered',
        detail: `changed:${info.changed}:added:${info.added}:removed:${info.removed}` } }); } });
  const agentJobEnvironment = new AgentJobEnvironmentService({
    chatRules,
    resolvePolicy: (jobId) => resolveJobPolicy(options.pool, jobId),
    resolveExtensions: (scope) => agentExtensions.resolveForRun(scope),
    resolveChatExtensionServers: (key) => agentExtensions.chatServerNames(key),
    getExecutionLevel: async () => (await permissionRepository.getExecutionPolicy()).level,
    resolveProjectFolders: async (key) => await projectFolders?.resolveMounts(key) ?? [],
    mapNetworkDrives: mapNetworkDrivePaths,
    attachmentRoot: async () => options.attachmentRoot,
    folders: chatFolders, workspace });
  const mcpTokens = new McpTokenRepository(options.pool);
  const getMcpLiveLoginBinding = async (accountId: string): Promise<Bound | null> => {
    if ((await accounts.resolveCapabilities(accountId))?.connectionMode !== 'SYSTEM_LOGIN') return null;
    const binding = await options.workers.binding(accountId);
    return !!binding && binding.mode === 'ACTIVE_CONTROL' && lineService.isAuthenticatedReady(binding)
      && options.workers.isCurrentActiveControlBinding(binding) ? binding : null;
  };
  // Single owner of pending interactive tool approvals (memory only, bounded); the renderer only answers by approvalId.
  const approvalBroker = new AgentApprovalBroker({ repository: permissionRepository, resolveWritePathEvidence,
    resolveMemberState: (jobId) => agentJobEnvironment.memberToolState(jobId),
    publish: (event) => {
      if (event.type === 'requested') options.publish?.({ type: 'agentApprovalRequested', approval: event.approval });
      else options.publish?.({ type: 'agentApprovalResolved', approvalId: event.approvalId, jobId: event.jobId, outcome: event.outcome });
    } });
  // Agent LINE send queue (list_send_targets / send_to_target). Built before the MCP service that hands it work; it sends
  // through the same worker gateway and write gate as DeliveryService, and drops its pending items on shutdown.
  // Text that goes to LINE never shows the app data folder or the chat workspace path (the workspace root counts as an app folder).
  const redactLineText = async (text: string, chatWorkspace: string | null): Promise<string> => {
    const root = await workspace.current().catch(() => null);
    return redactAppPaths(text, { chatWorkspace, appRoots: root ? [root] : [] });
  };
  // External MCP sessions and the replies of the Primary Admin (docs/design/external-session-reply.md).
  const externalSessionRepository = new ExternalSessionRepository(options.pool);
  const externalSessionService = new ExternalSessionService({ sessions: externalSessionRepository, messages });
  const agentLineSend = new AgentLineSendService({ messages, canWriteLine, attachmentRoot: options.attachmentRoot,
    sessions: externalSessionRepository,
    redactText: redactLineText,
    workspacePath: async () => workspace.current().catch(() => null),
    projectFolders: (jobId) => agentJobEnvironment.readableProjectFolders(jobId),
    worker: {
      binding: (accountId) => options.workers.binding(accountId),
      waitModeAck: (accountId, mode, timeoutMs) => options.workers.waitModeAck(accountId, mode, timeoutMs),
      send: sendLineCommand,
      ...(options.workers.sendMedia ? { sendMedia: async (command, signal) => {
        await assertLineWriteAllowed(command.accountId); return options.workers.sendMedia!(command, signal); } } : {}),
    },
    ...(options.audit ? { audit: options.audit } : {}) });
  stopLineSend = onceCleanup(() => agentLineSend.shutdown());
  startupCleanup.add(stopLineSend);
  const freeModeStore = new RoomFreeModeRepository(options.pool);
  const scheduleTargets = createAgentScheduleTargetResolver({ messages, pool: options.pool });
  // Scheduled Agent triggers (list/create/update/delete_schedule and the schedules IPC). The Agent room job is submitted through
  // agentService, which is built later; the service only calls it from its tick, which starts after both exist.
  const forwardStore = new ScheduleForwardRepository(options.pool);
  const agentSchedules = new AgentScheduleService({ store: new AgentScheduleRepository(options.pool), targets: scheduleTargets,
    ...(summaryGuide ? { summaryGuide: summaryGuide.forChats } : {}), forwards: forwardStore,
    // Stored targets are account references; they resolve to the live account only at the time of a read or send.
    resolveSendTarget: async (target) => { const live = await resolveSendTarget(options.pool, target); return live ? { ...target, ...live } : null; },
    resolveAccountRef: (accountRef) => resolveAccountRef(options.pool, accountRef),
    primaryAdminChat: async () => {
      const identity = await agents.describeJobIdentity({ sourceType: 'ui', accountId: null, chatType: null, chatId: null });
      return identity.admin ? { accountId: identity.admin.accountId, chatId: identity.admin.chatId, title: identity.admin.name ?? '' } : null;
    },
    submit: (input) => agentService.submitScheduled(input),
    sendSystemText: (input) => agentLineSend.sendSystemText({ runId: input.runId, target: input.target, text: input.text }),
    locale: options.locale ?? 'en',
    // new_messages reads: Main calls the MCP tool itself with the schedule principal (internal:schedule). mcpService is built right after this service.
    readMessages: createScheduleMessageReader((tool, context) => mcpService.callInternalTool(tool, context ?? { sourceType: 'schedule', accountScope: null }),
      (accountRef) => resolveAccountRef(options.pool, accountRef)),
    publish: () => { options.publish?.({ type: 'agentSchedulesChanged' }); },
    // A resident schedule that was edited, disabled or deleted: its old process closes (agentService is built later; the call comes after both exist).
    onResidentRetire: (scheduleId, epoch) => agentService?.retireScheduleResident(scheduleId, epoch),
    onError: (error) => { options.audit?.failure(diagnosticFailure('agent', 'execute', error)); } });
  const scheduleForward=new ScheduleForwardService({store:forwardStore,messages,sender:agentLineSend,
    ...(options.forwardNotify ? {notify:options.forwardNotify} : {}),
    submitAgent:(input)=>agentService.submitScheduled(input),resolveAgentTarget:(target)=>agentSchedules.resolveAgentSendTarget(target),
    publish:()=>options.publish?.({type:'agentSchedulesChanged'}),onError:(error)=>options.audit?.failure(diagnosticFailure('agent','execute',error))});
  // Photo text rules: the local Windows OCR engine reads the photos; ScheduleForwardService then sends the matches.
  const photoText=new PhotoTextService({store:forwardStore,ocr:createPhotoOcrEngine(),
    resolveImage:(relativePath)=>resolveManagedAttachment(options.attachmentRoot,relativePath),
    publish:()=>options.publish?.({type:'agentSchedulesChanged'}),onError:(error)=>options.audit?.failure(diagnosticFailure('agent','execute',error))});
  // Agent task wakes: the service submits task jobs through agentService, which is built later; its tick starts after both exist.
  const agentTasks = new AgentTaskService({ store: new AgentTaskRepository(options.pool),
    submit: (request, jobId) => agentService.submitTask(request, jobId), workspacePath: () => workspace.current(),
    // Admin notices go through the same send path and the same admin chat lookup as the schedule system messages.
    sendSystemText: (input) => agentLineSend.sendSystemText({ runId: input.runId, target: input.target, text: input.text }),
    locale: options.locale ?? 'en',
    primaryAdminChat: () => agentSchedules.primaryAdminChat(),
    onError: (error) => { options.audit?.failure(diagnosticFailure('agent', 'execute', error)); } });
  stopAgentSchedules = onceCleanup(async () => { await photoText.stop(); await scheduleForward.stop(); await agentSchedules.stop(); await agentTasks.stop(); });
  startupCleanup.add(stopAgentSchedules);
  // codex_assist: the Codex CLI does work that the Agent tools cannot do. Offered only when the bridge has `assist`; the account is the effective default Codex source.
  const codexAssist = options.agent.assist
    ? new CodexAssistService({ assist: (request) => options.agent.assist!(request), account: () => quotaAccount('codex'), workspacePath: () => workspace.current().catch(() => null) })
    : undefined;
  // checkpoint_session (port of CliTalkAgent): the Agent says that a task segment is done; the flag sits on the live resident process and the
  // next idle reap distills and clears the resume id. The guards: a live process, 30 Turns, 3600 s since the last checkpoint of the chat.
  const checkpoint = createCheckpointService({
    residentInfos: (predicate) => options.agent.residentInfos?.(predicate) ?? [],
    arm: (key, nowMs) => options.agent.armResidentCheckpoint?.(key, nowMs) ?? false,
    now: () => Date.now() });
  // Agent registration of MCP servers: the four Agent tools and `/擴充 確認` share this one service. The notice goes to the Primary Admin.
  const agentMcpRegistration = new AgentMcpRegistrationService({ repository: agentExtensionsRepository,
    sendSystemText: (input) => agentLineSend.sendSystemText(input),
    primaryAdminChat: async () => { const chat = await agentSchedules.primaryAdminChat(); return chat ? { accountId: chat.accountId, chatId: chat.chatId } : null; },
    onChanged: () => { options.publish?.({ type: 'agentExtensionsChanged' }); agentService?.noteAgentPolicyChanged(); },
    onOAuthDeleted: agentExtensions.revokeDeleted,
    locale: options.locale ?? 'en', onError: (error) => { options.audit?.failure(diagnosticFailure('agent', 'execute', error)); } });
  notifyOAuthLoginRequired = (name) => agentMcpRegistration.notifyLoginRequired(name);
  mcpService = new McpService({ pool: options.pool, tokens: mcpTokens, messages, approvalBroker, lineSend: agentLineSend, mcpExtensions: agentMcpRegistration,
    agentMemory: { checkpoint: (jobId) => checkpoint.request(jobId), duplicateThreshold: memoryDuplicateThreshold, vectorMinMargin: memoryVectorMinMargin, ...(memoryEmbedder ? { embedder: memoryEmbedder } : {}) }, schedules: agentSchedules, tasks: new AgentTaskRepository(options.pool), chatFolders: attachmentStorageService,
    ...(codexAssist ? { codexAssist } : {}),
    ...(options.trashItem ? { deleteFiles: { writableFolders: (jobId: string) => agentJobEnvironment.writableFolders(jobId), trash: options.trashItem } } : {}),
    // save_message_attachment uses the same writable folders as delete_files. attachmentService is created below and is read only when a job calls the tool.
    saveAttachments: { writableFolders: (jobId: string) => agentJobEnvironment.writableFolders(jobId),
      resolveReadyPath: (attachmentId: string) => attachmentService.resolveReadyPath(attachmentId) },
    externalSessions: externalSessionService, externalAttachmentWorkspace: async () => workspace.current().catch(() => null),
    // attachmentService is created below; read_message_attachment reads it only when an Agent job calls the tool.
    jobFileAccess: (jobId) => agentService.runFileAccess(jobId),
    attachments: { recoverFromLocalDownloads: (attachmentId) => attachmentService.recoverFromLocalDownloads(attachmentId), resolveReadyPath: (attachmentId) => attachmentService.resolveReadyPath(attachmentId),
      downloadById: (attachmentId, signal) => attachmentService.downloadById(attachmentId, signal),
      registerDownloadWait: (jobId, attachmentId) => agentService.registerAttachmentWaits(jobId, [attachmentId]),
      // The same integrity object as open and preview. attachmentIntegrity is created below and is read only when a job calls the tool.
      settleMissingReady: async (attachmentId) => {
        const row = await messages.getAttachment(attachmentId);
        if (!row || row.status !== 'ready' || !row.relativePath || !row.sha256 || row.sizeBytes === null) return 'other';
        const settled = await attachmentIntegrity.settle({ attachmentId, accountId: row.accountId, relativePath: row.relativePath, sizeBytes: row.sizeBytes, sha256: row.sha256 }, { kind: 'missing' });
        return settled.action === 'restored' ? 'restored' : settled.action === 'repair_started' ? 'repair_started' : 'other';
      } },
    ...(summaryGuide ? { summaryGuide: { read: summaryGuide.read, write: summaryGuide.write, reset: summaryGuide.reset } } : {}),
    chatRules: { read: (key) => chatRules.read(key), change: (key, change) => chatRules.change(key, change) },
    chatNotes,
    todos: todoRepository,
    replyPlan,
    // start_worker, list_workers and stop_worker of the Codex main Agent; the worker service is built after the Agent service.
    workers: { start: (jobId, title, task) => agentWorkerService.start(jobId, title, task), list: (chat) => agentWorkerService.list(chat),
      stop: (chat, workerId) => agentWorkerService.stop(chat, workerId) },
    onDiagnostic: (diagnostic, identity) => options.audit?.failure(diagnostic, identity),
    ...(chatResourceStore ? { chatResources: createMcpChatResourceArchiveReader(chatResources, diagnostics ? (record) => diagnostics.record(record) : undefined) } : {}),
    getLiveLoginBinding: getMcpLiveLoginBinding,
    onInternalObservation: (jobId, observation) => agentService?.noteMcpObservation(jobId, observation),
    onInternalToolActivity: (jobId, delta) => agentService?.noteToolActivity(jobId, delta) });
  /** Tells subscribers to re-read the execution policy after a successful write. */
  // Every call site is an execution-policy or extension change: resident Claude processes are replaced at their next turn.
  const publishExecutionPolicyChanged = (): void => { options.publish?.({ type: 'agentExecutionPolicyChanged' }); agentService?.noteAgentPolicyChanged(); };
  // Pending approvals settle (cancelled → deny) before MCP admission closes.
  stopMcpService = onceCleanup(async () => { await approvalBroker.close(); await mcpService.shutdown(); });
  startupCleanup.add(stopMcpService);
  mcpHttpServer = new McpHttpServer(mcpService, { unref: true,
    onDiagnostic: () => options.audit?.failure(diagnosticFailure('mcp', 'response')),
    ...(options.mcpHttpPort === undefined ? {} : { port: options.mcpHttpPort }) });
  const userProfile = process.env.USERPROFILE ?? homedir();
  const appData = process.env.APPDATA ?? path.join(userProfile, 'AppData', 'Roaming');
  mcpLocalClients = new McpLocalClients({
    claudeConfigPath: options.mcpLocalClientPaths?.claudeDesktop ?? path.join(appData, 'Claude', 'claude_desktop_config.json'),
    codexConfigPath: options.mcpLocalClientPaths?.codex ?? path.join(process.env.CODEX_HOME ?? path.join(userProfile, '.codex'), 'config.toml'),
    execPath: options.mcpLocalClientExecPath ?? process.execPath,
    bridgePath: options.mcpLocalClientBridgePath ?? (options.mcpLocalClientAppPath
      ? resolveMcpLocalClientBridgePath(options.mcpLocalClientAppPath, options.mcpLocalClientPackaged === true)
      : path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-stdio-bridge.js')),
    getPort: () => mcpHttpServer.status().port });
  // Register before bind so even a failed listen is unwound.
  stopMcpHttpServer = onceCleanup(() => mcpHttpServer.shutdown());
  startupCleanup.add(stopMcpHttpServer);
  await settings.setAppSetting('attachment_root', options.attachmentRoot);

  const auditWorkerStop = (binding: WorkerBinding, stop: () => Promise<void>, initiator: 'user' | 'system' = 'system'): Promise<void> =>
    auditWorkerStopOf(options, binding, stop, initiator);
  const auditSecretClear = (accountId: string, initiator: 'user' | 'system', correlation?: { requestId?: string; loginAttemptId?: string },
    lineTransport?: LineTransportKind): Promise<void> => auditSecretClearOf(options, accountId, initiator, correlation, lineTransport);

  const stopAndClearWorkerBinding = async (accountId: string, initiator: 'user' | 'system'): Promise<void> => {
    const running = await options.workers.binding(accountId) ?? supervisor.binding(accountId);
    const durable = running ?? await accounts.getWorkerBinding(accountId);
    if (running) {
      await auditWorkerStop(running, () => options.workers.stopBinding(running), initiator);
      lineService.unbind(running.workerInstanceId);
      if (supervisor.isCurrent(running) && !supervisor.retireWithinLifecycle(running)) {
        throw new Error('Stopped LINE worker no longer owns active control');
      }
    }
    if (durable && !await accounts.clearStoppedWorkerBinding(durable)) {
      throw new Error('Stopped LINE worker binding changed before compare-clear');
    }
  };

  const health = new HealthService(options.pool, options.workers.health
    ? { status: () => options.workers.health!() }
    : undefined);
  // Counts of the latest bridge verification result of each attachment. They come from the audit rows and are cached for the snapshot.
  const bridgeVerification = createBridgeVerification({ messages, options, isClosing: () => runtime.isClosing(), track, publishSnapshot: () => publishSnapshot() });
  const { bridgeVerificationSummary, recordBridgeVerification } = bridgeVerification;
  // In memory only: LINE phone registration of each signed-in account, read once by the worker after login.
  const phoneRegisteredByAccount = new Map<string, boolean | null>();
  startupCleanup.add(() => bridgeVerification.clearTimers());
  publishSnapshot = createCoalescedSnapshotPublisher(createSnapshotBuilder({ health, options, accounts, settings, externalAdminAuthorized, transportOf,
    externalImportProgress, phoneRegisteredByAccount, bridgeVerificationSummary, runtimeSettings,
    initialImportComplete: (accountId, sourceId, generation) => externalMonitor.readInitialImportComplete({ accountId, sourceId, generation }),
    officialImporter: () => officialImporter,
    externalImportOwner: () => externalImportOwner,
    lineService: () => lineService,
    downloadBridge: () => downloadBridge,
    accountSourceService: () => accountSourceService }), (event) => options.publish?.(event));
  stopPublishSnapshot = onceCleanup(() => publishSnapshot.shutdown());
  startupCleanup.add(stopPublishSnapshot);
  const unsubscribeBuildTrust = options.officialBuildTrust?.onChange(() => {
    if (!runtime.isClosing())void publishSnapshot().catch(() => undefined);
  });
  if (unsubscribeBuildTrust) startupCleanup.add(unsubscribeBuildTrust);
  function publishAgentJobStatus(projection: AgentJobStatusProjection): void {
    // A chat job that ended wakes the tasks that wait for it (the chat already answered). It never fails the status publish.
    try { taskChatLink.onJobStatus(projection); } catch { /* The link keeps its own state. */ }
    // Only LINE jobs have a message status marker; the shared Agent room's jobs ride the snapshot.
    if (projection.sourceType === 'line' && projection.sourceMessageId) options.publish?.({ type: 'agentJobStatusChanged',
      accountId: projection.accountId, chatType: projection.chatType, chatId: projection.chatId, sourceMessageId: projection.sourceMessageId,
      jobId: projection.jobId, status: projection.status, revision: projection.revision });
    if (projection.sourceType === 'line' && projection.sourceMessageId) {
      const messageId=projection.sourceMessageId;
      void track(async () => {
        const aliases=await externalMonitor.listAgentMessageAliases({accountId:projection.accountId,
          messageIds:[messageId],direction:'agent'});
        if (runtime.isClosing())return;
        for (const alias of aliases) if (alias.chatType===projection.chatType && alias.targetChatId===projection.chatId) {
          options.publish?.({type:'agentJobStatusChanged',accountId:alias.monitoredAccountId,chatType:alias.chatType,
            chatId:alias.sourceChatId,sourceMessageId:alias.messageId,jobId:projection.jobId,status:projection.status,revision:projection.revision});
        }
      }, {operation:'line_ingest',identity:{accountId:projection.accountId,background:true}}).catch(() => undefined);
    }
  }
  async function monitorAliasedStatuses(key: ConversationKey, messageIds: readonly string[]) {
    const aliases = (await externalMonitor.listAgentMessageAliases({accountId:key.accountId,messageIds,direction:'monitor'}))
      .filter((alias) => alias.chatType===key.chatType && alias.sourceChatId===key.chatId);
    const statuses: Array<{messageId:string;jobId:string;status:AgentJobStatusProjection['status'];revision:string}> = [];
    const targets = new Map<string,typeof aliases>();
    for (const alias of aliases) {
      const id=JSON.stringify([alias.agentAccountId,alias.chatType,alias.targetChatId]);
      const group=targets.get(id) ?? []; group.push(alias); targets.set(id,group);
    }
    for (const group of targets.values()) {
      const target=group[0]!;
      const rows=await agents.listLineJobStatus({accountId:target.agentAccountId,chatType:target.chatType,chatId:target.targetChatId},group.map((a)=>a.messageId));
      for (const row of rows) if(row.sourceMessageId) statuses.push({messageId:row.sourceMessageId,jobId:row.jobId,status:row.status,revision:row.revision});
    }
    return statuses;
  }
  unsubscribeAuth = options.agent.onAuthStatus?.((auth) => {
    if (runtime.isClosing())return;
    // AGY has no account source: its status (a run that needed a login, or a finished run) goes to the provider status only.
    if (auth.provider === 'agy') {
      agyAvailability.noteAuth(auth.status);
      applyProviderAuthStatus(health, auth);
      void Promise.resolve(publishSnapshot()).catch(() => undefined);
      return;
    }
    const cliProvider = auth.provider;
    const cliAuth = { ...auth, provider: cliProvider };
    if (auth.sourceId !== undefined) accountSourceService?.record(auth.sourceId, cliAuth);
    void (async () => {
      // A status of a source that is not the default of its provider must not replace the provider status.
      if (auth.sourceId !== undefined && auth.sourceId !== (await quotaAccount(cliProvider)).id) return;
      if (auth.status === 'error') options.audit?.failure({ ...diagnosticFailure('provider_auth', 'authenticate'), provider: cliProvider });
      applyProviderAuthStatus(health, cliAuth);
    })().catch(() => undefined).then(() => publishSnapshot()).catch(() => undefined);
  });
  if (unsubscribeAuth) startupCleanup.add(unsubscribeAuth);
  unsubscribeWorkerExit = options.workers.onWorkerExit?.((binding) => {
    lineWatchdog.noteExit(binding);
    chatResourceAdmission.close(binding.accountId, 'The account worker exited.');
    options.audit?.observed('worker_exited', {
      initiator: 'worker', accountId: binding.accountId, workerInstanceId: binding.workerInstanceId,
      reasonCode: 'worker_exit', correlationId: binding.workerInstanceId,
    });
  });
  if (unsubscribeWorkerExit) startupCleanup.add(unsubscribeWorkerExit);
  let skillText: string | undefined;
  const internalMcpLauncher: InternalMcpLauncher = {
    mint: (job) => {
      const transport = mcpHttpServer.status();
      if (!transport.running || !transport.endpoint) return null;
      const { token } = mcpService.internalCapabilities.mint({ jobId: job.jobId, accountId: job.accountId, generation: job.generation,
        approval: job.approval, endpointInstance: mcpHttpServer.endpointInstance });
      return { endpoint: transport.endpoint, token };
    },
    release: (jobId) => mcpService.internalCapabilities.release(jobId),
    bindResident: (input) => {
      const transport = mcpHttpServer.status();
      if (!transport.running || !transport.endpoint) return null;
      const bound = mcpService.internalCapabilities.bindResident({ ...input, endpointInstance: mcpHttpServer.endpointInstance });
      if (bound === null) return null;
      return bound === 'rebound' ? { endpoint: transport.endpoint, rebound: true } : { endpoint: transport.endpoint, token: bound.token };
    },
    releaseResident: (residentKey) => mcpService.internalCapabilities.releaseResident(residentKey),
    endpoint: () => { const transport = mcpHttpServer.status(); return transport.running && transport.endpoint ? transport.endpoint : null; },
    scheduleContext: (sourceRequestId, jobId) => agentSchedules.runContext(sourceRequestId, jobId),
    skill: async () => {
      if (!options.skillsDirectory) return null;
      if (skillText) return skillText;
      const loaded = await loadLinejsMcpSkill(options.skillsDirectory);
      if (loaded) skillText = loaded; // Failed reads are retried on the next launch.
      return loaded;
    },
  };
  let providerQuotaService!: ProviderQuotaService;
  const handleProviderQuotaFailure = async (jobId: string, event: Extract<AgentEvent,{type:'failed'}>, observedAt = new Date().toISOString()): Promise<void> => {
    const failedJob=await agents.getJob(jobId);
    if(!failedJob) return;
    const resetAt=event.quotaRecoveryAt??providerFailureResetAt(event.message,Date.parse(observedAt));
    // AGY has no account source, and the quota state table keys account sources: an AGY limit failure is kept in memory only.
    if(failedJob.provider==='agy') { agyAvailability.noteLimit(resetAt?Date.parse(resetAt):null); return; }
    // The failure belongs to the account source the job ran on (agent_jobs.account_source_id).
    const failedAccount=await quotaAccount(failedJob.provider,await agents.jobAccountSource(jobId));
    await providerQuota.recordQuotaFailure({sourceId:failedAccount.id,kind:'quota_exhausted',observedAt,recoveryAt:resetAt??null,
      evidence:event.message});
  };
  // P5 failover (plan D21 to D26): the router picks the provider and source at the start of each turn.
  const failoverRouting = new ProviderFailoverService({
    settings,
    sources: { list: async () => {
      if (accountSourceService) return accountSourceService.list();
      // No account service (no accounts directory): the stored rows, with no cached login status.
      const rows = await accountSources.list();
      const order = normalizedFallbackOrder(rows);
      return rows.map((row) => ({ id: row.sourceId, provider: row.provider, fallbackEnabled: row.fallbackEnabled,
        isDefault: effectiveDefaultId(rows, row.provider) === row.sourceId, order: order.includes(row.sourceId) ? order.indexOf(row.sourceId) : null,
        status: 'unknown' as const }));
    } },
    quota: providerQuota,
    // AGY is a failover target when its CLI is installed, a run has not reported a login failure, and no limit failure is active.
    agy: { status: async () => {
      const health = await options.agent.health?.('agy');
      if (health !== undefined && !health.installed) return 'not_installed';
      if (agyAvailability.isLoggedOut()) return 'logged_out';
      return health === undefined ? 'unknown' : 'logged_in';
    }, limited: () => agyAvailability.isLimited() },
    agents });
  // The notice goes only to the chat of the job, and only while the original LINE authority and the worker binding still hold.
  const validateJobNotice = async (jobId: string, expected?: WorkerBinding): Promise<Bound | null> => {
    const job = await agents.getJob(jobId);
    if (!job || job.sourceType !== 'line') return null;
    const current = await options.workers.binding(job.accountId);
    if (!current || current.mode !== 'ACTIVE_CONTROL' || current.accountId !== job.accountId
      || current.controlEpoch !== job.creationEpoch || (expected && (current.workerInstanceId !== expected.workerInstanceId || current.controlEpoch !== expected.controlEpoch))
      || !lineService.isAuthenticatedReady(current) || !options.workers.isCurrentActiveControlBinding(current)) return null;
    if (!await providerQuota.validateJobNoticeAuthority({ jobId, accountId: job.accountId, workerInstanceId: current.workerInstanceId, controlEpoch: current.controlEpoch })) return null;
    return current;
  };
  const pendingTurnRepository = new PendingTurnRepository(options.pool);
  const failover: AgentFailover = {
    routing: failoverRouting,
    pendingTurns: pendingTurnRepository,
    // P5 B3b: a continuation of a LINE job must match the worker binding that holds the chat now.
    turns: { store: pendingTurnRepository, currentBinding: async (job) => {
      if (job.sourceType !== 'line') return null;
      const current = await options.workers.binding(job.accountId);
      return current ? { workerInstanceId: current.workerInstanceId, controlEpoch: current.controlEpoch } : null;
    } },
    sendNotice: async (job, text) => {
      // A thread only gets the replies of its own job: no system notice goes to a thread.
      if (job.sourceType !== 'line' || job.chatType === 'thread') return;
      const noticeBinding = await validateJobNotice(job.jobId);
      if (!noticeBinding) return;
      await agentLineSend.sendSystemText({ runId: randomUUID(), target: { accountId: job.accountId, chatType: job.chatType, chatId: job.chatId }, text: systemPrefixed(options.locale ?? 'en', text),
        principalId: 'system:provider_quota',
        validateBeforeSend: async (binding) => binding.accountId === noticeBinding.accountId && binding.workerInstanceId === noticeBinding.workerInstanceId
          && binding.controlEpoch === noticeBinding.controlEpoch && !!await validateJobNotice(job.jobId, noticeBinding) });
    },
  };
  // The Session side of a Turn job needs ConversationService, which is built after AgentService. The real port is bound below, before any job can run.
  let conversationTurnsPort: ConversationTurnsPort | undefined;
  const boundTurnsPort = (): ConversationTurnsPort => {
    if (!conversationTurnsPort) throw new Error('The conversation Turn port is not ready.');
    return conversationTurnsPort;
  };
  const conversationTurns: ConversationTurnsPort = { claimed: (job) => boundTurnsPort().claimed(job), ended: (job) => boundTurnsPort().ended(job),
    segmentSent: async (job, segment, meta) => { await boundTurnsPort().segmentSent?.(job, segment, meta); },
    // Generations and the steer echo of a running Turn job (P2): the real port decides under the Session lock.
    startGeneration: async (job) => await boundTurnsPort().startGeneration?.(job) ?? null,
    replanGeneration: async (job) => await boundTurnsPort().replanGeneration?.(job) ?? null,
    endGeneration: async (generation, status, endReason) => { await boundTurnsPort().endGeneration?.(generation, status, endReason); },
    latestGeneration: async (jobId) => await boundTurnsPort().latestGeneration?.(jobId) ?? null,
    steerEchoed: async (job, generation, messageIds) => { await boundTurnsPort().steerEchoed?.(job, generation, messageIds); },
    steerNotEchoed: async (job, messageIds) => { await boundTurnsPort().steerNotEchoed?.(job, messageIds); } };
  // The distill of the memory (port of CliTalkAgent distill_turns): a background read-only run on the schedule queue, saved by the app.
  // It starts at the idle reap of a resident process and before `/new`; the end of the run is handled in the agent event callback below.
  const sessionDistill = new SessionDistillService({ pool: options.pool, provider: async () => resolveDefaultProvider(settings), workspace,
    ...(memoryEmbedder ? { embedder: memoryEmbedder } : {}),
    duplicateThreshold: memoryDuplicateThreshold, vectorMinMargin: memoryVectorMinMargin,
    kick: () => agentService.kick(AGENT_SCHEDULE_QUEUE_KEY),
    audit: (line) => options.audit?.failure({ ...diagnosticFailure('agent', 'persist', undefined, 'recovered'), detail: line }),
    log: (line) => console.info(line) });
  // Start-up failure: AgentService is stopped by the beforeUnwind step already. The saves in progress end before the pool closes.
  startupCleanup.add(() => sessionDistill.drain());
  // The Turn review (Dialogue State Manager): one tool-less judge turn after a completed direct-chat Turn, on the default provider and its
  // default account, in the empty judge folder (the same wiring as the todo judge). A failure leaves the state unchanged and is audited.
  const turnReview = new TurnReviewService({ pool: options.pool,
    ...(options.agent.judge && options.freeModeJudgeDirectory ? { judge: async ({ prompt, systemPrompt, timeoutMs }) => {
      // An AGY default runs the AGY judge call; there is no fallback to another provider.
      const provider = await resolveDefaultProvider(settings);
      const account = await judgeAccount(provider);
      await mkdir(options.freeModeJudgeDirectory!, { recursive: true });
      return (await options.agent.judge!({ provider, prompt, systemPrompt, workspacePath: options.freeModeJudgeDirectory!, timeoutMs, ...(account ? { account } : {}) })).text;
    } } : {}),
    onError: (error, jobId) => { options.audit?.failure(diagnosticFailure('agent', 'execute', error), { jobId }); },
    log: (line) => console.info(line) });
  startupCleanup.add(() => turnReview.drain());
  agentService = new AgentService(agents, workspace, options.agent,
    async (jobId, event) => {
      if (event.type === 'failed' && event.code === 'PROVIDER_LIMIT') await handleProviderQuotaFailure(jobId,event).catch(()=>undefined);
      if (event.type === 'failed') {
        const code = /^[A-Z][A-Z0-9_]{0,59}$/.test(event.code) ? event.code : 'UNKNOWN';
        const category = event.code === 'MISSING_TERMINAL' || event.code === 'NO_ASSISTANT_TEXT' || event.code === 'EMPTY_REPLY' ? 'invalid_response'
          : event.code === 'INVALID_MODEL' ? 'invalid_input'
          : event.code === 'RESUME_NOT_FOUND' || event.code === 'ALL_SOURCES_EXHAUSTED' || event.code === 'NO_AVAILABLE_SOURCE' ? 'unavailable'
          : event.code === 'CLI_EXIT' ? 'process_exit'
          : event.code === 'AUTH_REQUIRED' || event.code === 'ACCOUNT_NOT_LOGGED_IN' ? 'authentication_required'
          : event.code === 'TIMEOUT' || event.code === 'TURN_STALLED' ? 'timeout' : 'unknown';
        options.audit?.failure({ operation: 'agent',
          stage: event.code === 'BRIDGE_ERROR' ? 'spawn' : 'execute',
          category, recovery: event.code === 'AUTH_REQUIRED' || event.code === 'ACCOUNT_NOT_LOGGED_IN' ? 'check_configuration' : 'retry',
          detail: event.detail ? `${code}:${event.detail}` : code }, { jobId }, 'AGENT_JOB_FAILED');
      }
      if (event.type === 'failed') freeMode?.noteJobFailed(jobId, event.message);
      options.publish?.({ type: 'agentEvent', jobId, event });
      // The end of a distill run: the app parses the output and saves the facts (a job that is not a distill run changes nothing).
      if (event.type === 'completed' || event.type === 'failed' || event.type === 'cancelled') {
        await sessionDistill.handleEvent(jobId, event).catch((error: unknown) => options.audit?.failure(diagnosticFailure('agent', 'persist', error)));
      }
      if (event.type === 'started' || event.type === 'completed' || event.type === 'failed' || event.type === 'cancelled') {
        await publishSnapshot().catch(() => undefined);
      }
    },
    async (jobId) => delivery.deliverCompletedJob(jobId),
    2, 30 * 60 * 1000, 5000, 1,
    async (jobId, key, messageId, reaction) => {
      // A free-mode job is not a reply to its last batch message: no reaction on a member's message.
      if (await freeModeStore.isFreeModeJob(jobId).catch(() => false)) return;
      return lineService.reactToMessage(key, messageId, reaction);
    },
    (job) => mcpService.resolvePromptContext(job),
    (projection) => publishAgentJobStatus(projection),
    internalMcpLauncher, agentJobEnvironment,
    (diagnostic, jobId) => options.audit?.failure(diagnostic, { ...(jobId ? { jobId } : {}) }),
    (chat) => resolveEffectivePersona(settings, chat).then((persona) => persona.description),
    // attachmentService is created below; the resolver reads it only when a LINE reply job runs.
    createReplyContextResolver({ database: options.pool, attachments: { resolveReadyPath: (attachmentId) => attachmentService.resolveReadyPath(attachmentId),
      downloadById: (attachmentId, signal) => attachmentService.downloadById(attachmentId, signal) } }),
    { accountSources, failover, scheduleResident: { plan: (sourceRequestId) => agentSchedules.residentPlan(sourceRequestId) }, attachmentAutoAttemptLimit: () => runtimeSettings.get('conversationSettings').attachmentAutoAttemptLimit, tasks: new AgentTaskRepository(options.pool), ...(options.agentUpgradeNotice ? { upgradeNotice: options.agentUpgradeNotice } : {}), residentTurnTimeoutMs: agentRuntime.turnTimeoutSeconds * 1000, residentStallMs: agentRuntime.turnStallSeconds * 1000,
      // Decision D1: a job with a committed LINE send is never replayed by the self-heal.
      committedLineSends: (jobId) => messages.countJobLineSends(jobId),
      // The Claude sub-agents of a LINE main Agent job (agent_workers).
      workers: agentWorkerRepository,
      // The app workers of a Codex main Agent job: the row at the start and the end of a worker job, and the report of every ended worker.
      workerRuns: { started: (jobId) => agentWorkerService.started(jobId), ended: (jobId, status) => agentWorkerService.ended(jobId, status), settle: () => agentWorkerService.settle() },
      // An interim segment (the text of a step before a tool call) goes out at once through the delivery path of the final reply.
      sendInterimText: (input) => delivery.sendInterim(input.jobId, input.text, input.firstOfRun, input.kind),
      // A job that is interrupted or cancelled: its queued sends are not sent.
      dropQueuedSends: (jobId) => delivery.dropQueuedSends(jobId),
      // A steer echo: the absorbed message is the subject (the reply quote target) of the later sends of the job.
      setJobSubject: (jobId, messageId) => delivery.setJobSubject(jobId, messageId),
      outputGate,
      isFreeModeJob: (jobId) => freeModeStore.isFreeModeJob(jobId),
      // The reply plan: a job that sent a reply_item answer is never replayed; the check at the end queues one follow-up turn.
      replyPlan,
      // Segment mode (spec 14): the setting is read once per job; the runner reads the points and the text of a supplement message.
      segmentMode: () => settings.getConversationSegmentMode(),
      segmentItems: new ConversationReplyItemsRepository(options.pool),
      itemSourceText: async (accountId, messageId) => (await messages.loadTurnMessageContents(accountId, [messageId]))[0]?.text ?? null,
      // The Turn review: writes the Dialogue State after a completed direct-chat Turn and finds the points that the reply did not answer.
      turnReview,
      // The Session side of a job made from a conversation Turn (claim, end of the Turn).
      conversationTurns,
      // The waiting external sessions in the prompt of the Primary Admin's direct-chat job (forward_to_session).
      waitingSessionsSection: (accountId) => externalSessionService.waitingSessionsSection(accountId),
      // The work note of the chat of a LINE job, as a data block after the prompt.
      chatNotesSection: (chat) => chatNotes.promptSection({ accountId: chat.accountId, chatType: chat.chatType as 'direct' | 'group' | 'room', chatId: chat.chatId }),
      // /model: a LINE job uses its chat's model. A room job uses the model of the admin-direct chat while the claim fixed that
      // session for it (the room shares the chat); a room job on its own session has no model and follows the bridge default.
      resolveClaudeModel: async (job) => {
        const chat = job.sourceType === 'line' ? { accountId: job.accountId, chatType: job.chatType, chatId: job.chatId }
          : job.sourceType === 'ui' && job.sessionKey && job.sessionKey.accountId !== null
            ? { accountId: job.sessionKey.accountId, chatType: job.sessionKey.chatType, chatId: job.sessionKey.chatId } : null;
        return chat ? await settings.getConversationClaudeModel(chat) : null;
      },
      // The same chat rule for a Codex job; the Codex model is a free ID.
      resolveCodexModel: async (job) => {
        const chat = job.sourceType === 'line' ? { accountId: job.accountId, chatType: job.chatType, chatId: job.chatId }
          : job.sourceType === 'ui' && job.sessionKey && job.sessionKey.accountId !== null
            ? { accountId: job.sessionKey.accountId, chatType: job.sessionKey.chatType, chatId: job.sessionKey.chatId } : null;
        return chat ? await settings.getConversationCodexModel(chat) : null;
      } });
  // The start gate stays closed (no job is claimed) until the restart gate of the conversation runtime opens (see `restartGate`).
  agentService.closeStartGate();
  if (options.segmentResume) options.segmentResume.check = (request) => agentService.validateResumeSegment(request);
  providerQuotaService = new ProviderQuotaService(async (provider, account) => {
    const raw = await agentService.queryQuota(provider, account);
    // A successful AGY quota read ends the in-memory cooldown of AGY.
    if (provider === 'agy') agyAvailability.noteSuccess();
    return raw;
  });
  if (options.accountsDirectory) {
    accountSourceService = new AccountSourceService({ repository: accountSources, bridge: options.agent, accountsDirectory: options.accountsDirectory,
      quota: providerQuotaService, quotaState: (sourceId) => providerQuota.get(sourceId),
      busySourceIds: async () => new Set((await options.pool.query<{ account_source_id: string }>(
        "SELECT DISTINCT account_source_id FROM agent_jobs WHERE account_source_id IS NOT NULL AND status IN ('queued','running')")).rows.map((row) => row.account_source_id)),
      onChange: () => { if (!runtime.isClosing())void publishSnapshot().catch(() => undefined); },
      onDiagnostic: (code, sourceId) => options.audit?.failure({ ...diagnosticFailure('agent', 'execute'), detail: `${code}:${sourceId}` }) });
  }
  agentService.setStatusRotationIntervalSeconds(runtimeSettings.get('conversationSettings').agentStatusRotationIntervalSeconds);
  // The app workers of the Codex main Agent: start_worker, the end of a worker job, and the report of its result to the main Agent.
  agentWorkerService = new AgentWorkerService({ agents, workers: agentWorkerRepository,
    publish: (projection) => agentService.publishCommittedStatus(projection), kick: (key) => agentService.kick(key),
    stopJobs: (jobIds) => agentService.stopWorkerJobs(jobIds), log: (line) => console.info(line) });
  stopAgentService = onceCleanup(() => agentService.shutdown());
  startupCleanup.add(stopAgentService);
  // A closed resident process (reap, reset, exit) gives its MCP token back.
  const unsubscribeResidentClosed = options.agent.onResidentClosed?.(({ key }) => { internalMcpLauncher.releaseResident?.(key); agentService.forgetRelayTarget(key); });
  if (typeof unsubscribeResidentClosed === 'function') startupCleanup.add(unsubscribeResidentClosed);
  // A result that no LINE job started (a background sub-agent finished) goes to the chat of the last completed LINE job of that resident.
  options.agent.setRelayTarget?.((key) => agentService.hasRelayTarget(key));
  const unsubscribeAutonomousReply = options.agent.onAutonomousReply?.((event) => { void agentService.relayAutonomousReply(event); });
  if (typeof unsubscribeAutonomousReply === 'function') startupCleanup.add(unsubscribeAutonomousReply);
  // A background Claude sub-agent of a LINE main Agent job: register it, close it when it ends, mark it interrupted when its process closes.
  const unsubscribeSubagent = options.agent.onSubagentEvent?.((event) => { void agentService.handleSubagentEvent(event); });
  if (typeof unsubscribeSubagent === 'function') startupCleanup.add(unsubscribeSubagent);
  // The idle and capacity reap of a resident process (CliTalkAgent stream_json_host.rs reap_idle_sessions): Auto-Slim (when its transcript or turn
  // count is over the limit, forget the stored provider session id, so the next turn starts a new, small session instead of a resume), the
  // checkpoint of the Agent (the same cut), and the distill of the Turns that were not distilled yet. A failover, a self-heal, a reset and an
  // exit are not reaps: they do not come here. Every part is best effort.
  const unsubscribeResidentReaped = options.agent.onResidentReaped?.((reaped) => {
    void handleResidentReaped(reaped, {
      slimReason: (event) => slimReason(event.turnsCompleted, transcriptBytes(event.capturedSessionId, reaped.cwd, homeDirectoryFrom(process.env), undefined, reaped.claudeConfigDir),
        { enabled: agentRuntime.autoSlimEnabled, maxTurns: agentRuntime.autoSlimMaxTurns, maxBytes: agentRuntime.autoSlimMaxTranscriptBytes }),
      clearExternalSession: (identity, generation, capturedSessionId, provider) => agents.clearExternalSession(residentSessionKey(identity, provider), generation, capturedSessionId),
      checkpointExecuted: (identity, nowMs) => checkpoint.executed(identity, nowMs),
      distill: (target) => sessionDistill.distill(target),
      audit: (detail) => options.audit?.failure({ ...diagnosticFailure('agent', 'persist', undefined, 'recovered'), detail }),
      now: () => Date.now() }).catch((error: unknown) => options.audit?.failure(diagnosticFailure('agent', 'persist', error)));
  });
  if (typeof unsubscribeResidentReaped === 'function') startupCleanup.add(unsubscribeResidentReaped);
  // A resident spawn at the limit with no reapable resident still runs; the audit gets a diagnostic.
  const unsubscribeResidentCapacity = options.agent.onResidentCapacityExceeded?.(() => {
    try { options.audit?.failure({ ...diagnosticFailure('agent', 'spawn', undefined, 'recovered'), detail: 'resident_capacity_exceeded' }); } catch { /* Diagnostics never change a job. */ }
  });
  if (typeof unsubscribeResidentCapacity === 'function') startupCleanup.add(unsubscribeResidentCapacity);

  attachmentService = new AttachmentService(messages, {
    // An External Monitor account has no worker, so it gets no binding here.
    binding: (accountId) => options.workers.binding(accountId),
    isReady: async (binding): Promise<boolean> => {
      const current = await options.workers.binding(binding.accountId);
      if (!current || current.mode === 'PAUSED' || current.workerInstanceId !== binding.workerInstanceId
        || current.controlEpoch !== binding.controlEpoch) return false;
      if (!lineService.isAttachmentReady(current)) return false;
      return await options.workers.waitModeAck(current.accountId, current.mode, 0);
    },
    download: (command, signal) => options.workers.download(command, signal),
  }, options.attachmentRoot, 4, async (attachmentId) => {
    options.publish?.({ type: 'attachmentChanged', attachmentId });
    void publishSnapshot().catch(() => undefined);
    // A job that waited for this attachment gets ONE download-complete continuation once the attachment is ready, failed or expired (and the job has ended).
    void agentService.settleAttachmentWaits({ attachmentId }).catch(() => undefined);
  }, (error, identity) => options.audit?.failure(parseSafeDiagnostic(error) ?? diagnosticFailure('attachment', 'execute', error), identity), async (accountId) =>
    (await options.pool.query<{ status: string }>('SELECT status FROM line_accounts WHERE account_id=$1', [accountId])).rows[0]?.status === 'connected',
  Math.random, (result) => recordAttachmentServerResult(options, result),
  // One audit row for each reason change of one account. The detail field holds the bounded reason code.
  (accountId, reason) => options.audit?.failure({ operation: 'attachment', stage: 'queue', outcome: 'not_started', detail: reason,
    category: reason === 'ATTACHMENT_WORKER_UNAVAILABLE' || reason === 'BRIDGE_NOT_LOGGED_IN' ? 'authentication_required'
      : reason === 'BRIDGE_DOWNLOAD_DISABLED' || reason === 'BRIDGE_IDENTITY_PENDING' ? 'denied' : 'unavailable',
    recovery: reason === 'ATTACHMENT_WORKER_UNAVAILABLE' || reason === 'BRIDGE_NOT_LOGGED_IN' ? 'relogin'
      : reason === 'ATTACHMENT_WORKER_NOT_READY' || reason === 'BRIDGE_VERIFICATION_PENDING' || reason === 'BRIDGE_IDENTITY_PENDING' ? 'wait'
        : reason === 'BRIDGE_DOWNLOAD_DISABLED' ? 'check_configuration' : 'none' },
  { accountId, initiator: 'system' }, 'ATTACHMENT_DOWNLOAD_OPERATION_FAILED'),
  (key, attachmentId) => attachmentStorageService.onPrimaryReady(key,attachmentId),
  // The bridge is created below. The downloader reads it only when an External Monitor attachment downloads.
  options.downloadBridgeRoot ? {
    downloader: new OfficialDownloadBridgeDownloader({ getLive: () => downloadBridge?.getLive() ?? null, downloadGapMs: bridgeDownloadGapMs }),
    downloadGapMs: bridgeDownloadGapMs,
    store: createBridgeAttachmentStore({ root: options.attachmentRoot, broker: attachmentBroker }),
    isAutoDownloadEnabled: () => runtimeSettings.get('externalBridgeAutoDownload'),
    isDownloadEnabled: () => runtimeSettings.get('externalBridgeDownloadEnabled'),
    isIdentityVerified: () => downloadBridge?.status().identity === 'verified',
    recordVerification: recordBridgeVerification,
  } : undefined,
  // An expired attachment is recovered from the local Downloads folder first. No network is used.
  { downloadsDir: path.join(homedir(), 'Downloads'), store: createBridgeAttachmentStore({ root: options.attachmentRoot, broker: attachmentBroker }) },
  // An External Monitor file is taken from the local official LINE data first. The collector only reads that folder.
  (() => {
    const cacheRoot = defaultOfficialCacheRoot();
    if (!cacheRoot) return undefined;
    return {
      collector: new OfficialCacheCollector({ cacheRoot, store: createBridgeAttachmentStore({ root: options.attachmentRoot, broker: attachmentBroker }),
        // A new 16-byte copy for each call. The collector clears it.
        ...(options.officialThumbKeys ? { thumbKeyProvider: (accountId: string) => options.officialThumbKeys!.getKey(accountId) } : {}) }),
      // Names only. The detail is the source kind. It never holds a key, an id, a name or a path.
      recordExtract: (record: { accountId: string; attachmentId: string; correlationId: string; code: LocalCacheResultCode; sourceKind: 'saved' | 'original' | 'original_preview' | 'thumbnail' | null }): void => {
        if (runtime.isClosing())return;
        options.audit?.observed('local_media_cache_extract', { initiator: 'system', accountId: record.accountId, requestId: record.attachmentId,
          correlationId: record.correlationId, resultCode: record.code,
          diagnostic: { operation: 'attachment', stage: 'read', detail: record.sourceKind ?? 'none', recovery: 'none',
            category: record.code === 'LOCAL_CACHE_READY' || record.code === 'LOCAL_CACHE_THUMB_READY' ? 'unknown' : record.code === 'LOCAL_CACHE_NOT_CACHED' ? 'unavailable'
              : record.code === 'LOCAL_CACHE_KEY_MISSING' ? 'authentication_required' : 'invalid_input' } });
      },
    };
  })());
  stopAttachmentService = onceCleanup(() => attachmentService.shutdown());
  startupCleanup.add(stopAttachmentService);
  stopAttachmentStorageService = onceCleanup(() => attachmentStorageService.shutdown());
  startupCleanup.add(stopAttachmentStorageService);
  attachmentStorageService.start();
  attachmentService.setAutomaticAttemptLimit(runtimeSettings.get('conversationSettings').attachmentAutoAttemptLimit);
  void attachmentService.backfillBlockReasons();
  // One background sweep of the local official LINE data for External Monitor files that are not ready. It does not block the start.
  attachmentService.startOfficialCacheSweep();
  // The thumbnail key of the Primary Admin account is probed at start and again after a LINE build change.
  // Each run probes at most once for each build. A stored key makes the sweep run once more. Errors stay inside the probe.
  const cacheRootForProbe = defaultOfficialCacheRoot();
  if (options.officialThumbKeys && cacheRootForProbe) {
    const thumbProbeAbort = new AbortController();
    startupCleanup.add(() => thumbProbeAbort.abort());
    const thumbProbe = new OfficialThumbKeyProbe({
      keys: options.officialThumbKeys,
      reader: () => ensureOfficialSnapshotImporter(),
      listSources: (accountId, limit) => messages.listRecentExternalThumbnailSources(accountId, limit),
      cacheRoot: cacheRootForProbe,
      onKeyReady: () => { if (!runtime.isClosing())attachmentService.startOfficialCacheSweep(); },
    });
    const runThumbProbe = (): void => {
      if (runtime.isClosing())return;
      void (async () => {
        const admin = await options.pool.query<{ account_id: string }>("SELECT account_id FROM line_accounts WHERE product_role='PRIMARY_ADMIN' LIMIT 1");
        const accountId = admin.rows[0]?.account_id;
        if (accountId) await thumbProbe.probeIfNeeded(accountId, thumbProbeAbort.signal);
      })().catch(() => undefined);
    };
    runThumbProbe();
    const unsubscribeThumbProbe = options.officialBuildTrust?.onChange(runThumbProbe);
    if (unsubscribeThumbProbe) startupCleanup.add(unsubscribeThumbProbe);
  }
  // One repair for every reader of a ready attachment file: a bad file moves its row out of ready and starts a new download.
  const attachmentCopyRestore = createAttachmentCopyRestore({ attachmentRoot: options.attachmentRoot, repository: attachmentStorage,
    chatFolders, getAttachment: (attachmentId) => messages.getAttachment(attachmentId), windowsSafetyBroker: attachmentBroker,
    onDiagnostic: (diagnostic, identity) => options.audit?.failure(diagnostic, identity) });
  const attachmentIntegrity = createAttachmentIntegrity({ repository: messages,
    restoreFromCopy: (record) => attachmentCopyRestore.restoreFromCopy(record),
    attemptLimit: () => runtimeSettings.get('conversationSettings').attachmentAutoAttemptLimit,
    onDiagnostic: (diagnostic, identity) => options.audit?.failure(diagnostic, identity),
    notifyChanged: (attachmentId) => { options.publish?.({ type: 'attachmentChanged', attachmentId }); void publishSnapshot().catch(() => undefined); },
    requeue: async (attachmentId) => {
      const row = await messages.getAttachment(attachmentId);
      if (!row) return false;
      return attachmentService.downloadManually({ accountId: row.accountId, chatType: row.chatType, chatId: row.chatId }, attachmentId);
    } });
  previewService = options.previewPresenter ? new AttachmentPreviewService({ root: options.attachmentRoot,
    integrity: attachmentIntegrity,
    onDiagnostic: (diagnostic, identity) => options.audit?.failure(diagnostic, identity),
    ...(options.previewCacheRoot ? { cacheRoot: options.previewCacheRoot } : {}),
    authority: createRepositoryPreviewAuthority(messages), presenter: options.previewPresenter }) : null;
  stopPreview = onceCleanup(() => previewService?.shutdown());
  if (previewService) startupCleanup.add(stopPreview);
  if (options.openAttachmentPath) {
    attachmentOpenService = new AttachmentOpenService({ root: options.attachmentRoot, integrity: attachmentIntegrity,
      onDiagnostic: (diagnostic, identity) => options.audit?.failure(diagnostic, identity),
      authority: createRepositoryPreviewAuthority(messages), openPath: options.openAttachmentPath,
      viewImage: (attachmentId, requester) => previewService?.open(attachmentId, requester) ?? Promise.resolve(false) });
    stopAttachmentOpen = onceCleanup(() => attachmentOpenService?.shutdown());
    startupCleanup.add(stopAttachmentOpen);
  }
  lineMedia = new LineMediaService({
    onDiagnostic: (diagnostic, identity) => options.audit?.failure(diagnostic, identity),
    ...(options.mediaCacheRoot ? { cacheRoot: options.mediaCacheRoot } : {}),
    loadAttachment: async (key, attachmentId, signal) => previewService?.readImage(attachmentId, key, { senderId: 0 }, 8 * 1024 * 1024, signal) ?? null,
    loadAlbumPhoto: async (key, albumId, photoId, signal) => chatResources.readSavedAlbumPhoto(key, albumId, photoId, signal),
  });
  stopLineMedia = onceCleanup(() => lineMedia.shutdown());
  startupCleanup.add(stopLineMedia);
  const loginAttempts = new Map<string, string>();
  // Login attempt that the worker finished with a 'login' event. The loginAttempts entry stays after login success.
  const completedLoginAttempts = new Map<string, string>();
  /** Binding fields that depend on the login method. DESKTOPWIN adds no field, so its bindings do not change. Every other device adds its value. */
  const transportFields = (lineTransport: LineTransportKind | undefined): { lineTransport?: LineTransportKind } => {
    const kind = resolveLineTransport(lineTransport);
    return kind === 'DESKTOPWIN' ? {} : { lineTransport: kind };
  };
  /** Login method of the account. The marker file in the secret store holds it. If there is no marker, it is DESKTOPWIN. */
  function transportOf(accountId: string): Promise<LineTransportKind> {
    return options.secretStore?.getTransport(accountId) ?? Promise.resolve('DESKTOPWIN' as const);
  }
  /** Null when the login method can start. Otherwise, the reason why CHROMEOS cannot start. Main starts no worker in that case. */
  async function chromeLtsmBlock(lineTransport: LineTransportKind | undefined): Promise<ChromeLtsmUnavailableStatus | null> {
    if (resolveLineTransport(lineTransport) !== 'CHROMEOS') return null;
    const status = await options.chromeLogin?.ltsm.status().catch(() => null);
    if (status?.kind === 'available') return null;
    return status ?? { kind: 'missing', required: CHROME_EXTENSION_VERSION };
  }
  const { adminPairings, scheduleAdminWelcome, runAdminChange } = createAdminPairingFlow({
    options, admins, accounts, settings, runtimeSettings, bridgeVerification, runtime, track,
    supervisor: () => supervisor,
    downloadBridge: () => downloadBridge,
    publishSnapshot: () => publishSnapshot,
    stopExternalImportForAccount, assertLineWriteAllowed, sendLineCommand,
  });
  startupCleanup.add(() => adminPairings.dispose());
  if (options.downloadBridgeRoot) {
    downloadBridge = new OfficialDownloadBridgeService({
      root: options.downloadBridgeRoot,
      onStatus: (status) => {
        if (runtime.isClosing())return;
        options.publish?.({ type: 'adminDownloadBridgeStatus', accountId: status.accountId, state: status.state,
          ...(status.code ? { code: status.code } : {}),
          ...(status.detail ? { detail: status.detail } : {}),
          ...(status.qrImageDataUrl ? { qrImageDataUrl: status.qrImageDataUrl } : {}),
          ...(status.pin ? { pin: status.pin } : {}),
          ...(status.qrExpiresAt !== undefined ? { qrExpiresAt: status.qrExpiresAt } : {}),
          ...(status.identity ? { identity: status.identity } : {}) });
        void publishSnapshot().catch(() => undefined);
      },
      onError: (error) => {
        options.audit?.failure(bridgeDiagnosticFailure('download_bridge', 'execute', error), { background: true });
      },
    });
    stopDownloadBridge = onceCleanup(() => downloadBridge?.close());
    startupCleanup.add(stopDownloadBridge);
  }
  const friendEnrollment = new FriendEnrollmentService({ admins, whitelist: friendWhitelist, accounts, workers: {
    binding: (accountId) => options.workers.binding(accountId),
    isCurrentActiveControlBinding: (binding) => options.workers.isCurrentActiveControlBinding(binding),
    async send(command) { await assertLineWriteAllowed(command.accountId); return options.workers.send(command); },
  }, audit: options.audit, locale: options.locale ?? 'en',
  isGroupAdmin: (accountId, chatType, chatId, memberMid) => isGroupAdmin(options.pool, accountId, chatType, chatId, memberMid),
  async displayName(accountId, chatType, chatId, mid) {
    // Same name rule as the chat list: nickname, then profile name, then the member name stored for the chat.
    const result = await options.pool.query<{ name: string }>(
      `SELECT COALESCE(NULLIF(lc.nickname, ''), NULLIF(lc.display_name, ''), NULLIF(cm.display_name, ''), '') AS name
       FROM (SELECT $4::text AS mid) t
       LEFT JOIN line_contacts lc ON lc.account_id = $1 AND lc.mid = t.mid
       LEFT JOIN conversation_members cm ON cm.account_id = $1 AND cm.chat_type = $2 AND cm.chat_id = $3 AND cm.member_id = t.mid
       LIMIT 1`, [accountId, chatType, chatId, mid]);
    return result.rows[0]?.name || null;
  } });
  const ownQr = new OwnQrService({ admins, accounts, workers: {
    binding: (accountId) => options.workers.binding(accountId),
    isCurrentActiveControlBinding: (binding) => options.workers.isCurrentActiveControlBinding(binding),
    async send(command) { await assertLineWriteAllowed(command.accountId); return options.workers.send(command); },
    ...(options.workers.generateOwnTicket ? { generateOwnTicket: async (command) => {
      await assertLineWriteAllowed(command.accountId); return options.workers.generateOwnTicket!(command); } } : {}),
    ...(options.workers.sendMedia ? { sendMedia: async (command) => {
      await assertLineWriteAllowed(command.accountId); return options.workers.sendMedia!(command); } } : {}),
  }, audit: options.audit, locale: options.locale ?? 'en',
  ticketStore: { get: (accountId) => settings.getLineOwnTicket(accountId),
    set: (accountId, ticketId) => settings.setLineOwnTicket(accountId, ticketId) } });
  const updateCommand = new UpdateCommandService({ admins, accounts, workers: {
    binding: (accountId) => options.workers.binding(accountId),
    isCurrentActiveControlBinding: (binding) => options.workers.isCurrentActiveControlBinding(binding),
    async send(command) { await assertLineWriteAllowed(command.accountId); return options.workers.send(command); },
  }, update: options.updateControl, locale: options.locale ?? 'en' });
  // `/log N`: the raw `audit_logs` and `attachments` rows of the time range (read-only SQL, no projection).
  const logCommand = new LogCommandService({ admins, accounts, workers: {
    binding: (accountId) => options.workers.binding(accountId),
    isCurrentActiveControlBinding: (binding) => options.workers.isCurrentActiveControlBinding(binding),
    async send(command) { await assertLineWriteAllowed(command.accountId); return options.workers.send(command); },
    ...(options.workers.sendMedia ? { sendMedia: async (command) => {
      await assertLineWriteAllowed(command.accountId); return options.workers.sendMedia!(command); } } : {}),
  }, collect: async (sinceTime) => {
    // Every row in range is read: there is no row limit. A failed read fails the export with its real code.
    const since = sinceTime.toISOString();
    const readAudit = options.audit?.listRawSince;
    if (!readAudit) throw new Error('AUDIT_UNAVAILABLE');
    const [auditRows, attachmentRows] = await Promise.all([readAudit(since), messages.listAttachmentsForLog(since)]);
    return { auditRows, attachmentRows };
  }, appVersion: options.appVersion ?? 'unknown', packaged: options.appPackaged ?? false,
  audit: options.audit, locale: options.locale ?? 'en' });
  // `/restart`: asks for a confirmation, then restarts through the desktop lifecycle.
  const restartCommand = new RestartCommandService({ admins, accounts, workers: {
    binding: (accountId) => options.workers.binding(accountId),
    isCurrentActiveControlBinding: (binding) => options.workers.isCurrentActiveControlBinding(binding),
    async send(command) { await assertLineWriteAllowed(command.accountId); return options.workers.send(command); },
  }, restart: options.restartControl, audit: options.audit, locale: options.locale ?? 'en' });
  const roomIsCurrentControl = async (binding: WorkerBinding): Promise<boolean> => {
    const [control, current] = await Promise.all([accounts.getControlState(), options.workers.binding(binding.accountId)]);
    return control.activeAccountId === binding.accountId && control.controlEpoch === binding.controlEpoch
      && !!current && current.mode === 'ACTIVE_CONTROL' && current.workerInstanceId === binding.workerInstanceId
      && current.controlEpoch === binding.controlEpoch
      && await options.workers.waitModeAck(binding.accountId, 'ACTIVE_CONTROL', 0);
  };
  // One validated LINE reply transport shared by room automation and the /權限 dialogue.
  const lineReplyTransport: RoomAutomationTransport = {
    async isAgentAccount(accountId) {
      return (await accounts.getAccount(accountId))?.productRole === 'AGENT';
    },
    async activeBinding(accountId) {
      const current = lineService.binding(accountId);
      return current && await roomIsCurrentControl(current) ? current : null;
    },
    isCurrentControl: roomIsCurrentControl,
    send: (command, signal) => sendLineCommand(command, signal),
  };
  const roomAutomation = new RoomAutomationService(autoresponders, lineReplyTransport);
  // The ACP bot service is built later in this function; the /權限 dialogue reads it through this getter.
  let acpBotsForPermission: AcpBotService | undefined;
  const permissionCommands = createPermissionCommandService(permissionRepository, lineReplyTransport,
    publishExecutionPolicyChanged, options.locale ?? 'en', (diagnostic) => options.audit?.failure(diagnostic),
    () => options.publish?.({ type: 'agentPermissionsChanged' }),
    async (key) => new Set((await messages.listConversationMembers(key)).map((member) => member.mid)),
    () => acpBotsForPermission,
    async (accountId) => (await communityGrants.listPermissionChats(accountId)).map((chat) => ({ chatId: chat.chatId, title: chat.title,
      members: chat.members.map((member) => ({ memberMid: member.memberMid, name: member.name })) })));
  const extensionCommands = new ExtensionCommandService({ store: agentExtensions, confirmations: agentMcpRegistration, sendSystemText: (input) => agentLineSend.sendSystemText(input),
    locale: options.locale ?? 'en', onError: (error) => { options.audit?.failure(diagnosticFailure('agent', 'execute', error)); } });
  // Group free mode: durable window per chat, debounced member messages, one room-member Agent job per batch.
  freeMode = new FreeModeService({ store: freeModeStore,
    roomAvailable: async (key) => (await accounts.getAccount(key.accountId))?.productRole === 'AGENT'
      && (await settings.getConversationAgent(key)) !== null,
    sendSystemText: (input) => agentLineSend.sendSystemText(input), locale: options.locale ?? 'en',
    provider: async (key) => resolveChatProvider(settings, (await settings.getConversationAgent(key))?.provider),
    workspacePath: async () => { const inspection = await workspace.inspect(); return inspection.status === 'available' ? inspection.path : null; },
    kick: (key) => agentService.kick(key),
    persona: (key) => resolveEffectivePersona(settings, key),
    ...(options.agent.judge && options.freeModeJudgeDirectory ? { judge: async (input) => {
      await mkdir(options.freeModeJudgeDirectory!, { recursive: true });
      // The free-mode judge of an AGY chat is an AGY judge call; there is no fallback to another provider.
      return options.agent.judge!({ provider: input.provider, prompt: input.prompt, systemPrompt: input.systemPrompt,
        workspacePath: options.freeModeJudgeDirectory!, timeoutMs: input.timeoutMs, ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}) });
    } } : {}),
    // Codex needs the local-tools permission; the room-member principal usually lacks it, so free mode then runs on Claude.
    canUseProvider: async (key, provider) => provider !== 'codex' || deriveToolPolicy({ principal: { kind: 'user', senderMid: FREE_MODE_MEMBER_ID },
      permissions: await resolveUserPermissions(options.pool, key.accountId, FREE_MODE_MEMBER_ID, { chatType: key.chatType, chatId: key.chatId }) }).localTools,
    interruptJob: (key, jobId) => agentService.stopJob(key, jobId),
    recentConversation: (key, limit) => freeModeStore.recentConversation(key, limit),
    audit: (event) => {
      const identity = { initiator: 'system' as const, accountId: event.key.accountId };
      if (event.type === 'judge_failed') options.audit?.failure(diagnosticFailure('agent', 'execute', event.error));
      else if (event.type === 'judge') {
        // Local main-process log only: the verdict, no message text and no MID. The operational audit keeps safe codes.
        console.info(`[free-mode] judge reply=${event.verdict.reply} urgency=${event.verdict.urgency} held=${event.held} reason=${
          event.verdict.reason.replace(/\s+/g, ' ').replace(/\bu[0-9a-f]{32}\b/g, '[mid]').trim().slice(0, 200)}`);
        options.audit?.observed('free_mode_judge', { ...identity,
          resultCode: event.replying ? 'free_mode_judge_reply' : 'free_mode_judge_no_reply' });
      }
      else if (event.type === 'interrupt') options.audit?.observed('free_mode_interrupt', { ...identity, jobId: event.jobId, resultCode: 'free_mode_interrupted' });
      else options.audit?.observed('free_mode_interrupt', { ...identity, jobId: event.jobId,
        resultCode: `free_mode_interrupt_refused_${event.reason}` as const });
    },
    onError: (error) => { options.audit?.failure(diagnosticFailure('agent', 'execute', error)); } });
  startupCleanup.add(() => freeMode?.stop());
  // /folder: company project folders bound to a chat by the Primary Administrator (docs/architecture/project-folders.md).
  projectFolders = new ProjectFolderService({ store: new ProjectFolderRepository(options.pool),
    sendSystemText: (input) => agentLineSend.sendSystemText(input), locale: options.locale ?? 'en',
    policy: defaultProjectPathPolicy({ homeDirectory: process.env.USERPROFILE ?? homedir(),
      protectedPaths: options.projectFolderProtectedPaths ?? [],
      workspace: async () => { const inspection = await workspace.inspect(); return inspection.status === 'available' ? inspection.path : inspection.configuredPath; } }),
    secondaryStorage: attachmentStorageService,
    onError: (error) => { options.audit?.failure(diagnosticFailure('agent', 'execute', error)); } });
  // Turn gate of the direct chat: the queued chat jobs of the chat stay held until the person finished the turn (Jev question, else a fixed quiet window).
  const jevTurnJudge = jevSettings ? new JevTurnJudge({ settings: jevSettings, usage: jevUsage,
    onUnavailable: (code) => { options.audit?.failure({ operation: 'agent', stage: 'response', category: code === 'jev_timeout' ? 'timeout' : 'unavailable', recovery: 'retry', detail: code }); } }) : undefined;
  // The one Jev turn question: the old turn gate and the conversation Session both use it.
  const judgeTurn = async (key: import('@line-agent/contracts').WritableConversationKey, turnContext: { silenceSeconds: number }): Promise<TurnVerdict | TurnJudgment> => {
    if (!jevTurnJudge) return 'unavailable';
    try {
      const ownMid = (await accounts.getAccount(key.accountId))?.ownMid ?? null;
      const recent = await messages.listRecentChatMessages({ accountId: key.accountId, chatType: key.chatType, chatId: key.chatId,
        beforeOccurredAt: new Date(Date.now() + 60_000).toISOString(), excludeMessageId: '', windowMinutes: 30, limit: 12 });
      if (recent.length === 0) return 'unavailable';
      const result = await jevTurnJudge.judge(recent.map((row) => ({ occurredAt: new Date(row.occurredAt),
        sender: ownMid !== null && row.senderId === ownMid ? 'Agent' : row.senderDisplayName || 'person', kind: row.kind, text: row.text ?? '' })), turnContext.silenceSeconds);
      return result.kind === 'decided' ? { verdict: result.verdict, probability: result.probability } : 'unavailable';
    } catch { return 'unavailable'; }
  };
  const directTurnGate = new DirectTurnGate({
    judge: judgeTurn,
    // Local main-process log only: no message text, no MID, no chat id.
    log: (line) => console.info(line),
    hold: (key) => agentService.holdQueue(key),
    release: (key, releaseOptions) => agentService.releaseQueue(key, releaseOptions),
    // The turn gate holds direct chats only; a thread key never reaches it.
    onTurn: (key, turnMessages) => { if (key.chatType !== 'thread') taskChatLink.settleTurn(key as typeof key & { chatType: Exclude<typeof key.chatType, 'thread'> }, turnMessages); },
    onError: (error) => { options.audit?.failure(diagnosticFailure('agent', 'execute', error)); } });
  startupCleanup.add(() => directTurnGate.dispose());
  // New LINE jobs that a transaction committed (the ingest path and the conversation RESPOND): publish the status for the UI and show AMAZING once.
  function publishCommittedLineStatuses(statuses: ReadonlyArray<{ accountId: string; chatType: import('@line-agent/contracts').ConversationKey['chatType']; chatId: string; sourceMessageId: string | null;
    jobId: string; status: AgentJobStatusProjection['status']; revision: string; freeMode?: boolean }>): void {
    for (const { freeMode, ...projection } of statuses) {
      if (isWritableChatType(projection.chatType)) {
        publishAgentJobStatus({ ...projection, chatType: projection.chatType, sourceType: 'line' });
        // Best effort and detached: a queued LINE job shows AMAZING once; this never blocks or fails ingest.
        try { agentService.noteQueued({ ...projection, chatType: projection.chatType, ...(freeMode === true ? { freeMode } : {}) }); } catch { /* display only */ }
      }
    }
  }
  // Conversation runtime (design 12-b): the Buffer judge and RESPOND of the direct chats. LineService feeds it the live messages of a direct chat.
  // The repository writes every conversation event and gives it one `[conv] event=<type>` line (no message text, no MID, no chat id).
  const conversationRepository = new ConversationRepository(options.pool, { log: (line) => console.info(`[conv] ${line}`) });
  const conversationWiring = createConversationWiring({ messages, settings, admins, friendWhitelist, workspace, taskChat: taskChatLink,
    conversations: conversationRepository });
  // `/stop`, `/new` and the UI actions: the jobs of the chat are cancelled in the database inside the application transaction (with the Session change);
  // the ids are recorded with the LINE command and returned for the physical stop (AgentService.stopChat and resetChat with the ids).
  // Lock order: queue lock, Session row (the caller holds both), provider session rows, then the job rows.
  // `/new` and the UI new session (`includeSharedRoom`) also cancel the jobs of the shared Agent room while the room shares the chat.
  // The Interrupt Controller (CANCEL of a mid-turn message) uses the same function.
  const cancelConversationJobs = async (client: import('pg').PoolClient, key: { accountId: string; chatId: string }, cancelOptions?: { includeSharedRoom?: boolean }): Promise<string[]> => {
    // The close path (`includeSharedRoom`) also creates the missing provider rows here, so the generation bump after the cancel inserts no row.
    await agents.lockChatProviderSessions(client, { chatType: 'direct', chatId: key.chatId },
      cancelOptions?.includeSharedRoom ? { create: { accountId: key.accountId } } : undefined);
    // All jobs of all scopes (the chat, the shared room) first, all pending turns last (lock order: jobs, then pending turns).
    const pendingScopes: FailoverScope[] = [];
    const chatJobs = await agents.cancelConversationJobs({ accountId: key.accountId, chatType: 'direct', chatId: key.chatId }, client, pendingScopes);
    const roomJobs = cancelOptions?.includeSharedRoom ? await agents.cancelSharedRoomJobs(client, key, pendingScopes) : [];
    await agents.supersedePendingTurns(client, pendingScopes);
    return [...chatJobs, ...roomJobs].map((item) => item.jobId);
  };
  // The Interrupt Controller (design 14): a message that comes while a Turn runs.
  // The port is late bound: `agentService` is built before this point, but the wrapper reads it at call time (the same pattern as boundTurnsPort).
  const turnInterruptPort: TurnInterruptPort = {
    steer: (jobId, text, messageIds) => agentService.turnInterruptPort().steer(jobId, text, messageIds),
    interrupt: (jobId, action) => agentService.turnInterruptPort().interrupt(jobId, action),
    stopWorkers: (jobIds) => agentService.stopWorkerJobs(jobIds),
    roomBusy: (jobId) => agentService.turnInterruptPort().roomBusy(jobId),
    isSegmentJob: (jobId) => agentService.isSegmentJob(jobId),
    addItems: (jobId, messages) => agentService.addItems(jobId, messages),
  };
  const jevMidTurnJudge = jevSettings ? new JevMidTurnJudge({ settings: jevSettings, usage: jevUsage }) : undefined;
  // INSERT with an attachment: the files are copied into the job folder (the Turn rule) before the steer; a file that is not ready makes the batch QUEUE.
  const prepareSteerAttachments = createSteerAttachmentPreparer({ database: options.pool,
    attachments: { resolveReadyPath: (attachmentId) => attachmentService.resolveReadyPath(attachmentId) } });
  const interruptController = new InterruptController({
    prepareAttachments: async (input) => {
      const access = agentService.runFileAccess(input.jobId);
      if (!access) return input.messages.some((message) => ['image', 'video', 'audio', 'file'].includes(message.kind)) ? { ready: false } : { ready: true, paths: new Map() };
      return prepareSteerAttachments({ ...input, workspacePath: access.workspacePath });
    },
    repository: conversationRepository, replyItems: new ConversationReplyItemsRepository(options.pool),
    loadMessages: (accountId, messageIds) => conversationWiring.loadTurnMessages(accountId, messageIds),
    judge: jevMidTurnJudge ?? { judge: async () => ({ kind: 'unavailable', code: 'jev_not_configured' }) },
    port: turnInterruptPort, cancelJobs: cancelConversationJobs,
    log: (line) => console.info(line) });
  outputGateSettle.whenSettled = (sessionId, timeoutMs) => interruptController.whenSettled(sessionId, timeoutMs);
  startupCleanup.add(() => interruptController.dispose());
  const conversation = new ConversationService({
    interrupt: interruptController,
    // Gated: no judge starts and no RESPOND runs before the restart gate below is open (messages are stored meanwhile).
    gated: true,
    // `/new`: the close (Session closed, generation + 1), the reset (old jobs cancelled, resident stopped), then the distill of the OLD generation
    // (the command handler of LineService calls it in this order). A job that completed during the reset is in the old generation and is read.
    distillRetired: async (key, retired) => {
      for (const provider of ['claude', 'codex', 'agy'] as const) {
        const generation = retired[provider];
        if (generation !== undefined) await sessionDistill.distill({ kind: 'chat', chatId: key.chatId, provider, generation });
      }
    },
    // The close raises the provider session generation (database value) in the closing transaction. With the command message it also marks the
    // route as applied, so the reset does not raise it again: one `/new` is one increment.
    cancelJobs: cancelConversationJobs,
    bumpGeneration: (client, key, commandMessageId) => agents.bumpConversationGeneration(client, key, commandMessageId),
    repository: conversationRepository, jobs: messages, judge: judgeTurn,
    resolveAdmission: (key, senderId) => conversationWiring.resolveAdmission(key, senderId),
    activeBinding: async (accountId) => {
      const bound = lineService.binding(accountId);
      return bound ? { workerInstanceId: bound.workerInstanceId, controlEpoch: bound.controlEpoch } : null;
    },
    loadTurnMessages: (accountId, messageIds) => conversationWiring.loadTurnMessages(accountId, messageIds),
    turnContext: (key, messageIds) => conversationWiring.turnContext(key, messageIds),
    onJobQueued: async (key, jobId, firstMessageId, status, messageIds) => {
      const chat = { accountId: key.accountId, chatType: 'direct' as const, chatId: key.chatId };
      // The job status for the UI (and the AMAZING reaction), the same path as a job that the ingest made.
      const projection = (await agents.listLineJobStatus(chat, [firstMessageId])).find((item) => item.jobId === jobId);
      if (projection && projection.sourceType === 'line') publishCommittedLineStatuses([projection]);
      if (status === 'queued') agentService.kick(chat);
      // A job that failed at its creation (workspace failure) runs no chat: the rules wake the tasks now. A queued job wakes the tasks at its end
      // (step B5 calls conversationWiring.wakeTurnTasks from the job-end port).
      else for (const messageId of messageIds) taskChatLink.wakeByRules({ ...chat, messageId });
    },
    // A `/new` or UI new session that cancelled an open Turn: the job callback finds a closed Session, so the tasks of the Turn wake here.
    onTurnEnded: (turn) => conversationWiring.wakeTurnTasks(turn),
    // Local main-process log only: `[conv]` lines have no message text, no MID and no chat id (the same writer as the reply plan).
    log: (line) => console.info(line) });
  startupCleanup.add(() => conversation.dispose());
  // The Session side of a Turn job. The end of a Turn wakes the tasks of the Turn (the Session is already moved).
  const conversationPortDeps: ConversationRuntimePortDeps = {
    repository: conversationRepository, service: conversation, jobs: agents,
    failoverEnabled: () => failoverRouting.enabled(),
    isJobActive: (jobId) => agentService.isJobActive(jobId),
    onTurnEnded: (turn) => conversationWiring.wakeTurnTasks(turn),
    // A generation that starts judges the messages that came before it existed.
    interrupt: interruptController,
    log: (line) => console.info(line) };
  conversationTurnsPort = createConversationTurnsPort(conversationPortDeps);
  const { stopPeriodicWork, isStopped, startConversationSettle, skillTidyTask, memoryBackfillTask } = createPeriodicWork({
    options, conversationPortDeps, memoryEmbedder, isClosing: () => runtime.isClosing() });
  startupCleanup.add(stopPeriodicWork);
  // The restart gate. Until it is open: the Agent service claims no job (start gate), the conversation service starts no judge and runs no
  // RESPOND (messages are stored), the delivery service sends nothing, and the periodic settle does not run. The pass: interrupted-state
  // recovery, pending-turn recovery, the restart settle, the pending commands, the Session recovery. A failed step is retried
  // with the judge timing (5 fast tries, then every 60 s) from that step on. The gate opens only after the last step succeeded.
  const restartGate = createRestartGate({
    steps: [
      // Running jobs become `interrupted` and `sending` deliveries become `unknown`. It is the first step: every later step reads that state.
      { name: 'interrupted_state', run: () => agents.recoverInterruptedState().catch((error: unknown) => {
        options.audit?.failure(diagnosticFailure('agent', 'recover', error));
        throw error;
      }) },
      // Claude sub-agents that were running when the app stopped are interrupted (the app stop could not write them).
      { name: 'worker_subagents', run: () => agentWorkerRepository.interruptRunningSubagents().then((count) => {
        if (count > 0) console.info(`[worker] end kind=claude_subagent status=interrupted count=${count}`);
      }).catch((error: unknown) => {
        options.audit?.failure(diagnosticFailure('agent', 'recover', error));
        throw error;
      }) },
      // CliTalkAgent PendingFailoverStore load path (TODO 5.8): a turn that was replaying at the restart needs a confirmation.
      { name: 'pending_turns', run: () => pendingTurnRepository.recoverAfterRestart().catch((error: unknown) => {
        options.audit?.failure(diagnosticFailure('agent', 'recover', error));
        throw error;
      }) },
      { name: 'settle', run: () => settleConversationTurns(conversationPortDeps, { restart: true }) },
      // The pending (unapplied) `/stop` and `/new` commands apply here, in arrival order, before the gate opens: no judge, RESPOND or claim has run.
      // It comes after the settle on purpose: a job that the settle put back to queued is then cancelled by the command that came after it.
      { name: 'commands', run: () => lineService.applyPendingCommands() },
      { name: 'recover', run: () => conversation.recover() },
    ],
    onOpen: () => {
      if (isStopped()) return;
      conversation.openGate();
      agentService.openStartGate();
      delivery.openGate();
      startConversationSettle();
      skillTidyTask.start();
      // The model loads in the worker; the first backfill run (at once) returns while it is not ready.
      memoryEmbedder?.start();
      memoryBackfillTask.start();
    },
    // The queued jobs are claimed now (the pumps that asked for a start meanwhile already started). A failed scan is retried until it works.
    // The attachment waits of jobs that ended before the restart and whose attachment settled meanwhile (a handled wait never runs again).
    afterOpen: [{ name: 'queued_jobs', run: () => agentService.recoverQueued() }, { name: 'attachment_waits', run: () => agentService.settleAttachmentWaits() },
      // The workers whose job ended before the restart (interrupted or never written) are closed, and every waiting worker report is settled.
      { name: 'worker_reports', run: () => agentWorkerService.recover() }],
    isClosing: () => runtime.isClosing(),
    schedule: (run, delayMs) => {
      const timer = setTimeout(() => { recoveryTimers.delete(timer); run(); }, delayMs);
      timer.unref?.();
      recoveryTimers.add(timer);
    },
    log: (line) => console.warn(line) });
  // ACP external bots (docs/architecture/acp-bots.md). The bot reply, the tool question and the notices use the system send path of the Agent account.
  const acpBots = new AcpBotService({
    pool: options.pool,
    sendText: (input) => agentLineSend.sendSystemText(input),
    primaryAdminChat: async () => {
      const chat = await agentSchedules.primaryAdminChat();
      return chat ? { accountId: chat.accountId, chatId: chat.chatId } : null;
    },
    mcpEndpoint: () => { const transport = mcpHttpServer.status(); return transport.running ? transport.endpoint : null; },
    readAttachment: async (attachmentId) => {
      const item = await messages.getAttachment(attachmentId);
      if (!item) return null;
      return { name: item.name, kind: item.kind, mimeType: item.mimeType, sizeBytes: item.sizeBytes, path: await attachmentService.resolveReadyPath(attachmentId).catch(() => null) };
    },
    downloadAttachment: (attachmentId, signal) => attachmentService.downloadById(attachmentId, signal),
    audit: options.audit,
    locale: options.locale ?? 'en',
    onError: (error) => options.audit?.failure(diagnosticFailure('agent', 'execute', error)),
  });
  acpBotsForPermission = acpBots;
  stopAcpBots = onceCleanup(() => acpBots.shutdown());
  startupCleanup.add(stopAcpBots);
  lineService = new LineService(accounts, messages, settings,
    { send: async (command) => { await sendLineCommand(command); } }, agentService, options.secretStore, attachmentService,
    async (envelope, secretCandidate, ownMid, capturedBinding) => {
      const postNotificationSubtype = nativePostNotificationSubtype(envelope);
      if (!runtime.isClosing() && capturedBinding?.mode === 'ACTIVE_CONTROL' && postNotificationSubtype === 'album') {
        const current = await options.workers.binding(envelope.accountId);
        const archiveBinding = asChatResourceBinding(current);
        if (archiveBinding && sameCapturedBinding(archiveBinding, capturedBinding)) {
          const key = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId } as const;
          try {
            if (await albumNotificationTasks.enqueueCommitted({ ...key, messageId: envelope.messageId })) {
              albumDispatcher.request(key, archiveBinding);
            }
          } catch {
            chatResources.recordNotificationFailure(key, new Error('ALBUM_TASK_PERSIST_FAILED'));
            albumDispatcher.recover(envelope.accountId, archiveBinding);
          }
        }
      }
      const paired = await adminPairings.consume(envelope);
      if (paired) {
        void publishSnapshot().catch(() => console.warn('[admin-pairing] snapshot publish failed'));
        scheduleAdminWelcome(envelope.accountId, envelope.chatId);
      }
      const change = await adminPairings.consumeChange(envelope);
      if (change.kind === 'apply') runAdminChange(envelope.accountId, change.apply);
      const enrolled = await friendEnrollment.handle(envelope, secretCandidate, ownMid, capturedBinding);
      const ownQrHandled = await ownQr.handle(envelope, ownMid, capturedBinding);
      const updateHandled = await updateCommand.handle(envelope, ownMid, capturedBinding);
      const logHandled = await logCommand.handle(envelope, ownMid, capturedBinding);
      const restartHandled = await restartCommand.handle(envelope, ownMid, capturedBinding);
      return paired || change.kind !== 'ignored' || enrolled || ownQrHandled || updateHandled || logHandled || restartHandled;
    }, admins, workspace, roomAutomation, friendWhitelist,
    // The restart classifier runs first on purpose: it must see every text of the sender to end an open question
    // (a `/` reply ends it and returns false, so the other classifiers still run). A `||` chain stops at the first true.
    async (envelope, candidate, ownMid) => await restartCommand.classify(envelope, ownMid)
      || adminPairings.classify(envelope)
      || await friendEnrollment.classify(envelope, candidate, ownMid)
      || await ownQr.classify(envelope, ownMid)
      || await updateCommand.classify(envelope, ownMid)
      || await logCommand.classify(envelope, ownMid),
    publishCommittedLineStatuses, permissionCommands,
    (changes) => {
      if (runtime.isClosing())return;
      void track(async () => {
        for (const change of changes) {
          const conversation = await health.conversation(change.key);
          if (conversation) options.publish?.({ type: 'messageStored', key: change.key, messageId: change.messageId, conversation });
        }
        todoJudge.kick();
      }, { operation: 'line_ingest', identity: { ...(changes[0] ? { accountId: changes[0].key.accountId } : {}), background: true } }).catch(() => undefined);
    }, options.locale ?? 'en', (diagnostic) => options.audit?.failure(diagnostic), freeMode, projectFolders,
    // A thread only gets the replies of its own job: a system text to a thread is refused.
    (input) => input.target.chatType === 'thread' ? Promise.resolve({ status: 'failed' as const, code: 'send_target_invalid' as const })
      : agentLineSend.sendSystemText({ ...input, target: { ...input.target, chatType: input.target.chatType } }),
    async (snapshot) => providerQuota.saveSnapshot({ sourceId: snapshot.sourceId ?? snapshot.provider, requestedAt: snapshot.requestedAt,
      fetchedAt: snapshot.fetchedAt, stale: snapshot.stale, snapshot }), providerQuotaService,
    (sourceId) => providerQuota.get(sourceId), () => accountSources.list(),
    async (routeKey) => await settings.getAgentAutoFailoverEnabled() ? agents.getRoute(routeKey) : null,
    externalSessionService, chatRules,
    (key, senderMid) => isGroupAdmin(options.pool, key.accountId, key.chatType, key.chatId, senderMid),
    async (probe) => {
      // Jev mode (the flag of jev_settings): the judge decides. Unavailable (or no judge) keeps the rules result. Rules mode: the rules result.
      if (!await settings.getJevEnabled().catch(() => false)) return taskRepository.matchesOpenTaskTrigger(probe);
      if (!await taskRepository.isAgentAccount(probe.accountId)) return false;
      // A message that matches a message trigger by the rules always belongs to the task, also when Jev chose another task or none.
      if (await taskRepository.matchesOpenTaskTrigger(probe)) return true;
      const judged = await judgeTaskMessage({ accountId: probe.accountId, chatType: probe.chatType, chatId: probe.chatId,
        ...(probe.messageId ? { messageId: probe.messageId } : {}), senderId: probe.senderId, text: probe.text, ...(probe.kind ? { kind: probe.kind } : {}),
        replyToMessageId: probe.replyToMessageId, occurredAt: new Date() });
      return judged.kind === 'task' ? true : judged.kind === 'none' ? false : taskRepository.matchesOpenTaskTrigger(probe);
    },
    async (message) => {
      // After the ingress commit. Rules mode wakes inside the ingress, so nothing is left to do here (a startup message is the exception: the ingress does not wake for it).
      const source = { accountId: message.accountId, chatType: message.chatType, chatId: message.chatId, messageId: message.messageId };
      if (!await settings.getJevEnabled().catch(() => false)) {
        if (message.startup !== true || !await taskRepository.isAgentAccount(message.accountId)) return;
        for (const match of await taskRepository.matchStoredMessage(source, { triggerNotAfterMessage: true })) await taskRepository.addMessageWake(match.taskId, source, { triggerId: match.triggerId, judge: { by: 'rules' }, triggerNotAfterMessage: true });
        return;
      }
      if (!await taskRepository.isAgentAccount(message.accountId)) return;
      const judged = await judgeTaskMessage(message);
      if (judged.kind === 'task') await taskRepository.addMessageWake(judged.taskId, source, { judge: { by: 'jev', probability: judged.probability }, triggerNotAfterMessage: message.startup === true });
      if (judged.kind !== 'unavailable') {
        // A message that matches a message trigger by the rules wakes that task, also when Jev chose another task or none.
        const rulesWoken = await wakeRulesMatchedTasks(taskRepository, source, judged, message.startup === true);
        // Drift and related information (a startup message is old: no drift or information action). A failure here never changes the wake above.
        if (message.startup !== true) {
          try { await applyJevExtras(taskRepository, { ...source, senderId: message.senderId }, judged, judged.kind === 'task' ? judged.taskId : null, rulesWoken); }
          catch (error) { options.audit?.failure(diagnosticFailure('agent', 'execute', error)); }
        }
        return;
      }
      // Jev is unavailable: the rules match of the stored message wakes the tasks (fallback).
      for (const match of await taskRepository.matchStoredMessage(source, { triggerNotAfterMessage: message.startup === true })) {
        await taskRepository.addMessageWake(match.taskId, source, { triggerId: match.triggerId, judge: { by: 'rules', fallback: judged.code }, triggerNotAfterMessage: message.startup === true });
      }
    }, options.appVersion,
    new TodoCommandService({ store: todoRepository, onChanged: () => { if (!runtime.isClosing())options.publish?.({ type: 'todosChanged' }); } }),
    directTurnGate, taskChatLink, conversation, extensionCommands, acpBots, communityGrants);
  // The `/status` line shows whether AGY is installed (the executable resolver; no AGY process starts).
  if (options.agent.health) lineService.agyInstalled = async () => (await options.agent.health!('agy')).installed;
  lineServiceReady = true;
  delivery = new DeliveryService(agents, {
    binding: (accountId) => options.workers.binding(accountId),
    waitModeAck: (accountId, mode, timeoutMs) => options.workers.waitModeAck(accountId, mode, timeoutMs),
    send: sendLineCommand,
  }, canWriteLine, (diagnostic, identity) => options.audit?.failure(diagnostic, identity), redactLineText, outputGate);
  // A delivery claim (`pending` → `sending`) before the interrupted-state recovery would be reset to `unknown`: the service waits for the restart gate.
  delivery.closeGate();
  stopDelivery = onceCleanup(() => delivery.shutdown());
  startupCleanup.add(stopDelivery);
  // Queued jobs are reclaimed only after the MCP listener is bound (see below) so their capability can be minted.
  /** One bound for child boot/first ack and for draining in-flight sends: the gateway's own response bound. */
  const workerBoundMs = options.workers.responseTimeoutMs ?? DEFAULT_WORKER_RESPONSE_TIMEOUT_MS;
  /** Waits for the mode ack within the boot bound; records one System Errors failure on a real timeout. */
  const waitModeAckReportingTimeout = async (binding: Bound, mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY',
    signal: AbortSignal | undefined, operation: 'line_ingest' | 'delivery'): Promise<boolean> => {
    if (await options.workers.waitModeAck(binding.accountId, mode, workerBoundMs)) return !signal?.aborted;
    if (signal?.aborted || runtime.isClosing()) return false;
    const current = await options.workers.binding(binding.accountId);
    if (signal?.aborted || runtime.isClosing() || !current || current.workerInstanceId !== binding.workerInstanceId
      || current.controlEpoch !== binding.controlEpoch || current.mode !== mode) return false;
    options.audit?.failure(diagnosticFailure(operation, 'response', Object.assign(new Error('Worker mode acknowledgement timed out'), { name: 'TimeoutError' })),
      { accountId: binding.accountId, workerInstanceId: binding.workerInstanceId, initiator: 'system', background: true });
    return false;
  };
  const supervisedWorker = (binding: Bound) => ({
    send: async (command: LineWorkerCommand) => { await options.workers.send(command); },
    waitModeAck: (mode: Bound['mode'], timeoutMs: number) => mode === 'PAUSED' ? Promise.resolve(false)
      : options.workers.waitRawModeAck?.(binding.accountId, mode, timeoutMs) ?? options.workers.waitModeAck(binding.accountId, mode, timeoutMs),
    killAndWait: () => auditWorkerStop(binding, () => options.workers.stopBinding(binding)),
  });
  const supervisor = new AccountSupervisor(accounts, {
    spawn: async (accountId, workerInstanceId, controlEpoch, mode) => {
      const lineTransport = await transportOf(accountId);
      const block = await chromeLtsmBlock(lineTransport);
      if (block) throw new ChromeLtsmUnavailableError(block);
      const binding: Bound = { accountId, workerInstanceId, controlEpoch, mode, ...transportFields(lineTransport) };
      await options.workers.start(accountId, binding);
      try {
        if (!bindsOnStart) await lineService.bind(binding);
      } catch (error) {
        await auditWorkerStop(binding, () => options.workers.stopBinding(binding)).catch(() => undefined);
        lineService.unbind(binding.workerInstanceId);
        throw error;
      }
      return supervisedWorker(binding);
    },
  }, workerBoundMs, (phase, target) => health.setSwitchPhase(phase, target), (jobId) => options.agent.cancel(jobId),
    (projection) => agentService.publishCommittedStatus(projection), workerBoundMs);

  // One reconnect sequence per account for all automatic reconnects and restarts (gateway restart policy, restart restore, watchdog).
  // Startup and user logins are not counted. main.ts passes the same object to the gateway restart policy.
  const reconnectSequence = options.reconnectSequence ?? createReconnectSequence();
  const { releaseAccountSession, recoverPendingAfterReady, restoreRestartedBinding, startStoredAccount, attemptStartupAutoLogin, scheduleStartupAutoLoginRetry,
    reloginAccountWithQr, replaceAgentAccountWithQr } = createAccountLifecycle({
    options, accounts, admins, supervisor, chatResourceAdmission, conversation, albumDispatcher, runtime, recoveryTimers,
    loginAttempts, completedLoginAttempts,
    lineService: () => lineService, delivery: () => delivery, publishSnapshot: () => publishSnapshot, bindsOnStart: () => bindsOnStart,
    track, transportOf, transportFields, auditWorkerStop, auditSecretClear, stopAndClearWorkerBinding, stopExternalImportForAccount,
    chromeLtsmBlock, chromeLtsmUnavailable, ChromeLtsmUnavailableError, assertLineWriteAllowed, sendLineCommand,
    waitModeAckReportingTimeout, supervisedWorker, asChatResourceBinding, accepted, failure, ADMIN_MONITOR_ONLY,
    reconnectSequence, onAutoReconnect: (binding) => lineWatchdog.noteReconnect(binding),
    onReconnectLimit: (accountId) => lineWatchdog.noteLimit(accountId),
    requestRestart: (binding) => options.workers.requestRestart?.(binding) ?? false });

  function schedulePendingDeliveryRecovery(accountId: string): void {
    if (runtime.isClosing())return;
    // Mode-change callbacks run inside the gateway's acknowledgement handler;
    // defer replay until it has published full mode/binding readiness.
    const timer = setTimeout(() => {
      recoveryTimers.delete(timer);
      if (!runtime.isClosing())void track(() => delivery.recoverPending(accountId),
        { operation: 'delivery', identity: { accountId, background: true } }).catch(() => undefined);
    }, 0);
    recoveryTimers.add(timer);
  }

  async function updateChatResourceReadiness(instance: string, event: Extract<LineWorkerEvent, { type: 'login' | 'status' }>): Promise<void> {
    const binding = await options.workers.binding(event.accountId);
    if (!binding || binding.workerInstanceId !== instance || binding.workerInstanceId !== event.workerInstanceId
      || binding.controlEpoch !== event.controlEpoch || !lineService.isCurrentWorkerEvent(instance, event)) return;
    if (event.type === 'login') chatResourceAdmission.authenticated(binding);
    else if (event.state === 'ready') chatResourceAdmission.ready(binding);
    if (lineService.isAuthenticatedReady(binding)) {
      void track(() => recoverPendingAfterReady(binding),
        { operation: 'delivery', identity: { accountId: binding.accountId, workerInstanceId: binding.workerInstanceId, background: true } })
        .catch(() => undefined);
    }
  }

  // LINE account self-check (docs/architecture/line-account-session-lifecycle.md). Actions run in the lifecycle lane.
  const lineWatchdog = createLineWatchdog<Bound>({
    now: () => Date.now(), setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    isClosing: () => runtime.isClosing(),
    currentBinding: (accountId) => options.workers.binding(accountId),
    isAuthenticatedReady: (binding) => lineService.isAuthenticatedReady(binding),
    connectionStatus: (accountId) => accounts.getConnectionStatus(accountId),
    qrLoginInProgress: (accountId) => {
      const attemptId = loginAttempts.get(accountId);
      const bound = lineService.binding(accountId);
      return !!attemptId && !!bound && completedLoginAttempts.get(accountId) !== attemptId
        && lineService.loginAttemptKind(accountId, bound.workerInstanceId, attemptId) === 'qr';
    },
    serialize: (work) => supervisor.runLifecycle(work),
    sequence: reconnectSequence,
    // Every watchdog reconnect try is a worker restart. The new worker gets the saved token in restoreRestartedBinding
    // (one login attempt per worker). The watchdog never sends a login command to a running worker.
    restart: (binding) => options.workers.requestRestart?.(binding) ?? false,
    record: ({ accountId, workerInstanceId, kind, trigger }) => {
      options.audit?.observed('line_watchdog', { initiator: 'system', accountId, workerInstanceId,
        reasonCode: kind === 'restart' ? 'watchdog_restart' : kind === 'suspended' ? 'watchdog_suspended' : 'watchdog_limit',
        diagnostic: { operation: 'unknown', stage: 'execute', category: 'unknown', recovery: 'retry', outcome: 'failed', detail: `trigger:${trigger}` } });
    },
    onLimit: async (accountId) => {
      await accounts.setConnectionStatus(accountId, 'degraded').catch((error: unknown) => {
        options.audit?.failure(diagnosticFailure('database', 'persist', error), { accountId, initiator: 'system' }, 'DATABASE_WRITE_FAILED');
      });
      await publishSnapshot().catch(() => undefined);
      const role = (await accounts.getAccount(accountId).catch(() => null))?.productRole;
      const text = linePrompt(options.locale ?? 'en', role === 'PRIMARY_ADMIN' ? 'reconnectStoppedAdmin' : 'reconnectStoppedAgent');
      const primary = await admins.getPrimaryAdministrator(accountId).catch(() => null);
      // One try for each notice; neither is retried. The LINE send can fail while the connection is down.
      // The desktop notice shows without a Primary Admin too: the empty chat id only focuses the window (no chat is opened).
      try { await options.forwardNotify?.({ title: text, body: linePrompt(options.locale ?? 'en', 'reconnectStoppedBody'), accountId, chatType: 'direct', chatId: primary?.chatId ?? '' }); }
      catch { /* A missing notification never changes the degraded state. */ }
      if (primary) {
        try {
          const current = await options.workers.binding(accountId);
          if (current && current.mode === 'ACTIVE_CONTROL' && !runtime.isClosing()
            && await admins.isPrimaryAdministrator(accountId, primary.chatId, primary.userId)) {
            await assertLineWriteAllowed(accountId);
            await sendLineCommand({ type: 'sendText', ...current, accountId, requestId: randomUUID(), chatType: 'direct', chatId: primary.chatId,
              text: systemPrefixed(options.locale ?? 'en', text), replyToMessageId: null });
          }
        } catch { console.warn('[line-watchdog] admin notice send failed'); }
      }
    },
  });
  startupCleanup.add(() => lineWatchdog.dispose());
  const unsubscribeSendOutcome = options.workers.onSendOutcome?.((report) => lineWatchdog.noteSendOutcome(report));
  if (unsubscribeSendOutcome) startupCleanup.add(unsubscribeSendOutcome);
  const unsubscribeRestartExhausted = options.workers.onRestartExhausted?.((accountId) => lineWatchdog.noteLimit(accountId));
  if (unsubscribeRestartExhausted) startupCleanup.add(unsubscribeRestartExhausted);

  const workerEventRouter = createWorkerEventRouter({
    options, accounts, supervisor, chatResourceAdmission, health, todoJudge,
    phoneRegisteredByAccount, loginAttempts, completedLoginAttempts,
    lineService: () => lineService, publishSnapshot: () => publishSnapshot, attachmentService: () => attachmentService,
    transportOf, auditWorkerStop, auditSecretClear, releaseAccountSession, updateChatResourceReadiness,
    noteOwnAvatarAccountConnected, recordWorkerDiagnostic, recordKnownServerResult });
  unsubscribeEvent = options.workers.onEvent((instance, event) => runtime.isClosing() ? Promise.resolve() : (lineWatchdog.noteWorkerEvent(instance, event), track(
    () => workerEventRouter.handleWorkerEvent(instance, event), { operation: 'line_ingest', identity: { accountId: event.accountId, workerInstanceId: instance,
    ...('requestId' in event && typeof event.requestId === 'string' ? { requestId: event.requestId } : {}),
    ...('loginAttemptId' in event && typeof event.loginAttemptId === 'string' ? { loginAttemptId: event.loginAttemptId } : {}),
    background: true } })));
  if (unsubscribeEvent) startupCleanup.add(unsubscribeEvent);
  const bindsOnStart = options.workers.onBinding !== undefined;
  unsubscribeBinding = options.workers.onBinding?.((binding, signal) => {
    chatResourceAdmission.close(binding.accountId, 'A new account worker binding was observed.');
    chatResourceAdmission.observeBinding(binding);
    return admitted(async () => {
      if (signal.aborted) throw new Error('Worker binding cancelled');
      await lineService.bind(binding, signal);
      if (signal.aborted) throw new Error('Worker binding cancelled');
      // Start the self-check of this binding (start and automatic restart both pass here).
      lineWatchdog.noteBound(binding);
    }, { operation: 'line_ingest', identity: { accountId: binding.accountId, workerInstanceId: binding.workerInstanceId, background: true } });
  });
  if (unsubscribeBinding) startupCleanup.add(unsubscribeBinding);
  unsubscribeRestartBinding = options.workers.onRestartBinding?.((binding, signal) => {
    chatResourceAdmission.close(binding.accountId, 'The account worker binding restarted.');
    chatResourceAdmission.observeBinding(binding);
    return admitted(async () => {
      // Automatic utility-process restarts receive a new instance ID. Adopt the
      // acknowledged replacement under the same durable epoch before allowing
      // facade sends to treat it as current. Keeping this separate from a normal
      // start avoids recursively queueing adoption inside switchTo's spawn.
      if (signal.aborted) return;
      // Same order as startStoredAccount, serialized in the lifecycle:
      // bind (onBinding) -> saved-token login -> adopt -> pending recovery.
      // A failed restore starts the clean-up of the binding; the replacement must not adopt control without a login.
      const adopted = await supervisor.runLifecycle(async () => {
        if (signal.aborted) return false;
        const current = await options.workers.binding(binding.accountId);
        if (signal.aborted || !current || current.accountId !== binding.accountId
          || current.workerInstanceId !== binding.workerInstanceId || current.controlEpoch !== binding.controlEpoch) return false;
        if (!await restoreRestartedBinding(binding, signal)) return false;
        if (signal.aborted) return false;
        if (binding.mode === 'ACTIVE_CONTROL'
          && !await supervisor.adoptWithinLifecycle(current, supervisedWorker(current), true)) return false;
        return true;
      }, signal);
      if (!adopted || signal.aborted) return;
      if (binding.mode === 'ACTIVE_CONTROL') schedulePendingDeliveryRecovery(binding.accountId);
    }, { operation: 'line_ingest', identity: { accountId: binding.accountId, workerInstanceId: binding.workerInstanceId, background: true } });
  });
  if (unsubscribeRestartBinding) startupCleanup.add(unsubscribeRestartBinding);
  unsubscribeModeChange = options.workers.onModeChange?.((binding, signal) => {
    chatResourceAdmission.close(binding.accountId, 'The account mode changed.', true);
    return admitted(async () => {
      if (signal.aborted) return;
      await lineService.bind(binding, signal);
      if (signal.aborted) return;
      const mode = binding.mode;
      if (mode !== 'PAUSED') void track(async () => {
        if (signal.aborted || !await waitModeAckReportingTimeout(binding, mode, signal, 'line_ingest')) return;
        const current = await options.workers.binding(binding.accountId);
        if (signal.aborted || !current || current.workerInstanceId !== binding.workerInstanceId
          || current.controlEpoch !== binding.controlEpoch || current.mode !== mode) return;
        chatResourceAdmission.ready(current);
        chatResourceAdmission.modeReady(current);
        if (mode === 'ACTIVE_CONTROL' && lineService.isAuthenticatedReady(current)) {
          void track(() => recoverPendingAfterReady(current, signal),
            { operation: 'delivery', identity: { accountId: current.accountId, workerInstanceId: current.workerInstanceId, background: true } })
            .catch(() => undefined);
        }
      }, { operation: 'line_ingest', identity: { accountId: binding.accountId, workerInstanceId: binding.workerInstanceId, background: true } })
        .catch(() => undefined);
      if (binding.mode === 'ACTIVE_CONTROL') schedulePendingDeliveryRecovery(binding.accountId);
    }, { operation: 'line_ingest', identity: { accountId: binding.accountId, workerInstanceId: binding.workerInstanceId, background: true } });
  });
  if (unsubscribeModeChange) startupCleanup.add(unsubscribeModeChange);

  const { queueNewExternalAttachments, collectNewExternalAttachmentsLocally, sweepRecoveredExternalAttachments, queueBridgeIdentityProof,
    dispose: disposeExternalAttachments } =
    createExternalAttachments({ options, runtime, attachmentService, downloadBridge: () => downloadBridge });
  startupCleanup.add(disposeExternalAttachments);

  const { beginExternalImport, resumeExternalMonitorOnStartup } = createExternalMonitorRun({
    options, runtime, accounts, externalMonitor, supervisor, loginAttempts, externalImportProgress, failure, accepted, track,
    ensureOfficialSnapshotImporter, externalAdminAuthorized, clearMonitorRetry, scheduleMonitorRetry, recordExternalMonitorDiagnostic,
    requestMonitorDispatch, todoJudge,
    queueNewExternalAttachments, collectNewExternalAttachmentsLocally, sweepRecoveredExternalAttachments, queueBridgeIdentityProof,
    resetMonitorRetryDelay: () => { monitorRetryDelayMs = MONITOR_RETRY_INITIAL_MS; },
    officialImporterFailure: () => officialImporterFailure,
    officialImporter: () => officialImporter,
    publishSnapshot: () => publishSnapshot(),
    externalImportOwner: () => externalImportOwner,
    setExternalImportOwner: (owner) => { externalImportOwner = owner; },
  });

  const externalImportPurge = createExternalImportPurge({
    options: { pool: options.pool, attachmentRoot: options.attachmentRoot, ...(options.audit ? { audit: options.audit } : {}),
      ...(options.externalImportProgressPath ? { externalImportProgressPath: options.externalImportProgressPath } : {}) },
    runtime, externalMonitor, chatFolders, externalImportProgress, track, publishSnapshot: () => publishSnapshot(),
  });

  /**
   * Expected admin for external monitoring: the Agent's binding when an Agent account is logged in; with no Agent account
   * the Primary Admin slot's verified official identity is the authority (the `_profile._mid` re-check stays mandatory).
   */
  async function externalAdminAuthorized(agent: { accountId: string } | undefined, ownMid: string): Promise<boolean> {
    return agent ? admins.isPrimaryUser(agent.accountId, ownMid) : true;
  }

  const adminBinding = createExternalAdminBinding({ options, runtime, accounts, admins, supervisor, failure, track,
    ensureOfficialSnapshotImporter, beginExternalImport,
    externalImportOwner: () => externalImportOwner,
    officialImporterFailure: () => officialImporterFailure,
    publishSnapshot: () => publishSnapshot() });
  const { previewExternalAdminBinding, startExternalMonitorAsAdmin } = adminBinding;
  abortIdentityRead = adminBinding.abortIdentityRead;

  const { refreshOwnAvatar } = createOwnAvatarRefresher({ accounts, options, isClosing: () => runtime.isClosing(),
    lineMedia: () => lineMedia, publishSnapshot: () => publishSnapshot(), failure });

  async function noteOwnAvatarAccountConnected(accountId: string): Promise<void> {
    const account = await accounts.getAccount(accountId);
    ownAvatarRefreshScheduler?.noteConnected(accountId, account?.productRole ?? null);
  }

  async function runPeriodicOwnAvatarRefreshes(accountsToRefresh: readonly { accountId: string; productRole: string }[]): Promise<void> {
    await runOwnAvatarRefreshes(accountsToRefresh,
      (accountId) => refreshOwnAvatar(accountId, `periodic-avatar-${randomUUID()}`), () => !runtime.isClosing());
  }

  async function dispatch(request: IpcRequest, signal?: AbortSignal): Promise<IpcResult> {
    const requestId = request.requestId;
    try {
      if (request.type === 'reportRendererFailure') {
        options.audit?.failure({ operation: 'renderer', stage: 'execute', category: 'unknown', recovery: 'reopen_app' }, { requestId });
        return accepted(requestId);
      }
      if (isSettingsRequest(request)) return await handleSettingsRequest(request, {
        runtimeSettings, settings, jevSettings, options, failure,
        publishSnapshot: () => publishSnapshot,
        attachmentService: () => attachmentService,
        agentService: () => agentService,
      });
      if (isLineAccountRequest(request)) return await handleLineAccountRequest(request, {
        supervisor, accounts, settings, runtimeSettings, externalMonitor, externalImportProgress, adminPairings, loginAttempts,
        completedLoginAttempts, catalogRefreshAt, options, stopExternalImportForAccount, chromeLtsmBlock, chromeLtsmUnavailable,
        transportOf, startStoredAccount, beginExternalImport, previewExternalAdminBinding, externalImportPurge,
        startExternalMonitorAsAdmin, releaseAccountSession, auditSecretClear, ADMIN_MONITOR_ONLY, accepted, failure,
        publishSnapshot: () => publishSnapshot,
        lineService: () => lineService,
        downloadBridge: () => downloadBridge,
        externalImportOwner: () => externalImportOwner,
      });
      if (request.type === 'refreshLineAvatar') {
        return refreshOwnAvatar(request.accountId, request.requestId);
      }
      if (isMessagingRequest(request)) return await handleMessagingRequest(request, {
        signal, supervisor, accounts, messages, settings, runtimeSettings, canWriteLine, storeContactRelation, options, accepted, failure,
        communityOwnMember: async (accountId, chatId) => (await communityGrants.resolveOwnMember(accountId, chatId))?.ownMemberMid ?? null,
        publishSnapshot: () => publishSnapshot,
        lineService: () => lineService,
        attachmentService: () => attachmentService,
      });
      if (isAgentJobsRequest(request)) return await handleAgentJobsRequest(request, {
        agents, conversation, messages, health, accepted, failure,
        agentService: () => agentService,
        agentWorkerService: () => agentWorkerService,
        publishSnapshot: () => publishSnapshot,
      });
      if (request.type === 'listMessages') { const page = await messages.listMessages(request, request.before, request.limit); return { type: request.type, requestId: request.requestId, ok: true, ...page }; }
      if (request.type === 'listAttachments') { const page = await messages.listAttachments(request, request.before, request.limit); return { type: request.type, requestId: request.requestId, ok: true, ...page }; }
      if (request.type === 'listChatNotes') return { type: request.type, requestId: request.requestId, ok: true,
        ...await chatResources.dispatchIpc(request, signal) };
      if (request.type === 'getChatNote') return { type: request.type, requestId: request.requestId, ok: true,
        ...await chatResources.dispatchIpc(request, signal) };
      if (request.type === 'listChatAlbums') return { type: request.type, requestId: request.requestId, ok: true,
        ...await chatResources.dispatchIpc({ ...request, refresh: request.refresh === true }, signal) };
      if (request.type === 'listChatAlbumPhotos') return { type: request.type, requestId: request.requestId, ok: true,
        ...await chatResources.dispatchIpc({ ...request, refresh: request.refresh === true }, signal) };
      if (request.type === 'downloadChatAlbumPhoto') return { type: request.type, requestId: request.requestId, ok: true,
        ...await chatResources.dispatchIpc(request, signal) };
      if (request.type === 'openChatAlbum') {
        const result = await chatResources.dispatchIpc(request, signal);
        return { type: request.type, requestId: request.requestId, ok: true, albumId: result.albumId, savedCount: result.savedCount,
          failedCount: result.failedCount, totalCount: result.totalCount, byteCount: result.byteCount, complete: result.complete,
          failureCodes: result.failureCodes, errorCode: result.errorCode,
          ...(result.failureContext ? { failureContext: result.failureContext } : {}) };
      }
      if (request.type === 'openReadableChatAlbumFolder') {
        const result = await chatResources.dispatchIpc(request, signal);
        const folder = await chatFolders.resolveExisting(request.accountId, request.chatType, request.chatId);
        if (!folder) return failure(request.requestId, 'CHAT_FOLDER_NOT_FOUND', '找不到這個聊天室資料夾。');
        const parent = path.join(folder.path, 'saved-albums', result.folderName);
        const open = options.openFolderPath ?? options.openAttachmentPath;
        const opened = open ? (await open(parent)) === '' : false;
        return { type: request.type, requestId: request.requestId, ok: true, albumId: result.albumId,
          exportedCount: result.exportedCount, failedCount: result.failedCount, totalCount: result.totalCount,
          complete: result.complete, failureCodes: result.failureCodes, folderName: result.folderName, opened };
      }
      if (request.type === 'getAutoResponderSettings') {
        return { type: request.type, requestId, ok: true, settings: await autoresponders.get() };
      }
      if (request.type === 'setAutoResponderSettings') {
        const version = await autoresponders.save(request.expectedVersion, {
          displayName: request.displayName, fallback: request.fallback, rules: request.rules,
        });
        return version === null
          ? failure(requestId, 'AUTORESPONDER_VERSION_CONFLICT', 'Autoresponder settings changed. Reload before saving.')
          : { type: request.type, requestId, ok: true, version };
      }
      if (isLineLoginRequest(request)) return await handleLineLoginRequest(request, {
        supervisor, accounts, settings, workspace, health, loginAttempts, options, quotaAccount, applyProviderAuthStatus,
        reloginAccountWithQr, replaceAgentAccountWithQr, chromeLtsmBlock, chromeLtsmUnavailable, transportOf,
        stopAndClearWorkerBinding, startStoredAccount, auditWorkerStop, ADMIN_MONITOR_ONLY, accepted, failure,
        publishSnapshot: () => publishSnapshot,
        lineService: () => lineService,
        accountSourceService: () => accountSourceService,
      });
      if (request.type === 'openAttachment') return { type: request.type, requestId: request.requestId, ok: true, opened: false };
      if (request.type === 'openStoredAttachmentsFolder') return { type: request.type, requestId: request.requestId, ok: true, opened: false };
      if (request.type === 'revealAttachment') return { type: request.type, requestId: request.requestId, ok: true, revealed: false };
      if (request.type === 'subscribeEvents') return accepted(request.requestId);
      if (isMcpPermissionsRequest(request)) return await handleMcpPermissionsRequest(request, {
        permissionRepository, workspace, chatFolders, friendWhitelist, approvalBroker, messages, publishExecutionPolicyChanged, options, failure,
        mcpService: () => mcpService,
        mcpHttpServer: () => mcpHttpServer,
        mcpLocalClients: () => mcpLocalClients,
      });
      if (isTasksTodosFoldersRequest(request)) return await handleTasksTodosFoldersRequest(request, {
        permissionRepository, chatFolders, chatNotes, agentTaskView, todoRepository, attachmentStorageService, accounts, options, failure,
        projectFolders: () => projectFolders,
      });
      if (isAgentConfigRequest(request)) return await handleAgentConfigRequest(request, {
        agentExtensions, failure,
        agentService: () => agentService,
      });
      if (isScheduleRequest(request)) return await handleScheduleRequest(request, { agentSchedules, failure });
      if (isAcpBotRequest(request)) return await handleAcpBotRequest(request, { acpBots, failure });
      if (isCommunityGrantRequest(request)) return await handleCommunityGrantRequest(request, { communityGrants, failure });
      return failure(requestId, 'UNSUPPORTED_REQUEST', '此操作尚未支援。');
    } catch (error) { return mapDispatchError(error, { requestId, requestType: request.type, signal, audit: options.audit, failure }); }
  }


  if (options.secretStore) {
    for (const account of await accounts.listAuthenticatedAccounts()) {
      // The administrator account never logs in to LINE. A stale auto-login flag does not start it.
      if (account.autoLoginOnStartup !== true || (!PRIMARY_ADMIN_LINE_LOGIN_ENABLED && account.productRole === 'PRIMARY_ADMIN')) {
        await accounts.setConnectionStatus(account.accountId, 'disconnected');
        continue;
      }
      const owner = await accounts.getControlState();
      if ((owner.activeAccountId && owner.activeAccountId !== account.accountId && account.productRole === 'AGENT')
        || (owner.activeAccountId === account.accountId && account.productRole !== 'AGENT')) continue;
      const saved = await options.secretStore.load(account.accountId, await transportOf(account.accountId));
      if (!saved?.token) {
        await accounts.setConnectionStatus(account.accountId, 'disconnected');
        continue;
      }
      const failed = await attemptStartupAutoLogin(account);
      if (failed?.retryable) scheduleStartupAutoLoginRetry(account);
    }
  }
  await attachmentService.recover();

  const systemSnapshot = createSystemSnapshot({ messages, options, attachmentAutoAttemptLimit: () => runtimeSettings.get('conversationSettings').attachmentAutoAttemptLimit });

  const facade: DesktopServiceFacade = {
    dispatch: (request, signal) => {
      if (runtime.isClosing())return Promise.resolve(failure(request.requestId, 'SERVICE_CLOSING', 'Service is closing.'));
      if (request.type !== 'sendManualMedia') return track(() => dispatch(request, signal),
        { operation: 'ipc', identity: { requestId: request.requestId,
          ...('accountId' in request && typeof request.accountId === 'string' ? { accountId: request.accountId } : {}) } });
      if (signal?.aborted) return Promise.resolve(failure(request.requestId, 'LINE_SEND_NOT_STARTED', 'LINE attachment send was cancelled before admission.'));
      const lease = manualMediaAdmission.acquire(request.accountId, signal);
      if (!lease) return Promise.resolve(failure(request.requestId, 'LINE_MEDIA_BUSY', 'Another attachment send is active or the media send limit is full.'));
      return track(() => dispatch(request, lease.signal),
        { operation: 'ipc', identity: { requestId: request.requestId, accountId: request.accountId } }).finally(() => lease.release());
    },
    async openAttachment(attachmentId, senderId = -1) {
      if (runtime.isClosing())return false;
      return attachmentOpenService?.open(attachmentId, { senderId }) ?? false;
    },
    async openStoredAttachmentsFolder(key) {
      if (runtime.isClosing())return false;
      const open = options.openFolderPath ?? options.openAttachmentPath;
      if (!open) return false;
      // The folder comes from the database row of the newest saved file and the managed root. The renderer sends only the chat key.
      const newest = (await attachmentStorage.listStoredAttachments(key, null, 1)).attachments[0];
      if (!newest) return false;
      const row = await messages.getAttachment(newest.attachmentId);
      if (!row?.relativePath || row.accountId !== key.accountId || row.chatType !== key.chatType || row.chatId !== key.chatId) return false;
      const folder = await resolveStoredAttachmentFolder(options.attachmentRoot, row.relativePath);
      return folder ? (await open(folder)) === '' : false;
    },
    async downloadAttachment(key: import('@line-agent/contracts').WritableConversationKey, attachmentId: string) {
      if (runtime.isClosing())return false;
      return await track(() => attachmentService.downloadManually(key, attachmentId),
        { operation: 'attachment', identity: { accountId: key.accountId } });
    },
    ...createFacadeReads({ options, messages, accounts, agents, chatResources, attachmentStorage, agentLineSend, systemSnapshot,
      monitorAliasedStatuses, runtimeSettings,
      lineMedia: () => lineMedia }),
    shutdown() {
      runtime.markClosing();
      clearInterval(monitorDispatchTimer);
      stopTodoPurge();
      clearMonitorRetry();
      manualMediaAdmission.shutdown();
      return shutdownPromise ??= (async () => {
        const errors: unknown[] = [];
        // First: the embedder ends, so no save or search of a memory waits for it while AgentService stops.
        await disposeMemoryEmbedder().catch((error: unknown) => { errors.push(error); });
        externalImportOwner?.abort.abort();
        abortIdentityRead();
        const collect = (results: PromiseSettledResult<unknown>[]) => {
          for (const result of results) if (result.status === 'rejected') errors.push(result.reason);
        };
        const synchronousCleanup = [
          () => albumDispatcher.shutdown(),
          () => chatResources.shutdown(),
          () => ownAvatarRefreshScheduler?.shutdown(),
          () => { for (const timer of recoveryTimers) clearTimeout(timer); recoveryTimers.clear(); },
          // The Buffer judges stop first: no RESPOND may create a job while the job service and the database pool close.
          // It also awaits the runs in progress and disposes the memory embedder. The list is awaited before the pool closes.
          stopPeriodicWork,
          () => conversation.dispose(),
          () => failoverProbe?.stop(),
          // Before AgentService shuts down: no schedule may submit a job into a closing Agent service.
          stopAgentSchedules,
          () => unsubscribeAuth?.(), () => unsubscribeWorkerExit?.(), () => unsubscribeEvent?.(),
          () => unsubscribeBinding?.(), () => unsubscribeRestartBinding?.(), () => unsubscribeModeChange?.(),
          stopPublishSnapshot, stopLineMedia, stopPreview, stopContentReprojection,
        ];
        collect(await Promise.allSettled(synchronousCleanup.map((cleanup) => Promise.resolve().then(cleanup))));
        // Order rule: stop the users first and the providers last (see module-architecture, shutdown order).
        // The LINE workers are a provider. AgentService, delivery, LINE send and the other owners send commands to them
        // while they stop (for example the OMG reaction of an interrupted job). The users stop first. The workers stop after the users
        // ended or after WORKER_STOP_GRACE_MS, whichever comes first. The worker shutdown releases the commands that do not resolve.
        // Invoke every owner before awaiting any of them so admission remains closed.
        const owners = Promise.allSettled([
          () => lineService.shutdownIngress(), () => permissionCommands.close(), () => extensionCommands.close(), () => options.agent.shutdown(),
          stopAgentService,
          stopAcpBots,
          stopDelivery, stopLineSend, stopAttachmentService, stopAttachmentStorageService, stopMcpHttpServer, stopMcpService, stopDownloadBridge,
        ].map((cleanup) => Promise.resolve().then(cleanup)));
        // Grace phase: errors are not collected here. The owner errors are collected after the worker shutdown. The final cleanup reports the room effect errors.
        // The room effects drain after the owners and the in-flight work ended, because these can add room effects.
        const usersEnded = Promise.allSettled([owners, runtime.drainInFlight()]).then(() => lineService.idleRoomEffects()).catch(() => undefined);
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            usersEnded,
            new Promise<void>((resolve) => { graceTimer = setTimeout(resolve, WORKER_STOP_GRACE_MS); }),
          ]);
        } finally {
          if (graceTimer) clearTimeout(graceTimer);
        }
        collect(await Promise.allSettled([Promise.resolve().then(() => options.workers.shutdown())]));
        // The workers are stopped: the commands that did not resolve are released. Wait for the users to end.
        await runtime.drainInFlight();
        collect(await owners);
        // The users of both objects ended (ingress, attachment service, download bridge, tracked in-flight work, bridge count refreshes). Only timers remain; clear them once.
        collect(await Promise.allSettled([bridgeVerification.clearTimers, adminPairings.dispose.bind(adminPairings), disposeExternalAttachments].map((cleanup) => Promise.resolve().then(cleanup))));
        // AgentService is stopped: the distill saves in progress end before the pool closes.
        await sessionDistill.drain();
        await turnReview.drain();
        errors.push(...await runCleanupInOrder([
          () => lineService.idleRoomEffects(),
          () => options.audit?.flush(),
          ...(options.closePoolOnShutdown ? [() => options.pool.end()] : []),
        ]));
        if (errors.length) throw new AggregateError(errors, 'Desktop shutdown encountered cleanup errors');
      })();
    },
  };
  await probeInitialProviderAuth({getAuthStatus: async provider => options.agent.getAuthStatus(provider, await quotaAccount(provider)),
    report: status => health.setProviderAuthStatus(status.provider,{status:status.status,detail:status.detail})});
  // AGY: install state only (the executable resolver). Its login shows in a run, so an installed AGY stays `unknown`.
  await applyAgyInstallStatus(health, options.agent);
  // The other account sources are checked in the background, one at a time. The start is late, so the check does not compete with the startup
  // work, and its snapshot publish does not use the first publish slot of the coalescing publisher.
  if (accountSourceService) {
    const sourceService = accountSourceService;
    const refreshTimer = setTimeout(() => { if (!runtime.isClosing())void sourceService.refreshAll().catch(() => undefined); }, 5_000);
    refreshTimer.unref?.();
    startupCleanup.add(() => clearTimeout(refreshTimer));
  }
  await options.beforeMcpListen?.();
  await mcpHttpServer.start();
  // ACP bots: the MCP listener is bound, so a bot process can get its MCP URL. A failure here never stops the start-up.
  await acpBots.start().catch((error: unknown) => options.audit?.failure(diagnosticFailure('agent', 'execute', error)));
  // The restart gate: pending-turn recovery, the restart settle, the Session recovery. After the last step succeeded it opens the job claims
  // and the judges and reclaims the queued jobs. A failed step is retried in the background (the start-up goes on; no job runs meanwhile).
  await restartGate.run();
  // P5 D27: every 30 s the blocked sources are probed and the exhausted pending turns replay; every 300 s all sources are refreshed.
  // The loop starts after the recovery above, so its first tick comes 30 s later.
  failoverProbe = new ProviderFailoverProbe({
    enabled: () => failoverRouting.enabled(),
    isClosing: () => runtime.isClosing(),
    quota: providerQuota,
    sources: { list: async () => {
      if (accountSourceService) return (await accountSourceService.list()).map((row) => ({ id: row.id, provider: row.provider, kind: row.kind, status: row.status }));
      return (await accountSources.list()).map((row) => ({ id: row.sourceId, provider: row.provider, kind: row.kind, status: 'unknown' as const }));
    } },
    ...(accountSourceService ? { refreshLoginStatus: () => accountSourceService!.refreshAll() } : {}),
    usage: { refreshNow: (provider, account) => providerQuotaService.refreshNow(provider, account) },
    pendingTurns: pendingTurnRepository,
    failoverTurns: { recoverExhausted: (limit) => agentService.recoverFailoverTurns(limit) },
    report: (error) => options.audit?.failure(diagnosticFailure('agent', 'execute', error)),
  });
  failoverProbe.start();
  startupCleanup.add(() => failoverProbe?.stop());
  await freeMode.start().catch((error: unknown) => { options.audit?.failure(diagnosticFailure('agent', 'execute', error)); });
  await agentSchedules.start().catch((error: unknown) => { options.audit?.failure(diagnosticFailure('agent', 'execute', error)); });
  await agentTasks.start().catch((error: unknown) => { options.audit?.failure(diagnosticFailure('agent', 'execute', error)); });
  await scheduleForward.start().catch((error:unknown)=>options.audit?.failure(diagnosticFailure('agent','execute',error)));
  photoText.start();
  // A purge of a cancelled first import that did not finish continues first. Its source is PURGING and no account selects it,
  // so the resume below cannot pick it up. The run does not block the start.
  void externalImportPurge.resumePending().catch((error: unknown) => options.audit?.failure(diagnosticFailure('external_monitor', 'recover', error)));
  void resumeExternalMonitor('startup_resume');
  ownAvatarRefreshScheduler = createOwnAvatarRefreshScheduler(async (accounts) => {
    try { await runPeriodicOwnAvatarRefreshes(accounts); }
    catch (error) { options.audit?.failure(diagnosticFailure('refreshOwnProfile', 'recover', error)); throw error; }
  });
  ownAvatarRefreshScheduler.start(await accounts.listAuthenticatedAccounts());
  // Download bridge resume. It starts only when `login.json` has the MID of the Primary Admin. The work runs in the background.
  if (downloadBridge) {
    void track(async () => {
      const holder = await options.pool.query<{ account_id: string; own_mid: string | null }>("SELECT account_id, own_mid FROM line_accounts WHERE product_role='PRIMARY_ADMIN'");
      const admin = holder.rows[0];
      if (runtime.isClosing() ||!admin?.own_mid) return;
      await downloadBridge?.startAtAppStart({ accountId: admin.account_id, adminMid: admin.own_mid });
    }, { operation: 'external_monitor', identity: { background: true }, reportFailure: false })
      .catch(() => console.warn('[download-bridge] startup resume failed'));
  }
  // Startup detection of local MCP configs. It runs last, in the background, under the runtime tracking: shutdown waits for it and
  // `shouldStop` ends it before the next write. New servers are stored disabled. The event goes out when the run ends, with any result
  // (a later entry can fail after an earlier server was committed); an open settings page reloads its server list on it.
  void track(() => agentExtensions.autoImportOnStartup({ shouldStop: () => runtime.isClosing() }),
    { operation: 'database', identity: { background: true }, reportFailure: false })
    .catch((error) => { if (!runtime.isClosing()) options.audit?.failure(diagnosticFailure('database', 'read', error)); })
    .finally(() => { if (!runtime.isClosing()) options.publish?.({ type: 'agentExtensionsChanged' }); });
  return { ...facade,
    openAttachment: (...args) => admitted(() => facade.openAttachment!(...args), { operation: 'attachment' }),
    openStoredAttachmentsFolder: (...args) => admitted(() => facade.openStoredAttachmentsFolder!(...args), { operation: 'attachment', identity: { accountId: args[0].accountId } }),
    listMessages: (...args) => admitted(() => facade.listMessages(...args), { operation: 'ipc', identity: { accountId: args[0].accountId } }),
    listChatNotes: (...args) => admitted(() => chatResources.listNotes(...args), { operation: 'note_list', identity: { accountId: args[0].accountId } }),
    getChatNote: (...args) => admitted(() => chatResources.getNote(...args), { operation: 'note_detail', identity: { accountId: args[0].accountId } }),
    listChatAlbums: (key, cursor, refresh) => admitted(() => chatResources.listAlbums(key, cursor, undefined, 'modal', undefined, refresh),
      { operation: 'album_list', identity: { accountId: key.accountId } }),
    listChatAlbumPhotos: (key, albumId, cursor, refresh) => admitted(() => chatResources.listAlbumPhotos(key, albumId, cursor, undefined, refresh),
      { operation: 'album_photos', identity: { accountId: key.accountId } }),
    downloadChatAlbumPhoto: (...args) => admitted(() => chatResources.downloadAlbumPhoto(...args), { operation: 'photo_download', identity: { accountId: args[0].accountId } }),
    openChatAlbum: (...args) => admitted(() => chatResources.openAlbum(...args), { operation: 'chat_resource', identity: { accountId: args[0].accountId } }),
    openReadableChatAlbumFolder: (...args) => admitted(() => chatResources.openReadableAlbumFolder(...args), { operation: 'chat_resource', identity: { accountId: args[0].accountId } }),
    listAttachmentStates: (...args) => admitted(() => facade.listAttachmentStates(...args), { operation: 'attachment', identity: { accountId: args[0].accountId } }),
    listStoredAttachments: (...args) => admitted(() => facade.listStoredAttachments!(...args), { operation: 'ipc', identity: { accountId: args[0].accountId } }),
    listStoredAttachmentSenders: (...args) => admitted(() => facade.listStoredAttachmentSenders!(...args), { operation: 'ipc', identity: { accountId: args[0].accountId } }),
    listAgentStatuses: (...args) => admitted(() => facade.listAgentStatuses(...args), { operation: 'agent', identity: { accountId: args[0].accountId } }),
    listWorkRecords: (...args) => admitted(() => facade.listWorkRecords(...args), { operation: 'agent' }),
    listFriends: (...args) => admitted(() => facade.listFriends!(...args), { operation: 'ipc', identity: { accountId: args[0] } }),
    listMessageReaders: (...args) => admitted(() => facade.listMessageReaders!(...args), { operation: 'chat_resource', identity: { accountId: args[0].accountId } }),
    listConversationMembers: (...args) => admitted(() => facade.listConversationMembers!(...args), { operation: 'ipc', identity: { accountId: args[0].accountId } }),
    listSystemActivity: (...args) => admitted(() => facade.listSystemActivity!(...args), { operation: 'ipc' }),
    listSystemErrors: (...args) => admitted(() => facade.listSystemErrors!(...args), { operation: 'ipc' }),
    controlState: (...args) => admitted(() => facade.controlState(...args), { operation: 'ipc' }),
    isIdle: () => facade.isIdle!(),
  };
}
