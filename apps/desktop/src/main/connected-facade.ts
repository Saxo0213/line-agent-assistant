import { randomUUID } from 'node:crypto';
import { AgentMemoryRepository, AgentSkillRepository, AgentTaskRepository, ChatNotesError, ChatNotesRepository, ConversationReplyItemsRepository, ConversationRepository, ScheduleForwardRepository, TodoError, TodoRepository } from '@line-agent/database';
import { ReplyPlanService } from './services/reply-plan-service.js';
import { ChatNotesService } from './services/chat-notes-service.js';
import { ScheduleForwardService } from './services/schedule-forward-service.js';
import { PhotoTextService } from './services/photo-text-service.js';
import { createPhotoOcrEngine } from './services/photo-ocr.js';
import { resolveManagedAttachment } from './security.js';
import type { ForwardNotify } from './services/forward-notifier.js';
import type { Pool } from 'pg';
import type {
  AgentEvent, AgentProvider, AgentRunRequest, ResumeSessionValidationResult, ConversationKey, DiagnosticIdentity, IpcEvent, IpcRequest, IpcResult, LineWorkerCommand,
  LineWorkerEvent, WorkerBinding, ComponentHealth, LineServerErrorCode, LineTransportKind, ChromeLtsmUnavailableStatus,
} from '@line-agent/contracts';
import { CHROME_EXTENSION_STORE_URL, CHROME_LTSM_UNAVAILABLE_CODE, resolveLineTransport, type ContactRelation } from '@line-agent/contracts';
import { ATTACHMENT_BLOCK_REASONS, isAttachmentBlockReason } from '@line-agent/contracts';
import { CHROME_EXTENSION_VERSION } from '@line-agent/line-chrome';
import type { ChromeLtsmControl } from './services/chrome-ltsm-service.js';
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { AGENT_PERMISSIONS, AGENT_ROOM_KEY, DEFAULT_AGENT_RESIDENT_LIMITS, AGENT_SCHEDULE_QUEUE_KEY, AGENT_TASK_QUEUE_KEY, AGENT_WORKER_QUEUE_KEY, DEFAULT_AGENT_STATUS_ICONS, DEFAULT_DOWNLOAD_BRIDGE_INTERVALS, NativeAttachmentDescriptorSchema, NativeStickerMetadataSchema, isLocalAgentRoom, isWritableChatType, isLineServerErrorCode, lineResultErrorMessage, relationAddServerError, talkServerError } from '@line-agent/contracts';
import {
  AccountRepository, AdminRepository, AgentPermissionError, AgentExtensionsRepository, AgentPermissionRepository, AGENT_RUNTIME_DEFAULTS, AgentRepository, AgentWorkerRepository, AgentScheduleError, AgentScheduleRepository, resolveAccountRef, resolveSendTarget, resolveJobPolicy, isGroupAdmin, resolveUserPermissions, deriveToolPolicy, FREE_MODE_MEMBER_ID, AlbumNotificationTaskRepository, ChatAlbumCatalogRepository, type AlbumNotificationTaskChat, type AlbumNotificationTaskErrorCode, walkAlbumTaskMessagePages, AutoResponderRepository, ExternalMonitorRepository, FriendWhitelistRepository, McpDomainError, McpTokenRepository, MessageRepository, memberCardAddable, AttachmentStorageRepository, bridgeNativeEnvelope, nativeMessageText, ProjectFolderRepository, RoomFreeModeRepository, ExternalSessionRepository, SettingsRepository, ProviderQuotaRepository, AccountSourceRepository, PendingTurnRepository, effectiveDefaultId, normalizedFallbackOrder, migrate, parseLineStickerDescriptor,
  CONVERSATION_PICTURE_SQL, NAME_RESOLUTION_GROUP_COLUMNS, nativeReactions, ownMessageSql, PEER_CONTACT_JOIN, SENDER_CONTACT_JOIN, SENDER_NAME_SQL, SENDER_PICTURE_SQL, conversationPictureSql, senderNameSql, senderPictureSql,
} from '@line-agent/database';
import type { Attachment, BridgeVerificationCounts, FailoverScope, ExternalDirectPollInput, ExternalDirectPollResult, ExternalObservation } from '@line-agent/database';
import type { DesktopServiceFacade, TimelineMessage, WorkRecord } from './service-facade.js';
import { FRIEND_LIST_LIMIT, MESSAGE_READER_LIMIT } from '../desktop-protocol.js';
import { PRIMARY_ADMIN_LINE_LOGIN_ENABLED } from '../primary-admin-line-login.js';
import type { AgentJobStatusProjection, LogAuditRow } from '@line-agent/database';
import type { Locale } from '../locale.js';

import { boundedSticonRawSql, projectSticons } from './sticon-projection.js';
import { AccountSupervisor, isTokenLoginRejection, LineService } from './services/line-service.js';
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
import { createPeriodicTask } from './services/conversation/periodic-task.js';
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
import { PERSONA_DESCRIPTION_SETTING, PERSONA_LIVELINESS_SETTING, readGlobalPersona, resolveEffectivePersona } from './services/agent-persona.js';
import { defaultProjectPathPolicy } from './services/project-folder-path.js';
import { ProjectFolderService, ProjectFolderUiError } from './services/project-folder-service.js';
import { createScheduleMessageReader } from './services/agent-schedule-reader.js';
import { createAgentScheduleTargetResolver } from './services/agent-schedule-targets.js';
import { AgentAttachmentError } from './services/agent-attachments.js';
import { composeSummaryGuide, loadLinejsMcpSkill, loadLinejsSummarySkill, readChatSummaryRule, resetLinejsSummarySkill, saveLinejsSummarySkill } from './services/mcp-skill.js';
import { AgentJobEnvironmentService } from './services/agent-job-environment.js';
import { mapNetworkDrivePaths } from './services/network-drive-path.js';
import { AgentExtensionsService, AgentExtensionsServiceError, BackendSecretCodec } from './services/agent-extensions-service.js';
import { defaultImportLocations, type AgentExtensionImportLocations } from './services/agent-extension-import.js';
import { ChatFolderError, ChatFolderService } from './services/chat-folders.js';
import { ChatRulesService } from './services/chat-rules-service.js';
import { findGitExecutable } from './services/chat-rules-git.js';
import { AlbumArchiveFailure, albumFailureContextFrom, albumTaskFailureStage, ChatResourceArchiveService, nativePostNotificationSubtype,
  ChatResourceUnsupportedError, ChatResourceNoHomeChatError, type ChatResourceBinding, type ChatResourceRequest, type ChatResourceReadResult, type ChatResourceStore } from './services/chat-resources.js';
import { AlbumNotificationDispatcher, archiveAlbumContinuations } from './services/album-notification-dispatcher.js';
import { ChatResourceAccountAdmission } from './services/chat-resource-admission.js';
import { ChatResourceArchive, createChatResourceStoreAdapter } from './services/chat-resource-archive.js';
import { createChatResourceDiagnostics, parseChatResourceDiagnostic } from './services/chat-resource-diagnostics.js';
import { createMcpChatResourceArchiveReader } from './services/mcp-chat-resource-reader.js';
import { trackOperation, type TrackedOperationContext } from './tracked-operation.js';
import { WorkspaceAuthority, InvalidWorkspaceError } from './services/workspace-authority.js';
import { AttachmentService, EXTERNAL_BRIDGE_AUTO_MAX_AGE_MS, EXTERNAL_BRIDGE_RECOVERED_MAX_AGE_MS } from './services/attachment-service.js';
import { AttachmentStorageService, type FolderActionResult } from './services/attachment-storage-service.js';
import { buildClassifierPrompt, classifierFailure, CLASSIFIER_SYSTEM_PROMPT, CLASSIFIER_TIMEOUT_MS } from './services/attachment-classifier.js';
import { createWindowsAttachmentBroker, resolveWindowsAttachmentBrokerPath } from '@line-agent/line-worker/attachment-storage';
import { DeliveryService } from './services/delivery-service.js';
import { AgentLineSendService } from './services/agent-line-send-service.js';
import { ExternalSessionService } from './services/external-session-service.js';
import { redactAppPaths } from './services/line-reply-path-redaction.js';
import { PermissionCommandService, type PermissionCommandOptions, type PermissionCommandTransport } from './services/permission-command.js';
import { ContentReprojectionService } from './services/content-reprojection-service.js';
import { HealthService, kindPreview } from './services/health-service.js';
import { AdminChangeError, AdminPairingService, type AdminChangeOutcome } from './services/admin-pairing-service.js';
import { OfficialDownloadBridgeService } from './services/official-download-bridge/official-download-bridge-service.js';
import { bridgeDiagnosticFailure } from './services/official-download-bridge/errors.js';
import { OfficialDownloadBridgeDownloader, randomIntervalMs } from './services/official-download-bridge/bridge-download.js';
import { BRIDGE_VERIFY_RESULT_CODES, bridgeGateThreshold, isBridgeGateOpen, type BridgeKind, type BridgeVerifyResult } from './services/official-download-bridge/bridge-verification.js';
import { createBridgeAttachmentStore } from './services/official-download-bridge/bridge-attachment-store.js';
import type { OfficialThumbKeyService } from './services/local-cache/official-thumb-key-service.js';
import { OfficialThumbKeyProbe } from './services/local-cache/official-thumb-key-probe.js';
import { OfficialCacheCollector, defaultOfficialCacheRoot, type LocalCacheResultCode } from './services/local-cache/official-cache-collector.js';
import { FriendEnrollmentService } from './services/friend-enrollment-service.js';
import { OwnQrService } from './services/own-qr-service.js';
import { LogCommandService } from './services/log-command-service.js';
import { RestartCommandService, type RestartControl } from './services/restart-command-service.js';
import { UpdateCommandService, adminNoticeCoveredByCommand, type UpdateControl } from './services/update-command-service.js';
import { RoomAutomationService, type RoomAutomationTransport } from './services/room-automation.js';
import { McpService } from './services/mcp-service.js';
import { AgentApprovalBroker, AgentApprovalBrokerError } from './services/agent-approval-broker.js';
import { resolveWritePathEvidence } from './services/write-path-evidence.js';
import { McpHttpServer } from './services/mcp-http-server.js';
import { LocalMcpConfigError, McpLocalClients, type LocalClientKind } from './services/mcp-local-clients.js';
import { DpapiUserSecretBackend, type SecretBackend, type SecretStore } from './services/secret-store.js';
import { JevSettings } from './services/jev-settings.js';
import { JevUsageTracker } from './services/jev-usage.js';
import { JevTaskJudge, type JevJudgeResult } from './services/jev-task-judge.js';
import { applyJevExtras, wakeRulesMatchedTasks } from './services/task-drift.js';
import { AttachmentPreviewService, createRepositoryPreviewAuthority, type PreviewPresenter } from './attachment-preview.js';
import { createAttachmentIntegrity } from './attachment-integrity.js';
import { AttachmentOpenService, resolveStoredAttachmentFolder } from './attachment-open.js';
import { LineMediaService } from './line-media.js';
import { toDataURL } from 'qrcode';
import { createCoalescedSnapshotPublisher } from './domain-event-publisher.js';
import type { OfficialBuildTrustService } from './services/official-build-trust.js';
import {probeInitialProviderAuth} from './provider-auth.js';
import { AUDIT_ERROR_CODES, type AuditAction, type AuditErrorCode, type OperationalAudit } from './services/operational-audit.js';
import { resolveChatProvider, resolveDefaultProvider } from './services/default-provider.js';
import { AccountSourceService, AccountSourceServiceError } from './services/account-source-service.js';
import { ProviderFailoverService } from './services/provider-failover-service.js';
import { ProviderQuotaService } from './services/provider-quota-service.js';
import { homeDirectoryFrom, providerFailureResetAt, slimReason, transcriptBytes } from '@line-agent/agent-bridge';
import { parseResidentKey, residentSessionKey } from './services/agent-resident.js';
import { DIAGNOSTIC_DETAIL_PATTERN, diagnosticFailure, parseSafeDiagnostic, safeErrorCode, type SafeDiagnostic } from '@line-agent/contracts';
import type { AuditEventsReadResult } from './services/operational-audit-runtime.js';
import { systemActivityResult, systemErrorsResult } from './services/system-records.js';
import { createSingleFlightRead } from './services/system-read-flight.js';
import { runCleanupInOrder, StartupCleanup } from './startup-cleanup.js';
import type { DirectMonitorPage, ImportCatalogPage, ImportCursor, ImportDirectoryPage, ImportProgress, ImportRow } from './services/js-external-reader/protocol.js';
import { createFirstImportProgressLog } from './services/first-import-progress-log.js';
import { classifyExternalMonitorFailure, clearExternalMonitorDiagnostic, ExternalMonitorDiagnosticFailure, externalMonitorDatabaseFailure, externalMonitorBootstrapReason, externalMonitorFailureDetail, externalMonitorProgressMessage, recordExternalMonitorDiagnostic as persistExternalMonitorDiagnostic, type ExternalMonitorDiagnosticProducer, type ExternalMonitorFailureDetail, type ExternalMonitorFailurePhase } from './services/external-monitor-diagnostics.js';
import { linePrompt, systemPrefixed } from './services/line-prompts.js';
import { createOwnAvatarRefreshScheduler, runOwnAvatarRefreshes } from './services/own-avatar-refresh-scheduler.js';
import { cleanupStaleManualMedia, ManualMediaError, stageManualMedia } from './services/manual-media-staging.js';
import { createManualMediaAdmission } from './services/manual-media-admission.js';
import { ManualSendNotStartedError } from './services/manual-send-errors.js';
import { gatewayFault, recordSendFault, workerFault } from './services/send-failure.js';
import { pickWorkerBinding } from './worker-binding-fields.js';

const REPLY_SENDER_NAME_SQL = senderNameSql({ m: 'qm', la: 'qla', c: 'qc', cm: 'qcm',
  senderContact: 'quoted_sender_contact', peerContact: 'quoted_peer_contact' });
const REPLY_SENDER_PICTURE_SQL = senderPictureSql({ m: 'qm', la: 'qla', c: 'qc', cm: 'qcm',
  senderContact: 'quoted_sender_contact', peerContact: 'quoted_peer_contact' });

type Bound = WorkerBinding & { mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED' };
type SendResult = Extract<LineWorkerEvent, { type: 'sendResult' }>;
const MACHINE_CODE_PATTERN = /^[a-z][a-z0-9_]*(:[a-z][a-z0-9_]*)*$/;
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
  /** Opens the OS folder picker for the extra attachment folder of one chat; resolves to the chosen path, or null when cancelled. */
  chooseChatExtraFolder?: () => Promise<string | null>;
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

/** Shortest gap between two user-started catalog refreshes of one account. */
const CATALOG_REFRESH_MIN_GAP_MS = 60_000;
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
const JOB_NOT_RETRYABLE = 'AGENT_JOB_NOT_RETRYABLE';
const JOB_NOT_RETRYABLE_MESSAGE = '此任務目前無法重試（可能已取消、已產生輸出，或所屬 Agent 會話已變更）。';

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

/** @internal Adapts one validated native reader row at the database boundary. */
export function toExternalObservation(row: ImportRow): ExternalObservation {
  if (row.chatType === 'unsupported') throw new Error('Official LINE row has no safe archive classification');
  if (!/^-?(0|[1-9]\d*)$/.test(row.createdTime)) throw new Error('Invalid LINE message timestamp');
  const createdTime = BigInt(row.createdTime);
  if (createdTime < -9_223_372_036_854_775_808n || createdTime > 9_223_372_036_854_775_807n) throw new Error('LINE message timestamp is outside int64');
  const milliseconds = Number(createdTime);
  if (!Number.isSafeInteger(milliseconds) || Math.abs(milliseconds) > 8_640_000_000_000_000) throw new Error('LINE message timestamp is outside supported date range');
  const occurredAt = new Date(milliseconds).toISOString();
  const chatType = row.chatType;
  const mentionRanges = externalMentionRanges(row.mentionRanges, row.text);
  const sticker = row.nativeStickerMetadata === undefined ? undefined : NativeStickerMetadataSchema.safeParse(row.nativeStickerMetadata);
  const attachments = Array.isArray(row.nativeAttachments) && row.nativeAttachments.length <= 32
    ? row.nativeAttachments.map((item) => NativeAttachmentDescriptorSchema.safeParse(item)) : undefined;
  const validAttachments = attachments?.every((item) => item.success) ? attachments?.map((item) => item.data) : undefined;
  return { observationId: row.observationId, canonicalMessageId: null, nativeConversationKind: row.nativeConversationKind,
    nativeConversationId: row.nativeConversationId, nativeMessageId: row.nativeMessageId, chatType,
    chatId: row.chatId, conversationTitle: row.conversationTitle ?? null,
    nativeMetadata: row.nativeMetadata ?? { midType: null, parentChatId: null, communityId: null },
    nativeContentType: row.nativeContentType ?? null, senderId: row.senderId,
    ...(typeof row.senderName === 'string' && row.senderName.length > 0 && row.senderName.length <= 256 && !row.senderName.includes('\0')
      ? { senderName: row.senderName } : {}), ...(mentionRanges === undefined ? {} : { mentionRanges }),
    ...(typeof row.senderPicturePath === 'string' && row.senderPicturePath.length <= 2048 ? { senderPicturePath: row.senderPicturePath } : {}),
    kind: row.kind, occurredAt, text: row.text === null ? null : row.text.replaceAll('\0', '\uFFFD'),
    ...(row.nativePayload === undefined ? {} : { nativePayload: row.nativePayload }),
    ...(validAttachments === undefined ? {} : { attachments: validAttachments }),
    ...(sticker?.success ? { nativeStickerMetadata: sticker.data } : {}) };
}

function externalMentionRanges(value: unknown, text: string | null): Array<{ start: number; end: number; userId: string }> | undefined {
  if (!Array.isArray(value) || value.length > 64 || text === null) return undefined;
  const ranges: Array<{ start: number; end: number; userId: string }> = [];
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return undefined;
    const range = candidate as Record<string, unknown>;
    if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) ||
      (range.start as number) < 0 || (range.end as number) <= (range.start as number) || (range.end as number) > text.length ||
      typeof range.userId !== 'string' || range.userId.length === 0 || range.userId.length > 512 || range.userId.includes('\0')) return undefined;
    ranges.push({ start: range.start as number, end: range.end as number, userId: range.userId });
  }
  return ranges;
}

function importCursor(value: Record<string, unknown>): { createdTime: string; id: string } | null {
  if (Object.keys(value).length === 0) return null;
  if (typeof value.createdTime !== 'string' || typeof value.id !== 'string') throw new Error('Persisted LINE import cursor is invalid');
  return { createdTime: value.createdTime, id: value.id };
}

export function sameJsonValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length && left.every((value, index) => sameJsonValue(value, right[index]));
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).sort();
  const rightKeys = Object.keys(rightRecord).sort();
  return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index]
    && sameJsonValue(leftRecord[key], rightRecord[key]));
}

function workerOperationErrorCode(code: string): AuditErrorCode {
  if (AUDIT_ERROR_CODES.includes(code as AuditErrorCode) && code !== 'UNKNOWN') return code as AuditErrorCode;
  return 'WORKER_OPERATION_FAILED';
}

export function recordWorkerDiagnostic(options: ConnectedFacadeOptions, event: Extract<LineWorkerEvent,
  { type: 'error' | 'catalogRefreshStatus' }>): void {
  if (!options.audit) return;
  try {
    if (event.type === 'catalogRefreshStatus') {
      const upstreamCode = event.state === 'degraded' && event.serverError
        ? talkServerError(event.serverError.slice('LINE_TALK_'.length))?.upstreamCode : undefined;
      options.audit.observed('line_catalog_refresh', { initiator: 'worker', accountId: event.accountId,
        workerInstanceId: event.workerInstanceId,
        ...(upstreamCode === undefined ? {} : { diagnostic: { operation: 'catalog_refresh', stage: 'read',
          category: 'denied', recovery: 'none', upstreamCode } as const }),
        ...(event.state === 'degraded'
          ? { errorCode: workerOperationErrorCode(event.serverError ?? event.code) } : { resultCode: 'catalog_refresh_recovered' }) });
      return;
    }
    const errorCode = workerOperationErrorCode(event.code);
    if (!AUDIT_ERROR_CODES.includes(errorCode)) return;
    if (event.diagnostic) {
      options.audit.failure(event.diagnostic, { initiator: 'worker', accountId: event.accountId,
        workerInstanceId: event.workerInstanceId, ...(event.requestId ? { requestId: event.requestId } : {}),
        background: !event.requestId && (event.diagnostic.operation === 'poll' || event.diagnostic.category === 'event_publish_failed' || event.diagnostic.category === 'queue_full') }, errorCode, 'worker_operation_error');
      return;
    }
    options.audit.observed('worker_operation_error', { initiator: 'worker', accountId: event.accountId,
      workerInstanceId: event.workerInstanceId, errorCode,
      ...(event.diagnostic ? { diagnostic: event.diagnostic } : {}),
      ...(event.requestId ? { requestId: event.requestId } : {}) });
  } catch { /* Diagnostics cannot affect command results or worker readiness. */ }
}

export function recordKnownServerResult(options: ConnectedFacadeOptions, event: Extract<LineWorkerEvent,
  { type: 'ownProfileResult' | 'sendResult' | 'unsendResult' | 'addFriendResult' }>): void {
  if (!options.audit || typeof event.error !== 'string' || !isLineServerErrorCode(event.error)) return;
  const relation = event.type === 'addFriendResult';
  // A LINE server code of either family is a real code. An add-friend call can return a Talk code or a Relation code.
  const projection = event.error.startsWith('LINE_RELATION_ADD_') ? relationAddServerError(event.error.slice('LINE_RELATION_ADD_'.length))
    : event.error.startsWith('LINE_TALK_') ? talkServerError(event.error.slice('LINE_TALK_'.length)) : null;
  if (!projection) return;
  const operation = event.type === 'ownProfileResult' ? 'refreshOwnProfile' : event.type === 'sendResult' ? 'sendText'
    : event.type === 'unsendResult' ? 'unsendMessage' : 'addFriendByMid';
  try {
    options.audit.failure({ operation, stage: 'response', category: 'denied', recovery: 'none',
      upstreamCode: projection.upstreamCode }, { initiator: 'worker', accountId: event.accountId,
      workerInstanceId: event.workerInstanceId, requestId: event.requestId }, projection.code,
    relation ? 'friend_add_attempt' : 'worker_operation_error');
  } catch { /* Diagnostics cannot affect command results. */ }
}

export function recordAttachmentServerResult(options: ConnectedFacadeOptions,
  event: Extract<LineWorkerEvent, { type: 'attachmentResult'; status: 'failed' | 'expired' }>): void {
  if (!options.audit || !event.serverErrorCode?.startsWith('LINE_TALK_')) return;
  const projection = talkServerError(event.serverErrorCode.slice('LINE_TALK_'.length));
  if (!projection || event.upstreamCode !== projection.upstreamCode) return;
  try {
    options.audit.failure({ operation: 'downloadAttachment', stage: 'response', category: 'denied',
      recovery: 'none', upstreamCode: projection.upstreamCode },
    { initiator: 'worker', accountId: event.accountId, workerInstanceId: event.workerInstanceId,
      requestId: event.attachmentId }, projection.code, 'worker_operation_error');
  } catch { /* Diagnostics cannot affect downloads. */ }
}

/** Production composition root. Every external process and OS effect is supplied explicitly. */
export function createPermissionCommandService(
  repository: Pick<AgentPermissionRepository, 'getExecutionPolicy' | 'setExecutionPolicy' | 'getState' | 'setPermission' | 'setGroupAdmin'>,
  transport: PermissionCommandTransport,
  onPolicyChanged: () => void,
  locale: Locale | string = 'en',
  onDiagnostic?: (diagnostic: import('@line-agent/contracts').SafeDiagnostic) => void,
  onPermissionsChanged?: () => void,
  groupMembers?: PermissionCommandOptions['groupMembers'],
): PermissionCommandService {
  return new PermissionCommandService(repository, transport, { onPolicyChanged, locale, ...(onDiagnostic ? { onDiagnostic } : {}),
    ...(onPermissionsChanged ? { onPermissionsChanged } : {}), ...(groupMembers ? { groupMembers } : {}) });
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

/** Startup auto-login failure tagged with the failing step. Carries only platform discriminants, never token or message data. */
class StartupStageError extends Error {
  readonly code?: unknown;
  constructor(readonly stage: 'admission' | 'spawn' | 'dispatch' | 'response', readonly retryable: boolean, cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Startup failed');
    this.name = cause instanceof Error && cause.name === 'TimeoutError' ? 'TimeoutError' : 'StartupStageError';
    this.code = cause && typeof cause === 'object' ? (cause as { code?: unknown }).code : undefined;
  }
}
/** Fallback when the gateway does not expose its effective bound; equals the gateway default. */
const DEFAULT_WORKER_RESPONSE_TIMEOUT_MS = 30_000;
/** Single delayed retry for a failed startup auto-login. */
const STARTUP_AUTOLOGIN_RETRY_DELAY_MS = 5_000;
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
  let closing = false;
  let shutdownPromise: Promise<void> | undefined;
  const inFlight = new Set<Promise<unknown>>();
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
  let pendingMonitorRefresh: { accountId: string; sourceId: string; generation: number; pending: boolean } | null = null;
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
    if (closing || !code || !MONITOR_RETRY_CODES.has(code)) return;
    clearMonitorRetry();
    const delay = monitorRetryDelayMs;
    monitorRetryDelayMs = Math.min(delay * 2, MONITOR_RETRY_MAX_MS);
    monitorRetryTimer = setTimeout(() => {
      monitorRetryTimer = null;
      if (closing || externalImportOwner) return;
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
  let identityReadAbort: AbortController | null = null;
  const recoveryTimers = new Set<ReturnType<typeof setTimeout>>();
  const avatarRefreshFlights = new Map<string, Promise<IpcResult>>();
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
    if (closing || !lineServiceReady || monitorDispatchFlight) return;
    monitorDispatchFlight = track(async () => {
      const ready = await options.pool.query<{ account_id: string }>("SELECT account_id FROM line_accounts WHERE product_role='AGENT' AND mode='ACTIVE_CONTROL'");
      for (const row of ready.rows) {
        if (closing || !lineService.binding(row.account_id)) continue;
        const receipts = await externalMonitor.listPendingAgentDispatchReceipts(row.account_id,50);
        for (const receipt of receipts) {
          if (closing) return;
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
    closing = true;
    await disposeMemoryEmbedder();
    clearMonitorRetry();
    manualMediaAdmission.shutdown();
    externalImportOwner?.abort.abort();
    identityReadAbort?.abort();
    const earlyErrors = await runCleanupInOrder([
      () => ownAvatarRefreshScheduler?.shutdown(),
      () => { for (const timer of recoveryTimers) clearTimeout(timer); recoveryTimers.clear(); },
      () => unsubscribeAuth?.(), () => unsubscribeWorkerExit?.(), () => unsubscribeEvent?.(),
      () => unsubscribeBinding?.(), () => unsubscribeRestartBinding?.(), () => unsubscribeModeChange?.(),
    ]);
    const earlyOwners = await Promise.allSettled([
      stopMcpHttpServer, stopMcpService, stopLineSend, stopAgentService, stopDelivery, stopDownloadBridge,
      stopAttachmentService, stopAttachmentStorageService, stopLineMedia, stopPreview, stopAttachmentOpen, stopPublishSnapshot, stopContentReprojection,
    ].map((cleanup) => Promise.resolve().then(cleanup)));
    earlyErrors.push(...earlyOwners.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map((result) => result.reason));
    while (inFlight.size) await Promise.allSettled([...inFlight]);
    const roomErrors = lineServiceReady ? await runCleanupInOrder([() => lineService.idleRoomEffects()]) : [];
    if (earlyErrors.length || roomErrors.length) {
      throw new AggregateError([...earlyErrors, ...roomErrors], 'Startup admission drain encountered cleanup errors');
    }
  });
  startupCleanup.add(() => { for (const timer of recoveryTimers) clearTimeout(timer); recoveryTimers.clear(); });
  function track<T>(work: () => Promise<T>, context: TrackedOperationContext): Promise<T> {
    return trackOperation(work, context, {
      inFlight,
      isClosing: () => closing,
      onFailure: (diagnostic, identity) => options.audit?.failure(diagnostic, identity),
    });
  }
  function admitted<T>(work: () => Promise<T>, context: TrackedOperationContext): Promise<T> {
    return closing ? Promise.reject(new Error('Service is closing')) : track(work, context);
  }
  function onceCleanup(action: () => void | Promise<void>): () => Promise<void> {
    let result: Promise<void> | undefined;
    return () => result ??= Promise.resolve().then(action).catch((error: unknown) => {
      options.audit?.failure(diagnosticFailure('shutdown', 'cleanup', error));
      throw error;
    });
  }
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
  const accountSources = new AccountSourceRepository(options.pool);
  /** The source of a job (its recorded source when it has one), else the effective default source of the provider. */
  const quotaAccount = async (provider: AgentProvider, sourceId?: string | null): Promise<{ id: string; kind: 'system' | 'managed' }> => {
    const row = (sourceId ? await accountSources.get(sourceId) : null) ?? await accountSources.effectiveDefault(provider);
    return { id: row.sourceId, kind: row.kind };
  };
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
  let externalBridgeAutoDownload = await settings.getExternalBridgeAutoDownload().catch(() => false);
  // Switch of the add friend from a chat. Default off (a missing row means off); a read error counts as off. Loaded once here and updated on each set; the admission reads the stored value.
  let addFriendBasisEnabled = await settings.getLineAddFriendBasis().catch(() => false);
  // Intervals between two non-live bridge downloads, for each kind. Loaded once here and updated on each set (no restart).
  let externalBridgeDownloadIntervals = await settings.getExternalBridgeDownloadIntervals().catch(() => DEFAULT_DOWNLOAD_BRIDGE_INTERVALS);
  // Video and audio use the file interval.
  const bridgeDownloadGapMs = (kind: BridgeKind): number => randomIntervalMs(externalBridgeDownloadIntervals[kind === 'image' ? 'image' : 'file']);
  // Switch that allows every Chrome extension download of the bridge. Default false. Loaded once here and updated on each set.
  let externalBridgeDownloadEnabled = await settings.getExternalBridgeDownloadEnabled().catch(() => false);
  let conversationSettingsError: string | null = null;
  let conversationSettings = await settings.getConversationSettings().catch((error: unknown) => {
    options.audit?.failure(diagnosticFailure('database', 'read', error));
    conversationSettingsError = 'Unable to load conversation settings';
    return { attachmentAutoAttemptLimit: 3, showAgentStatusMarkers: true, agentStatusIcons: DEFAULT_AGENT_STATUS_ICONS,
      agentStatusRotationIntervalSeconds: 10 };
  });
  // Resident Claude settings: read once here (no UI). A failed read keeps the defaults.
  const agentRuntime = await settings.getAgentRuntimeSettings().catch((error: unknown) => {
    options.audit?.failure(diagnosticFailure('database', 'read', error));
    return AGENT_RUNTIME_DEFAULTS;
  });
  // Resident limits set in Settings → System: read here and applied on each save. A failed read keeps the defaults.
  let agentResidentLimits = await settings.getAgentResidentLimits().catch((error: unknown) => {
    options.audit?.failure(diagnosticFailure('database', 'read', error));
    return DEFAULT_AGENT_RESIDENT_LIMITS;
  });
  options.agent.setResidentLimits?.({ maxResidents: agentResidentLimits.maxResidents, idleMs: agentResidentLimits.idleMinutes * 60_000 });
  let settingsTail: Promise<void> = Promise.resolve();
  const friendWhitelist = new FriendWhitelistRepository(options.pool);
  const autoresponders = new AutoResponderRepository(options.pool);
  const workspace = options.workspaceAuthority ?? await WorkspaceAuthority.load(settings);
  const admins = new AdminRepository(options.pool);
  const permissionRepository = new AgentPermissionRepository(options.pool);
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
          const provider = await resolveChatProvider(settings, (await settings.getConversationAgent(request.key))?.provider);
          const account = await quotaAccount(provider);
          await mkdir(directory, { recursive: true });
          // Only Codex reads an image in the tool-less judge turn. Claude gets the file name and the text only.
          if (provider === 'codex' && request.imageRelativePath) image = await attachmentStorageService.prepareClassifierImage(request.imageRelativePath).catch(() => null);
          const result = await agent.judge({ provider, prompt: buildClassifierPrompt(request.input, image !== null), systemPrompt: CLASSIFIER_SYSTEM_PROMPT,
            workspacePath: directory, timeoutMs: CLASSIFIER_TIMEOUT_MS, account, ...(image ? { imagePaths: [image.path] } : {}) });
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
    const isCurrent = () => !closing && options.workers.isCurrentActiveControlBinding(binding);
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
      if (closing || !options.workers.isCurrentActiveControlBinding(binding)) return 'stale';
      const claim = await albumNotificationTasks.claimChat(key);
      if (claim.retryAt !== null) { nextRetryAt = claim.retryAt; return 'retry'; }
      if (!claim.claimed) {
        const taskChat = key.chatType === 'direct' || key.chatType === 'group' || key.chatType === 'room'
          ? { chatType: key.chatType, chatId: key.chatId } : undefined;
        if (taskChat && !await skipInvalid(taskChat)) return 'stale';
        return 'continue';
      }
      if (closing || !options.workers.isCurrentActiveControlBinding(binding)) return 'stale';
      try {
        await reconcileAlbumChat(key, binding);
        if (closing || !options.workers.isCurrentActiveControlBinding(binding)) return 'stale';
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
        if (closing || !options.workers.isCurrentActiveControlBinding(binding)) return nextRetryAt;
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
  const agentExtensions = new AgentExtensionsService(
    new AgentExtensionsRepository(options.pool, new BackendSecretCodec(options.agentExtensionSecretBackend ?? new DpapiUserSecretBackend())),
    () => ({ ...defaultImportLocations(), ...options.agentExtensionImport }));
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
  const purgeTodos = () => { void todoRepository.purgeClosed().catch(() => undefined); };
  purgeTodos();
  const todoPurgeTimer = setInterval(purgeTodos, 24 * 3_600_000);
  todoPurgeTimer.unref();
  startupCleanup.add(() => clearInterval(todoPurgeTimer));
  // Todo judge: decides the pending candidates of the automatic capture one at a time (a fast, tool-less judge turn in the empty judge folder,
  // on the default provider and its default account). It runs once at startup and after each stored message. A failure leaves the todo open.
  // The Jev judge decides first (same settings, daily limit and usage count as the task judge); the CLI judge is the fallback.
  const todoJudge = new TodoJudgeService({ store: todoRepository,
    ...(jevSettings ? { jev: new JevTodoJudge({ settings: jevSettings, usage: jevUsage,
      onUnavailable: (code) => { options.audit?.failure({ operation: 'agent', stage: 'response', category: code === 'jev_timeout' ? 'timeout' : 'unavailable', recovery: 'retry', detail: code }); } }) } : {}),
    ...(options.agent.judge && options.freeModeJudgeDirectory ? { judge: async ({ prompt, systemPrompt, timeoutMs }) => {
      const provider = await resolveDefaultProvider(settings);
      const account = await quotaAccount(provider);
      await mkdir(options.freeModeJudgeDirectory!, { recursive: true });
      return (await options.agent.judge!({ provider, prompt, systemPrompt, workspacePath: options.freeModeJudgeDirectory!, timeoutMs, account })).text;
    } } : {}),
    onSettled: () => { if (!closing) options.publish?.({ type: 'todosChanged' }); },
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
    resolveExtensions: () => agentExtensions.resolveForRun(),
    getExecutionLevel: async () => (await permissionRepository.getExecutionPolicy()).level,
    resolveProjectFolders: async (key) => await projectFolders?.resolveMounts(key) ?? [],
    mapNetworkDrives: mapNetworkDrivePaths,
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
  mcpService = new McpService({ pool: options.pool, tokens: mcpTokens, messages, approvalBroker, lineSend: agentLineSend,
    agentMemory: { checkpoint: (jobId) => checkpoint.request(jobId), duplicateThreshold: memoryDuplicateThreshold, vectorMinMargin: memoryVectorMinMargin, ...(memoryEmbedder ? { embedder: memoryEmbedder } : {}) }, schedules: agentSchedules, tasks: new AgentTaskRepository(options.pool), chatFolders: attachmentStorageService,
    ...(codexAssist ? { codexAssist } : {}),
    ...(options.trashItem ? { deleteFiles: { writableFolders: (jobId: string) => agentJobEnvironment.writableFolders(jobId), trash: options.trashItem } } : {}),
    externalSessions: externalSessionService, externalAttachmentWorkspace: async () => workspace.current().catch(() => null),
    // attachmentService is created below; read_message_attachment reads it only when an Agent job calls the tool.
    jobFileAccess: (jobId) => agentService.runFileAccess(jobId),
    attachments: { recoverFromLocalDownloads: (attachmentId) => attachmentService.recoverFromLocalDownloads(attachmentId), resolveReadyPath: (attachmentId) => attachmentService.resolveReadyPath(attachmentId),
      downloadById: (attachmentId, signal) => attachmentService.downloadById(attachmentId, signal),
      registerDownloadWait: (jobId, attachmentId) => agentService.registerAttachmentWaits(jobId, [attachmentId]) },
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

  const auditWorkerStop = async (binding: WorkerBinding, stop: () => Promise<void>, initiator: 'user' | 'system' = 'system'): Promise<void> => {
    const correlationId = options.audit?.request('worker_stop', { initiator, accountId: binding.accountId,
      workerInstanceId: binding.workerInstanceId, reasonCode: 'operator_action' });
    try {
      await stop();
      if (correlationId) options.audit?.complete(correlationId, 'succeeded', { resultCode: 'worker_stopped' });
    } catch (error) {
      if (correlationId) options.audit?.complete(correlationId, 'failed', { errorCode: 'WORKER_STOP_FAILED' });
      throw error;
    }
  };
  const auditSecretClear = async (accountId: string, initiator: 'user' | 'system', correlation?: { requestId?: string; loginAttemptId?: string },
    lineTransport?: LineTransportKind): Promise<void> => {
    if (!options.secretStore) return;
    const correlationId = options.audit?.request('secret_clear', { initiator, accountId,
      ...(correlation?.requestId ? { requestId: correlation.requestId } : {}),
      ...(correlation?.loginAttemptId ? { loginAttemptId: correlation.loginAttemptId } : {}),
      reasonCode: initiator === 'user' ? 'operator_action' : 'auth_invalidated' });
    try {
      await options.secretStore.clear(accountId, lineTransport);
      if (correlationId) options.audit?.complete(correlationId, 'succeeded', { resultCode: 'secret_removed' });
    } catch (error) {
      if (correlationId) options.audit?.complete(correlationId, 'failed', { errorCode: 'SECRET_CLEAR_FAILED' });
      throw error;
    }
  };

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
  const bridgeVerificationCache = new Map<string, BridgeVerificationCounts>();
  const bridgeVerificationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // In memory only: LINE phone registration of each signed-in account, read once by the worker after login.
  const phoneRegisteredByAccount = new Map<string, boolean | null>();
  startupCleanup.add(() => { for (const timer of bridgeVerificationTimers.values()) clearTimeout(timer); bridgeVerificationTimers.clear(); });
  // A failed count keeps the safe fallback (gate closed). The error goes to the audit failure path with a safe code.
  const reportBridgeCountError = (error: unknown): void => {
    try { options.audit?.failure(diagnosticFailure('attachment', 'read', error), { background: true }); } catch { /* Diagnostics never change the snapshot. */ }
  };
  const bridgeVerificationSummary = async (accountId: string) => {
    let counts = bridgeVerificationCache.get(accountId);
    if (!counts) {
      counts = await messages.countBridgeVerification(accountId).catch((error: unknown) => { reportBridgeCountError(error); return undefined; });
      if (counts) bridgeVerificationCache.set(accountId, counts);
    }
    const empty = { match: 0, mismatch: 0, notInStore: 0, nativeIncomplete: 0, storeIncomplete: 0 };
    const own: BridgeVerificationCounts = counts ?? { image: empty, file: empty, video: empty, audio: empty };
    const kindSummary = (kind: BridgeKind) => ({ ...own[kind], threshold: bridgeGateThreshold(kind), open: isBridgeGateOpen(kind, own) });
    return { image: kindSummary('image'), file: kindSummary('file') };
  };
  const refreshBridgeVerification = async (accountId: string): Promise<void> => {
    if (closing) return;
    try { bridgeVerificationCache.set(accountId, await messages.countBridgeVerification(accountId)); } catch (error) { reportBridgeCountError(error); return; }
    if (!closing) await publishSnapshot().catch(() => undefined);
  };
  // The audit row is written by a queue. The count is read at once and again after a short delay, when the row is stored.
  const scheduleBridgeVerificationRefresh = (accountId: string): void => {
    if (closing) return;
    void refreshBridgeVerification(accountId);
    const previous = bridgeVerificationTimers.get(accountId);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => { bridgeVerificationTimers.delete(accountId); void refreshBridgeVerification(accountId); }, 2_500);
    timer.unref?.();
    bridgeVerificationTimers.set(accountId, timer);
  };
  const recordBridgeVerification = (record: { accountId: string; attachmentId: string; correlationId: string;
    verification: { result: BridgeVerifyResult; detail: string } }): void => {
    if (closing) return;
    const { result, detail } = record.verification;
    // Names only. The detail never holds a key, an id or a metadata value.
    options.audit?.observed('bridge_message_verify', { initiator: 'system', accountId: record.accountId, requestId: record.attachmentId,
      correlationId: record.correlationId, resultCode: BRIDGE_VERIFY_RESULT_CODES[result],
      diagnostic: { operation: 'attachment', stage: 'read', detail, recovery: 'none',
        category: result === 'match' || result === 'identity_match' ? 'unknown' : result === 'mismatch' ? 'invalid_response' : result === 'not_in_store' || result === 'store_incomplete' ? 'unavailable' : 'invalid_input' } });
    scheduleBridgeVerificationRefresh(record.accountId);
  };
  publishSnapshot = createCoalescedSnapshotPublisher(async () => {
    const snapshot = await health.snapshot();
    const buildTrustState = options.officialBuildTrust ? await options.officialBuildTrust.state().catch(() => null) : null;
    const officialBuildFor = (account: { productRole?: string | null | undefined }) => account.productRole === 'PRIMARY_ADMIN' && buildTrustState?.lastObserved
      ? { officialLineBuild: { version: buildTrustState.lastObserved.version, status: buildTrustState.lastObserved.verdict } } : {};
    const accountsWithManualSend = await Promise.all(snapshot.accounts.map(async (account) => {
      if (account.status !== 'connected') {
        const [stored, agentAccount] = await Promise.all([accounts.getAccount(account.accountId),
          account.productRole === 'PRIMARY_ADMIN' ? accounts.listAuthenticatedAccounts() : Promise.resolve([])]);
        const agent = agentAccount.find((item) => item.productRole === 'AGENT');
        const verifiedBinding = !!stored?.ownMid && await externalAdminAuthorized(agent, stored.ownMid);
        const capability = await accounts.resolveCapabilities(account.accountId);
        // A missing importer with a factory counts as available: the start tries to create it again.
        const canStartExternalImport = (officialImporter ? !!officialImporter.readOfficialSnapshot && !!officialImporter.readOfficialMonitor
          : options.createOfficialSnapshotImporter !== undefined) && account.productRole === 'PRIMARY_ADMIN'
          && verifiedBinding && account.status === 'disconnected' && !externalImportOwner;
        return { ...account, canSendManually: false, canStartExternalImport, hasVerifiedLineIdentity: !!stored?.ownMid,
          externalImportProgress: externalImportProgress.get(account.accountId) ?? null, ...officialBuildFor(account) };
      }
      const [stored, capabilities, binding] = await Promise.all([
        accounts.getAccount(account.accountId), accounts.resolveCapabilities(account.accountId), options.workers.binding(account.accountId),
      ]);
      const canSendManually = !!stored?.ownMid && (stored.productRole === 'AGENT' || stored.productRole === 'PRIMARY_ADMIN')
        && stored.mode !== 'PAUSED' && capabilities?.canWriteLine === true && !!binding
        && binding.mode !== 'PAUSED' && lineService.isAuthenticatedReady(binding)
        && options.workers.isCurrentManualSendBinding(binding);
      return { ...account, canSendManually, canStartExternalImport: false, hasVerifiedLineIdentity: !!stored?.ownMid,
        externalImportProgress: externalImportProgress.get(account.accountId) ?? null, ...officialBuildFor(account) };
    }));
    // Every device other than the default DESKTOPWIN shows its device value; DESKTOPWIN leaves the field absent.
    const accountsWithTransport = await Promise.all(accountsWithManualSend.map(async (account) => {
      const kind = await transportOf(account.accountId);
      const phone = account.status === 'connected' ? phoneRegisteredByAccount.get(account.accountId) : undefined;
      const withPhone = phone === undefined ? account : { ...account, phoneRegistered: phone };
      return kind === 'DESKTOPWIN' ? withPhone : { ...withPhone, lineTransport: kind };
    }));
    const bridgeStatus = downloadBridge?.status();
    const accountsWithBridge = await Promise.all(accountsWithTransport.map(async (account) => account.productRole === 'PRIMARY_ADMIN' && downloadBridge
      ? { ...account, downloadBridge: bridgeStatus?.accountId === account.accountId
        ? { state: bridgeStatus.state, ...(bridgeStatus.code ? { code: bridgeStatus.code } : {}),
          ...(bridgeStatus.detail ? { detail: bridgeStatus.detail } : {}),
          ...(bridgeStatus.qrExpiresAt !== undefined ? { qrExpiresAt: bridgeStatus.qrExpiresAt } : {}),
          ...(bridgeStatus.identity ? { identity: bridgeStatus.identity } : {}), autoDownload: externalBridgeAutoDownload,
          downloadEnabled: externalBridgeDownloadEnabled, intervals: externalBridgeDownloadIntervals, verification: await bridgeVerificationSummary(account.accountId) }
        : { state: 'not_configured' as const, autoDownload: externalBridgeAutoDownload,
          downloadEnabled: externalBridgeDownloadEnabled, intervals: externalBridgeDownloadIntervals, verification: await bridgeVerificationSummary(account.accountId) } }
      : account));
    const agentAccountSources = accountSourceService ? await accountSourceService.list().catch(() => null) : null;
    const agentAutoFailoverEnabled = agentAccountSources ? await settings.getAgentAutoFailoverEnabled().catch(() => null) : null;
    return { ...snapshot, accounts: accountsWithBridge, ...(agentAccountSources ? { agentAccountSources } : {}), ...(agentAutoFailoverEnabled !== null ? { agentAutoFailoverEnabled } : {}),
      addFriendBasisEnabled };
  }, (event) => options.publish?.(event));
  stopPublishSnapshot = onceCleanup(() => publishSnapshot.shutdown());
  startupCleanup.add(stopPublishSnapshot);
  const unsubscribeBuildTrust = options.officialBuildTrust?.onChange(() => {
    if (!closing) void publishSnapshot().catch(() => undefined);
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
        if (closing) return;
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
    if (closing) return;
    if (auth.sourceId !== undefined) accountSourceService?.record(auth.sourceId, auth);
    void (async () => {
      // A status of a source that is not the default of its provider must not replace the provider status.
      if (auth.sourceId !== undefined && auth.sourceId !== (await quotaAccount(auth.provider)).id) return;
      if (auth.status === 'error') options.audit?.failure({ ...diagnosticFailure('provider_auth', 'authenticate'), provider: auth.provider });
      applyProviderAuthStatus(health, auth);
    })().catch(() => undefined).then(() => publishSnapshot()).catch(() => undefined);
  });
  if (unsubscribeAuth) startupCleanup.add(unsubscribeAuth);
  unsubscribeWorkerExit = options.workers.onWorkerExit?.((binding) => {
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
      if (job.sourceType !== 'line') return;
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
  const sessionDistill = new SessionDistillService({ pool: options.pool, provider: () => resolveDefaultProvider(settings), workspace,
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
      const provider = await resolveDefaultProvider(settings);
      const account = await quotaAccount(provider);
      await mkdir(options.freeModeJudgeDirectory!, { recursive: true });
      return (await options.agent.judge!({ provider, prompt, systemPrompt, workspacePath: options.freeModeJudgeDirectory!, timeoutMs, account })).text;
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
    { accountSources, failover, attachmentAutoAttemptLimit: () => conversationSettings.attachmentAutoAttemptLimit, tasks: new AgentTaskRepository(options.pool), ...(options.agentUpgradeNotice ? { upgradeNotice: options.agentUpgradeNotice } : {}), residentTurnTimeoutMs: agentRuntime.turnTimeoutSeconds * 1000, residentStallMs: agentRuntime.turnStallSeconds * 1000,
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
  providerQuotaService = new ProviderQuotaService((provider, account) => agentService.queryQuota(provider, account));
  if (options.accountsDirectory) {
    accountSourceService = new AccountSourceService({ repository: accountSources, bridge: options.agent, accountsDirectory: options.accountsDirectory,
      quota: providerQuotaService, quotaState: (sourceId) => providerQuota.get(sourceId),
      busySourceIds: async () => new Set((await options.pool.query<{ account_source_id: string }>(
        "SELECT DISTINCT account_source_id FROM agent_jobs WHERE account_source_id IS NOT NULL AND status IN ('queued','running')")).rows.map((row) => row.account_source_id)),
      onChange: () => { if (!closing) void publishSnapshot().catch(() => undefined); },
      onDiagnostic: (code, sourceId) => options.audit?.failure({ ...diagnosticFailure('agent', 'execute'), detail: `${code}:${sourceId}` }) });
  }
  agentService.setStatusRotationIntervalSeconds(conversationSettings.agentStatusRotationIntervalSeconds);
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
      clearExternalSession: (identity, generation, capturedSessionId) => agents.clearExternalSession(residentSessionKey(identity), generation, capturedSessionId),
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
    isAutoDownloadEnabled: () => externalBridgeAutoDownload,
    isDownloadEnabled: () => externalBridgeDownloadEnabled,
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
        if (closing) return;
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
  attachmentService.setAutomaticAttemptLimit(conversationSettings.attachmentAutoAttemptLimit);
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
      onKeyReady: () => { if (!closing) attachmentService.startOfficialCacheSweep(); },
    });
    const runThumbProbe = (): void => {
      if (closing) return;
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
  const attachmentIntegrity = createAttachmentIntegrity({ repository: messages,
    attemptLimit: () => conversationSettings.attachmentAutoAttemptLimit,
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
  /**
   * Local teardown of an account session that has no server session to end (a pending or failed login), or whose server
   * session is already ended. It stops the worker, releases control and clears the stopped binding. It clears no secrets.
   * Run it inside `supervisor.runLifecycle`.
   */
  const releaseAccountSession = async (accountId: string, binding: WorkerBinding | null | undefined, loginAttemptId: string | undefined,
    initiator: 'user' | 'system'): Promise<void> => {
    chatResourceAdmission.close(accountId, 'LINE logout was confirmed.');
    await stopExternalImportForAccount(accountId);
    if (binding) await auditWorkerStop(binding, () => options.workers.stopBinding(binding), initiator);
    const control = await accounts.getControlState();
    if (control.activeAccountId === accountId) {
      if (binding && supervisor.isCurrent(binding)) supervisor.retireWithinLifecycle(binding);
      else await supervisor.revokeControlAndCancel(control.controlEpoch);
    }
    loginAttempts.delete(accountId);
    completedLoginAttempts.delete(accountId);
    if (binding) lineService.unbind(binding.workerInstanceId);
    const durableBinding = binding ?? await accounts.getWorkerBinding(accountId);
    if (loginAttemptId && durableBinding) await lineService.cancelLoginAttempt(accountId, durableBinding.workerInstanceId, loginAttemptId);
    if (durableBinding && !await accounts.clearStoppedWorkerBinding(durableBinding)) {
      throw new Error('Stopped LINE worker binding changed before compare-clear');
    }
  };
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
  const adminPairings = new AdminPairingService({
    hasPrimary: (accountId) => admins.hasPrimary(accountId),
    bindPrimary: (accountId, chatId, userId) => accounts.bindPrimaryAdministrator(accountId, chatId, userId),
  }, undefined, undefined, {
    store: {
      getPrimary: (accountId) => admins.getPrimaryAdministrator(accountId),
      getVersion: (accountId) => admins.getPrimaryAdministratorVersion(accountId),
      isPrimaryAdministrator: (accountId, chatId, userId) => admins.isPrimaryAdministrator(accountId, chatId, userId),
      ownMid: async (accountId) => (await accounts.getAccount(accountId))?.ownMid ?? null,
      change: (input) => accounts.changePrimaryAdministrator(input),
    },
    // Code 2 is shown by the renderer only. The Agent sends no LINE message at this stage.
    onProgress: (event) => {
      if (closing) return;
      if (event.type === 'await_new') options.publish?.({ type: 'adminChangeProgress', accountId: event.accountId, stage: 'await_new',
        token: event.token, expiresAt: event.expiresAt });
      else if (event.type === 'expired') options.publish?.({ type: 'adminChangeProgress', accountId: event.accountId, stage: 'expired' });
      else options.publish?.({ type: 'adminChangeProgress', accountId: event.accountId, stage: 'failed', code: event.code });
    },
    // The old administrator account stops reading before its role moves; the caller holds the lifecycle lock.
    prepare: async () => {
      const holder = await options.pool.query<{ account_id: string }>("SELECT account_id FROM line_accounts WHERE product_role='PRIMARY_ADMIN'");
      for (const row of holder.rows) await stopExternalImportForAccount(row.account_id);
    },
  });
  startupCleanup.add(() => adminPairings.dispose());
  if (options.downloadBridgeRoot) {
    downloadBridge = new OfficialDownloadBridgeService({
      root: options.downloadBridgeRoot,
      onStatus: (status) => {
        if (closing) return;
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
  /** One-time administrator welcome in the direct chat of the new administrator. Same no-retry rules as the first pairing. */
  const scheduleAdminWelcome = (accountId: string, chatId: string): void => {
    if (closing) return;
    void track(async () => {
      if (closing) return;
      const binding = await options.workers.binding(accountId);
      if (!binding || binding.mode !== 'ACTIVE_CONTROL'
        || !options.workers.isCurrentActiveControlBinding(binding)) {
        console.warn('[admin-pairing] welcome send skipped: binding unavailable');
        return;
      }
      if (closing || !options.workers.isCurrentActiveControlBinding(binding)) return;
      try {
        await assertLineWriteAllowed(accountId);
        if (closing || !options.workers.isCurrentActiveControlBinding(binding)) return;
        const result = await sendLineCommand({ type: 'sendText', ...binding, accountId,
          requestId: randomUUID(), chatType: 'direct', chatId,
          text: systemPrefixed(options.locale ?? 'en', linePrompt(options.locale ?? 'en', 'adminWelcome')), replyToMessageId: null });
        if (result.status !== 'sent') console.warn('[admin-pairing] welcome send did not report sent');
      } catch (error) {
        options.audit?.failure(diagnosticFailure('sendText', 'execute', error),
          { accountId, initiator: 'system', background: true }, 'MESSAGE_SEND_FAILED');
        console.warn('[admin-pairing] welcome send failed');
      }
    }, { operation: 'line_ingest', identity: { accountId, background: true } })
      .catch(() => console.warn('[admin-pairing] welcome send failed'));
  };
  /** Runs the claimed administrator change outside the ingest path, under the lifecycle lock. Real error codes reach the renderer. */
  const runAdminChange = (agentAccountId: string, apply: () => Promise<AdminChangeOutcome>): void => {
    if (closing) return;
    void track(async () => {
      let outcome: AdminChangeOutcome;
      try { outcome = await supervisor.runLifecycle(apply); }
      catch (error) {
        options.audit?.failure(diagnosticFailure('database', 'persist', error), { accountId: agentAccountId, initiator: 'system', background: true });
        const code = error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.message) ? error.message : 'ADMIN_CHANGE_FAILED';
        options.publish?.({ type: 'adminChangeProgress', accountId: agentAccountId, stage: 'failed', code });
        return;
      }
      if (!outcome.ok) {
        options.publish?.({ type: 'adminChangeProgress', accountId: agentAccountId, stage: 'failed', code: outcome.code });
        return;
      }
      // The download login belongs to the former administrator. Close Chrome and delete its profile.
      await downloadBridge?.clear().catch(() => console.warn('[admin-change] download bridge clear failed'));
      // The automatic download toggle belongs to the former administrator setup. It goes back to off.
      externalBridgeAutoDownload = false;
      await settings.setExternalBridgeAutoDownload(false).catch(() => console.warn('[admin-change] auto download reset failed'));
      // The download switch and the verification counts belong to the former administrator too.
      externalBridgeDownloadEnabled = false;
      bridgeVerificationCache.clear();
      await settings.setExternalBridgeDownloadEnabled(false).catch(() => console.warn('[admin-change] download switch reset failed'));
      await publishSnapshot().catch(() => console.warn('[admin-change] snapshot publish failed'));
      options.publish?.({ type: 'adminChangeProgress', accountId: agentAccountId, stage: 'completed',
        newAdminName: outcome.displayName });
      scheduleAdminWelcome(agentAccountId, outcome.newUserId);
    }, { operation: 'line_ingest', identity: { accountId: agentAccountId, background: true } })
      .catch(() => console.warn('[admin-change] change failed'));
  };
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
  const permissionCommands = createPermissionCommandService(permissionRepository, lineReplyTransport,
    publishExecutionPolicyChanged, options.locale ?? 'en', (diagnostic) => options.audit?.failure(diagnostic),
    () => options.publish?.({ type: 'agentPermissionsChanged' }),
    async (key) => new Set((await messages.listConversationMembers(key)).map((member) => member.mid)));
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
    onTurn: (key, turnMessages) => taskChatLink.settleTurn(key, turnMessages),
    onError: (error) => { options.audit?.failure(diagnosticFailure('agent', 'execute', error)); } });
  startupCleanup.add(() => directTurnGate.dispose());
  // New LINE jobs that a transaction committed (the ingest path and the conversation RESPOND): publish the status for the UI and show AMAZING once.
  function publishCommittedLineStatuses(statuses: ReadonlyArray<{ accountId: string; chatType: import('@line-agent/contracts').ConversationKey['chatType']; chatId: string; sourceMessageId: string | null;
    jobId: string; status: AgentJobStatusProjection['status']; revision: string }>): void {
    for (const projection of statuses) {
      if (isWritableChatType(projection.chatType)) {
        publishAgentJobStatus({ ...projection, chatType: projection.chatType, sourceType: 'line' });
        // Best effort and detached: a queued LINE job shows AMAZING once; this never blocks or fails ingest.
        try { agentService.noteQueued({ ...projection, chatType: projection.chatType }); } catch { /* display only */ }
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
      for (const provider of ['claude', 'codex'] as const) {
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
  // The periodic settle (restart: false) starts only after the restart gate is open. One run at a time: a tick skips while the run before it
  // is not finished. A failure is logged and the interval goes on.
  const CONVERSATION_SETTLE_INTERVAL_MS = 60_000;
  let conversationSettleRunning = false;
  /** The settle run in progress. It never rejects. stopPeriodicWork awaits it. */
  let conversationSettleRun: Promise<void> | undefined;
  let conversationSettleTimer: ReturnType<typeof setInterval> | undefined;
  /** True after stopPeriodicWork: the restart gate may open late, and it must not start the periodic work again. */
  let periodicWorkStopped = false;
  function runConversationSettle(): Promise<void> {
    if (closing || conversationSettleRunning) return Promise.resolve();
    conversationSettleRunning = true;
    const run = (async () => {
      try { await settleConversationTurns(conversationPortDeps, { restart: false }); } catch (error) {
        console.warn(`[conv] settle failed ${error instanceof Error ? error.name : 'error'}`);
      } finally { conversationSettleRunning = false; conversationSettleRun = undefined; }
    })();
    conversationSettleRun = run;
    return run;
  }
  // After the gate is open: the skill tidy (every day). It runs once at the start, one run at a time; a failure is logged and the next tick
  // tries again.
  const skillTidyTask = createPeriodicTask({ name: 'skill tidy', intervalMs: 24 * 3_600_000, run: () => new AgentSkillRepository(options.pool).tidySkills(new Date()),
    isClosing: () => closing, log: (line) => console.warn(line) });
  // The backfill of the memory vectors (every 5 minutes, 50 rows at most per run). It does nothing when the embedder is not ready.
  const memoryBackfillTask = createPeriodicTask({ name: 'memory backfill', intervalMs: 5 * 60_000,
    run: async () => {
      if (!memoryEmbedder) return;
      const result = await new AgentMemoryRepository(options.pool, { embedder: memoryEmbedder }).backfillEmbeddings({ limit: 50 });
      if (!result.ready) return;
      if (result.embedded > 0) console.info(`[memory-embedder] backfill embedded=${result.embedded} remaining=${result.remaining}`);
    },
    isClosing: () => closing, log: (line) => console.warn(line) });
  // The one stop of all periodic work that uses the database pool (settle, skill tidy, memory backfill) and of the memory embedder. It stops
  // every timer, disposes the embedder for good (an open embed call returns null, so a backfill run ends fast), and awaits the run in
  // progress of each task. Both close paths (start-up failure and normal shutdown) await it before the pool closes.
  const stopPeriodicWork = async (): Promise<void> => {
    periodicWorkStopped = true;
    if (conversationSettleTimer) clearInterval(conversationSettleTimer);
    conversationSettleTimer = undefined;
    const ended = [skillTidyTask.stop(), memoryBackfillTask.stop(), conversationSettleRun ?? Promise.resolve()];
    await memoryEmbedder?.dispose();
    await Promise.allSettled(ended);
  };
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
      if (periodicWorkStopped) return;
      conversation.openGate();
      agentService.openStartGate();
      delivery.openGate();
      conversationSettleTimer = setInterval(() => { void runConversationSettle(); }, CONVERSATION_SETTLE_INTERVAL_MS);
      conversationSettleTimer.unref?.();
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
    isClosing: () => closing,
    schedule: (run, delayMs) => {
      const timer = setTimeout(() => { recoveryTimers.delete(timer); run(); }, delayMs);
      timer.unref?.();
      recoveryTimers.add(timer);
    },
    log: (line) => console.warn(line) });
  lineService = new LineService(accounts, messages, settings,
    { send: async (command) => { await sendLineCommand(command); } }, agentService, options.secretStore, attachmentService,
    async (envelope, secretCandidate, ownMid, capturedBinding) => {
      const postNotificationSubtype = nativePostNotificationSubtype(envelope);
      if (!closing && capturedBinding?.mode === 'ACTIVE_CONTROL' && postNotificationSubtype === 'album') {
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
      if (closing) return;
      void track(async () => {
        for (const change of changes) {
          const conversation = await health.conversation(change.key);
          if (conversation) options.publish?.({ type: 'messageStored', key: change.key, messageId: change.messageId, conversation });
        }
        todoJudge.kick();
      }, { operation: 'line_ingest', identity: { ...(changes[0] ? { accountId: changes[0].key.accountId } : {}), background: true } }).catch(() => undefined);
    }, options.locale ?? 'en', (diagnostic) => options.audit?.failure(diagnostic), freeMode, projectFolders,
    (input) => agentLineSend.sendSystemText(input),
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
    new TodoCommandService({ store: todoRepository, onChanged: () => { if (!closing) options.publish?.({ type: 'todosChanged' }); } }),
    directTurnGate, taskChatLink, conversation);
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
    if (signal?.aborted || closing) return false;
    const current = await options.workers.binding(binding.accountId);
    if (signal?.aborted || closing || !current || current.workerInstanceId !== binding.workerInstanceId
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

  function schedulePendingDeliveryRecovery(accountId: string): void {
    if (closing) return;
    // Mode-change callbacks run inside the gateway's acknowledgement handler;
    // defer replay until it has published full mode/binding readiness.
    const timer = setTimeout(() => {
      recoveryTimers.delete(timer);
      if (!closing) void track(() => delivery.recoverPending(accountId),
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

  unsubscribeEvent = options.workers.onEvent((instance, event) => closing ? Promise.resolve() : track(async () => {
    if (!lineService.isCurrentWorkerEvent(instance, event)) return;
    if (event.type === 'accountSettings') {
      phoneRegisteredByAccount.set(event.accountId, event.phoneRegistered);
      await publishSnapshot();
      return;
    }
    if (event.type === 'authInvalidated') {
      phoneRegisteredByAccount.delete(event.accountId);
      try {
        options.audit?.observed('line_auth_invalidated', { initiator: 'worker', accountId: event.accountId,
          workerInstanceId: event.workerInstanceId, reasonCode: 'auth_invalidated',
          ...(event.code !== undefined && AUDIT_ERROR_CODES.includes(event.code) ? { errorCode: event.code } : {}) });
      } catch { /* The audit never changes the invalidation teardown. */ }
      // Settle a pending user logout from this exact binding before teardown unbinds it.
      await lineService.handleWorkerEvent(instance, event);
      // Fence archived resource IO before lifecycle/database teardown can yield.
      chatResourceAdmission.close(event.accountId, 'LINE authentication was invalidated.');
      const binding: WorkerBinding = event;
      // Use the method of the worker that lost its login. During a method switch it differs from the stored marker.
      const invalidatedWorker = await options.workers.binding(event.accountId);
      const invalidatedTransport = invalidatedWorker?.workerInstanceId === instance
        ? resolveLineTransport(invalidatedWorker.lineTransport) : await transportOf(event.accountId);
      const loginAttemptId = loginAttempts.get(event.accountId) ?? null;
      await supervisor.runLifecycle(async () => {
        if (!await accounts.invalidateWorkerBinding(binding)) return;
        if (loginAttemptId && loginAttempts.get(event.accountId) === loginAttemptId) {
          loginAttempts.delete(event.accountId);
          await options.secretStore?.closeLogin(event.accountId, instance, loginAttemptId);
        }
        if (supervisor.isCurrent(binding)) supervisor.retireWithinLifecycle(binding);
        await auditWorkerStop(binding, () => options.workers.stopBinding(binding));
        lineService.unbind(instance);
        await auditSecretClear(event.accountId, 'system', loginAttemptId ? { loginAttemptId } : undefined, invalidatedTransport);
        if (loginAttemptId) options.publish?.({ type: 'lineLoginState', accountId: event.accountId, loginAttemptId,
          state: 'reauth_required', message: 'LINE credentials were rejected. Sign in again with QR.' });
        await publishSnapshot();
      });
      return;
    }
    if (event.type === 'error' && event.code === CHROME_LTSM_UNAVAILABLE_CODE) {
      // The worker could not load its ltsm assets. They were removed or changed after the preflight.
      // Do the same teardown as for an authentication failure, but keep the stored session.
      // The account needs the assets again, not a new login. The diagnostic has no path.
      recordWorkerDiagnostic(options, event);
      chatResourceAdmission.close(event.accountId, 'LINE Chrome assets became unavailable.');
      const binding: WorkerBinding = event;
      const loginAttemptId = loginAttempts.get(event.accountId) ?? null;
      await supervisor.runLifecycle(async () => {
        if (!await accounts.invalidateWorkerBinding(binding)) return;
        if (loginAttemptId && loginAttempts.get(event.accountId) === loginAttemptId) {
          loginAttempts.delete(event.accountId);
          await options.secretStore?.closeLogin(event.accountId, instance, loginAttemptId);
        }
        if (supervisor.isCurrent(binding)) supervisor.retireWithinLifecycle(binding);
        await auditWorkerStop(binding, () => options.workers.stopBinding(binding));
        lineService.unbind(instance);
        options.publish?.({ type: 'lineLoginState', accountId: event.accountId, loginAttemptId,
          state: 'reauth_required', message: 'LINE Chrome 安全模組檔案無法使用；請先在登入設定中偵測或重新選擇檔案。' });
        await publishSnapshot();
      });
      return;
    }
    if (event.type === 'loginFailure') {
      if (loginAttempts.get(event.accountId) !== event.loginAttemptId) return;
      options.audit?.failure({ operation: 'loginQr', stage: 'authenticate', reason: event.code,
        category: event.code === 'LOGIN_TIMEOUT' ? 'timeout' : event.code === 'LOGIN_ATTEMPT_REPLACED' ? 'cancelled' : 'authentication_required',
        recovery: event.code === 'LOGIN_ATTEMPT_REPLACED' ? 'none' : 'relogin',
        ...('detail' in event && event.detail !== undefined ? { detail: event.detail } : {}) },
        { accountId: event.accountId, workerInstanceId: event.workerInstanceId, loginAttemptId: event.loginAttemptId });
      loginAttempts.delete(event.accountId);
      // A failed QR login ends logged out. A token login (startup or resume) and a replaced or busy attempt keep the old state.
      const endsLoggedOut = (event.code === 'LOGIN_FAILED' || event.code === 'LOGIN_TIMEOUT')
        && lineService.loginAttemptKind(event.accountId, instance, event.loginAttemptId) === 'qr';
      const sessionRejected = event.code === 'LOGIN_FAILED'
        && lineService.loginAttemptKind(event.accountId, instance, event.loginAttemptId) === 'token' && isTokenLoginRejection(event);
      await lineService.handleWorkerEvent(instance, event);
      if (!lineService.isCurrentWorkerEvent(instance, event)) return;
      if (sessionRejected) {
        // LINE rejected the stored session with HTTP 4xx. A restart would reuse it, so the account needs a new login. Secrets stay.
        await supervisor.runLifecycle(async () => {
          const running = await options.workers.binding(event.accountId) ?? supervisor.binding(event.accountId);
          if (running && running.workerInstanceId !== instance) return;
          await accounts.setConnectionStatus(event.accountId, 'reauth_required');
          options.publish?.({ type: 'lineLoginState', accountId: event.accountId, loginAttemptId: event.loginAttemptId,
            state: 'reauth_required', message: event.message });
        });
        await publishSnapshot();
        return;
      }
      if (endsLoggedOut) {
        await supervisor.runLifecycle(async () => {
          const running = await options.workers.binding(event.accountId) ?? supervisor.binding(event.accountId);
          // Another worker owns the account now: leave it alone.
          if (running && running.workerInstanceId !== instance) return;
          // The login saved no secret. The attempt is already closed, so no attempt id is passed.
          await releaseAccountSession(event.accountId, running, undefined, 'system');
          await accounts.setConnectionStatus(event.accountId, 'disconnected');
          options.publish?.({ type: 'lineLoginState', accountId: event.accountId, loginAttemptId: event.loginAttemptId,
            state: 'disconnected', message: event.message });
          options.publish?.({ type: 'controlChanged', control: (await publishSnapshot.read()).control });
        });
        await publishSnapshot();
        return;
      }
      options.publish?.({ type: 'lineLoginState', accountId: event.accountId, loginAttemptId: event.loginAttemptId,
        state: 'degraded', message: event.message });
      await publishSnapshot();
      return;
    }
    if ((event.type === 'qr' || event.type === 'pin' || event.type === 'login')
      && loginAttempts.get(event.accountId) !== event.loginAttemptId) return;
    if ((event.type === 'batch' || event.type === 'historyResult')
      && (await accounts.resolveCapabilities(event.accountId))?.connectionMode === 'EXTERNAL_MONITOR') return;
    const insertedMessageIds = await lineService.handleWorkerEvent(instance, event);
    if (event.type === 'login' && !lineService.isCurrentWorkerEvent(instance, event)) {
      const rejected = await options.workers.binding(event.accountId);
      if (rejected?.workerInstanceId === instance && rejected.controlEpoch === event.controlEpoch) {
        await supervisor.runLifecycle(async () => {
          if (supervisor.isCurrent(rejected)) supervisor.retireWithinLifecycle(rejected);
          loginAttempts.delete(event.accountId);
          await auditWorkerStop(rejected, () => options.workers.stopBinding(rejected));
          lineService.unbind(instance);
          // An Agent cannot be its own admin: say so when the login MID equals the Primary Admin slot's official identity.
          const rejectedAccount = await accounts.getAccount(event.accountId);
          const slotAccount = (await accounts.listAuthenticatedAccounts()).find((item) => item.productRole === 'PRIMARY_ADMIN');
          const sameAsAdmin = rejectedAccount?.productRole === 'AGENT' && !!slotAccount?.ownMid && slotAccount.ownMid === event.ownMid;
          const identityMismatch = rejectedAccount?.productRole === 'AGENT' && !!rejectedAccount.ownMid && rejectedAccount.ownMid !== event.ownMid;
          if (identityMismatch) {
            options.audit?.failure({ ...diagnosticFailure('loginQr', 'authenticate'), reason: 'AGENT_IDENTITY_MISMATCH',
              category: 'denied', recovery: 'relogin' }, { accountId: event.accountId, workerInstanceId: instance, loginAttemptId: event.loginAttemptId });
            await accounts.setConnectionStatus(event.accountId, 'disconnected');
            const snapshot = await publishSnapshot.read();
            const oldDisplayName = (snapshot.accounts.find((item) => item.accountId === event.accountId)?.displayName ?? 'Agent')
              .replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 256);
            const scannedDisplayName = event.displayName?.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, 256) || null;
            options.publish?.({ type: 'lineLoginState', accountId: event.accountId, loginAttemptId: event.loginAttemptId,
              state: 'disconnected', message: 'A different LINE account was scanned; the Agent account was not changed.' });
            options.publish?.({ type: 'agentIdentityMismatch', accountId: event.accountId, loginAttemptId: event.loginAttemptId,
              oldDisplayName, scannedDisplayName });
          } else options.publish?.({ type: 'lineLoginState', accountId: event.accountId, loginAttemptId: event.loginAttemptId,
            state: 'degraded', message: sameAsAdmin
              ? '這個 LINE 帳號已被設為主要管理者，Agent 不能與主要管理者是同一個帳號，請改用另一個 LINE 帳號登入 Agent。'
              : 'LINE MID does not match the reserved account role or verified Primary Admin binding.' });
          await publishSnapshot();
        });
      }
      return;
    }
    if (!lineService.isCurrentWorkerEvent(instance, event)) return;
    if (event.type === 'qr') {
      if (event.code.length > 2048) throw new Error('QR payload exceeds the local rendering limit');
      const imageDataUrl = await toDataURL(event.code, { type: 'image/png', width: 320, margin: 2, errorCorrectionLevel: 'M' });
      if (!lineService.isCurrentWorkerEvent(instance, event)) return;
      if (imageDataUrl.length > 256_000 || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(imageDataUrl)) {
        throw new Error('QR payload could not be encoded safely');
      }
      options.publish?.({ type: 'lineQr', accountId: event.accountId, loginAttemptId: event.loginAttemptId, imageDataUrl });
    }
    if (event.type === 'pin') options.publish?.({ type: 'linePin', accountId: event.accountId, loginAttemptId: event.loginAttemptId, pin: event.pin });
    if (event.type === 'login') {
      if (!lineService.isCurrentWorkerEvent(instance, event)) return;
      completedLoginAttempts.set(event.accountId, event.loginAttemptId);
      phoneRegisteredByAccount.delete(event.accountId);
      await updateChatResourceReadiness(instance, event);
      await noteOwnAvatarAccountConnected(event.accountId);
      options.publish?.({ type: 'lineLoginState', accountId: event.accountId, loginAttemptId: event.loginAttemptId, state: 'connected', message: null });
      await publishSnapshot();
    }
    if (event.type === 'status') {
      if (event.state === 'ready') {
        await updateChatResourceReadiness(instance, event);
        await noteOwnAvatarAccountConnected(event.accountId);
      }
      if (event.state === 'ready') await attachmentService.recover(event.accountId);
      options.publish?.({ type: 'lineLoginState', accountId: event.accountId,
        loginAttemptId: loginAttempts.get(event.accountId) ?? null,
        state: event.state === 'ready' ? 'connected' : event.state === 'degraded' || event.state === 'PROTOCOL_UNVERIFIED' ? 'degraded' : event.state === 'connecting' ? 'connecting' : 'disconnected', message: event.message });
      await publishSnapshot();
    }
    if (event.type === 'error') {
      recordWorkerDiagnostic(options, event);
      return;
    }
    if (event.type === 'sendResult' || event.type === 'unsendResult' || event.type === 'addFriendResult'
      || event.type === 'ownProfileResult') recordKnownServerResult(options, event);
    if (event.type === 'conversationCatalog') await publishSnapshot();
    if (event.type === 'catalogRefreshStatus') {
      recordWorkerDiagnostic(options, event);
      await publishSnapshot();
    }
    if (event.type === 'syncConfirmed') {
      await publishSnapshot().catch(() => undefined);
      return;
    }
    if (event.type === 'historyResult') {
      options.publish?.({ type: 'lineHistorySynced', requestId: event.requestId,
        accountId: event.accountId, chatType: event.chatType, chatId: event.chatId, nextCursor: event.nextCursor });
      for (const messageId of insertedMessageIds ?? []) {
        const key = { accountId: event.accountId, chatType: event.chatType, chatId: event.chatId } as const;
        const conversation = await health.conversation(key);
        if (conversation) options.publish?.({ type: 'messageStored', key, messageId, conversation });
      }
      await publishSnapshot();
    }
    if (event.type === 'batch' || event.type === 'squareBatch') {
      const inserted = new Set(insertedMessageIds ?? []);
      const latestByConversation = new Map<string, typeof event.envelopes[number]>();
      for (const envelope of event.envelopes) if (inserted.has(envelope.messageId)) {
        latestByConversation.set(JSON.stringify([envelope.accountId, envelope.chatType, envelope.chatId]), envelope);
      }
      for (const envelope of latestByConversation.values()) {
        const key = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId } as const;
        const conversation = await health.conversation(key);
        if (conversation) options.publish?.({ type: 'messageStored', key, messageId: envelope.messageId, conversation });
      }
      todoJudge.kick();
    }
  }, { operation: 'line_ingest', identity: { accountId: event.accountId, workerInstanceId: instance,
    ...('requestId' in event && typeof event.requestId === 'string' ? { requestId: event.requestId } : {}),
    ...('loginAttemptId' in event && typeof event.loginAttemptId === 'string' ? { loginAttemptId: event.loginAttemptId } : {}),
    background: true } }));
  if (unsubscribeEvent) startupCleanup.add(unsubscribeEvent);
  const bindsOnStart = options.workers.onBinding !== undefined;
  async function restoreTokenForBinding(binding: Bound, signal?: AbortSignal): Promise<void> {
    if (closing || signal?.aborted || !(await options.secretStore?.load(binding.accountId, binding.lineTransport))?.token) return;
    if (closing || signal?.aborted) return;
    const current = await options.workers.binding(binding.accountId);
    if (!current || current.workerInstanceId !== binding.workerInstanceId || current.controlEpoch !== binding.controlEpoch) return;
    const loginAttemptId = randomUUID();
    loginAttempts.set(binding.accountId, loginAttemptId);
    try { await lineService.requestTokenLogin(binding.accountId, binding.workerInstanceId, loginAttemptId); }
    catch (error) {
      if (loginAttempts.get(binding.accountId) === loginAttemptId) loginAttempts.delete(binding.accountId);
      throw error;
    }
  }
  unsubscribeBinding = options.workers.onBinding?.((binding, signal) => {
    chatResourceAdmission.close(binding.accountId, 'A new account worker binding was observed.');
    chatResourceAdmission.observeBinding(binding);
    return admitted(async () => {
      if (signal.aborted) throw new Error('Worker binding cancelled');
      await lineService.bind(binding, signal);
      if (signal.aborted) throw new Error('Worker binding cancelled');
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
      await supervisor.runLifecycle(async () => {
        if (signal.aborted) return;
        const current = await options.workers.binding(binding.accountId);
        if (signal.aborted || !current || current.accountId !== binding.accountId
          || current.workerInstanceId !== binding.workerInstanceId || current.controlEpoch !== binding.controlEpoch) return;
        if (binding.mode === 'ACTIVE_CONTROL'
          && !await supervisor.adoptWithinLifecycle(current, supervisedWorker(current), true)) return;
      }, signal);
      if (signal.aborted) return;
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

  async function recoverPendingAfterReady(binding: Bound, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || closing || binding.mode !== 'ACTIVE_CONTROL'
      || !lineService.isAuthenticatedReady(binding) || !options.workers.isCurrentActiveControlBinding(binding)) return;
    if (!await waitModeAckReportingTimeout(binding, 'ACTIVE_CONTROL', signal, 'delivery')) return;
    if (signal?.aborted) return;
    const current = await options.workers.binding(binding.accountId);
    if (!current || current.mode !== 'ACTIVE_CONTROL' || current.accountId !== binding.accountId
      || current.workerInstanceId !== binding.workerInstanceId || current.controlEpoch !== binding.controlEpoch
      || !lineService.isAuthenticatedReady(current) || !options.workers.isCurrentActiveControlBinding(current)) return;
    await delivery.recoverPending(binding.accountId);
    // The Sessions that waited for a binding judge again. While the restart gate is closed the judge waits for it (ConversationService gate).
    conversation.bindingRestored(binding.accountId);
    if ((await accounts.getAccount(binding.accountId))?.productRole !== 'AGENT') return;
    if (signal?.aborted || closing || !lineService.isAuthenticatedReady(current)
      || !options.workers.isCurrentActiveControlBinding(current)) return;
    const commandReplyChatId = await sendUpdatedNotice(current);
    await sendAdminUpdatedNotice(current, commandReplyChatId);
    await sendRestartedNotice(current);
    const archiveBinding = asChatResourceBinding(current);
    if (archiveBinding) albumDispatcher.recover(binding.accountId, archiveBinding);
  }

  /**
   * After a restart that the LINE `/更新` command started: one "updated" reply to the Primary Admin direct chat.
   * The flag is cleared before the send, so a failed send is never retried and two ready events never send twice.
   */
  async function sendUpdatedNotice(binding: Bound): Promise<string | null> {
    const control = options.updateControl;
    const notice = control?.pendingNotice();
    if (!control || !notice || notice.accountId !== binding.accountId || closing) return null;
    try { await control.clearNotice(); } catch { return null; }
    try {
      if (!await admins.isPrimaryAdministrator(notice.accountId, notice.chatId, notice.chatId)) return null;
      await assertLineWriteAllowed(notice.accountId);
      if (closing || !options.workers.isCurrentActiveControlBinding(binding)) return null;
      await sendLineCommand({ type: 'sendText', ...binding, accountId: notice.accountId, requestId: randomUUID(),
        chatType: 'direct', chatId: notice.chatId,
        text: systemPrefixed(options.locale ?? 'en', linePrompt(options.locale ?? 'en', 'updateDone', { version: notice.version })), replyToMessageId: null });
      return notice.chatId;
    } catch { console.warn('[update-command] updated notice send failed'); return null; }
  }

  /**
   * After a restart that the LINE `/restart` command started: one "restarted" reply to the same direct chat.
   * The notice is cleared before the send, so a failed send is never retried and two ready events never send twice.
   */
  async function sendRestartedNotice(binding: Bound): Promise<void> {
    const control = options.restartControl;
    const notice = control?.pendingNotice();
    if (!control || !notice || notice.accountId !== binding.accountId || closing) return;
    try { await control.clearNotice(); } catch { return; }
    try {
      if (!await admins.isPrimaryAdministrator(notice.accountId, notice.chatId, notice.chatId)) return;
      await assertLineWriteAllowed(notice.accountId);
      if (closing || !options.workers.isCurrentActiveControlBinding(binding)) return;
      const result = await sendLineCommand({ type: 'sendText', ...binding, accountId: notice.accountId, requestId: randomUUID(),
        chatType: 'direct', chatId: notice.chatId,
        text: systemPrefixed(options.locale ?? 'en', linePrompt(options.locale ?? 'en', 'restartDone')), replyToMessageId: null });
      // A failed send does not throw; only a sent notice counts as done.
      if (result.status !== 'sent') return;
      try { options.audit?.outcome('restart_command', 'succeeded', { initiator: 'user', accountId: notice.accountId, reasonCode: 'operator_action' }); }
      catch { /* Audit is diagnostic only. */ }
    } catch { console.warn('[restart-command] restarted notice send failed'); }
  }

  /**
   * After a restart that finished any update: one "updated" message to the Primary Admin direct chat of the Agent account.
   * It runs after the worker is authenticated and holds the current ACTIVE_CONTROL binding (the caller checks both).
   * The stored flag is cleared before the send, so a failed send is never retried and two ready events never send twice.
   * `commandReplyChatId` is the chat that the `/更新` reply already went to; a reply to the Primary Admin chat covers this notice.
   */
  async function sendAdminUpdatedNotice(binding: Bound, commandReplyChatId: string | null): Promise<void> {
    const control = options.updateControl;
    const notice = control?.pendingAdminNotice?.();
    if (!control || !notice || closing) return;
    try { await control.clearAdminNotice?.(); } catch { return; }
    try {
      const primary = await admins.getPrimaryAdministrator(binding.accountId);
      if (!primary || adminNoticeCoveredByCommand(commandReplyChatId, primary.chatId)) return;
      if (!await admins.isPrimaryAdministrator(binding.accountId, primary.chatId, primary.userId)) return;
      await assertLineWriteAllowed(binding.accountId);
      if (closing || !options.workers.isCurrentActiveControlBinding(binding)) return;
      await sendLineCommand({ type: 'sendText', ...binding, accountId: binding.accountId, requestId: randomUUID(),
        chatType: 'direct', chatId: primary.chatId,
        text: systemPrefixed(options.locale ?? 'en', linePrompt(options.locale ?? 'en', 'updateDone', { version: notice.version })), replyToMessageId: null });
    } catch (error) { console.warn('[update-notice] admin updated notice send failed', error instanceof Error ? error.message : 'unknown'); }
  }

  async function startStoredAccount(account: Awaited<ReturnType<AccountRepository['getAccount']>> & {}): Promise<Bound> {
    await stopExternalImportForAccount(account.accountId);
    if (!account.productRole) throw new Error('LINE account role is unclassified; worker start is blocked');
    const lineTransport = await transportOf(account.accountId);
    const ltsmBlock = await chromeLtsmBlock(lineTransport);
    if (ltsmBlock) throw new StartupStageError('admission', false, new ChromeLtsmUnavailableError(ltsmBlock));
    let control: Awaited<ReturnType<AccountRepository['getControlState']>>;
    let mode: Bound['mode'] = account.mode === 'ACTIVE_CONTROL' ? 'ACTIVE_CONTROL' : 'MONITOR_ONLY';
    try {
      control = await accounts.getControlState();
      if (account.productRole === 'PRIMARY_ADMIN' && control.activeAccountId === account.accountId) {
        throw new StartupStageError('admission', false, new Error('Primary Admin account cannot own Agent control'));
      }
      if (account.productRole === 'AGENT' && control.activeAccountId && control.activeAccountId !== account.accountId) {
        throw new StartupStageError('admission', false, new Error('Agent control is owned by a different account; refusing automatic transfer'));
      }
      if (account.productRole === 'AGENT' && !control.activeAccountId) {
        const activation = await accounts.activateControl(account.accountId, control.controlEpoch);
        control = await accounts.getControlState();
        if (!activation.activated && control.activeAccountId !== account.accountId) {
          throw new StartupStageError('admission', false, new Error('Agent could not obtain vacant control'));
        }
        mode = 'ACTIVE_CONTROL';
      }
    } catch (error) { throw error instanceof StartupStageError ? error : new StartupStageError('admission', true, error); }
    const binding: Bound = { accountId: account.accountId, workerInstanceId: randomUUID(), controlEpoch: control.controlEpoch,
      mode, ...transportFields(lineTransport) };
    try {
      await options.workers.start(account.accountId, binding);
      if (!bindsOnStart) await lineService.bind(binding);
    } catch (error) { throw new StartupStageError('spawn', true, error); }
    try { await restoreTokenForBinding(binding); }
    catch (error) {
      await auditWorkerStop(binding, () => options.workers.stopBinding(binding)).catch(() => undefined);
      lineService.unbind(binding.workerInstanceId);
      throw new StartupStageError('dispatch', !(error instanceof Error && error.message === 'No saved LINE token for this account'), error);
    }
    if (binding.mode === 'ACTIVE_CONTROL') {
      let adopted = false;
      try { adopted = await supervisor.adoptWithinLifecycle(binding, supervisedWorker(binding)); }
      catch (error) { throw new StartupStageError('response', true, error); }
      if (!adopted) {
        await auditWorkerStop(binding, () => options.workers.stopBinding(binding));
        throw new StartupStageError('response', false, new Error('無法恢復主操作帳號控制權。'));
      }
    }
    return binding;
  }

  async function attemptStartupAutoLogin(account: Parameters<typeof startStoredAccount>[0]): Promise<{ retryable: boolean } | undefined> {
    const correlationId = options.audit?.request('worker_start', { initiator: 'system', accountId: account.accountId, reasonCode: 'startup' });
    try {
      await supervisor.runLifecycle(async () => {
        await accounts.setConnectionStatus(account.accountId, 'disconnected');
        const binding = await startStoredAccount(account);
        if (correlationId) options.audit?.complete(correlationId, 'succeeded', { workerInstanceId: binding.workerInstanceId });
      });
      return undefined;
    } catch (error) {
      const stage = error instanceof StartupStageError ? error.stage : 'unknown';
      const errorCode: AuditErrorCode = stage === 'dispatch' ? 'CREDENTIAL_RESTORE_FAILED' : 'WORKER_OPERATION_FAILED';
      // CHROMEOS without usable ltsm assets. The operator can fix this configuration problem. It is not a temporary fault.
      const ltsmUnavailable = error instanceof StartupStageError && error.code === CHROME_LTSM_UNAVAILABLE_CODE;
      try {
        if (correlationId) {
          options.audit?.complete(correlationId, 'failed', { errorCode, diagnostic: ltsmUnavailable
            ? { ...diagnosticFailure('startup', stage, error), category: 'unavailable', recovery: 'check_configuration' }
            : diagnosticFailure('startup', stage, error) });
        }
      } catch { /* Diagnostics cannot change the degraded outcome. */ }
      await options.workers.stop(account.accountId).catch((stopError: unknown) => {
        options.audit?.failure(diagnosticFailure('startup', 'cleanup', stopError), { accountId: account.accountId, initiator: 'system' }, 'WORKER_STOP_FAILED');
      });
      await accounts.setConnectionStatus(account.accountId, ltsmUnavailable ? 'reauth_required' : 'degraded').catch((statusError: unknown) => {
        options.audit?.failure(diagnosticFailure('database', 'persist', statusError), { accountId: account.accountId, initiator: 'system' }, 'DATABASE_WRITE_FAILED');
      });
      return { retryable: !(error instanceof StartupStageError) || error.retryable };
    }
  }

  /** One non-blocking retry; the timer is tracked in recoveryTimers so shutdown cancels it. A failed retry stays degraded. */
  function scheduleStartupAutoLoginRetry(account: Parameters<typeof startStoredAccount>[0]): void {
    if (closing) return;
    const timer = setTimeout(() => {
      recoveryTimers.delete(timer);
      if (closing) return;
      void track(async () => {
        // No retry once the token is gone (authentication invalidated) or the account was paused/removed.
        const current = await accounts.getAccount(account.accountId);
        const saved = await options.secretStore?.load(account.accountId, await transportOf(account.accountId));
        if (closing || !saved?.token || !current || current.mode === 'PAUSED') return;
        await attemptStartupAutoLogin(current);
      }, { operation: 'startup', identity: { accountId: account.accountId, background: true } }).catch(() => undefined);
    }, STARTUP_AUTOLOGIN_RETRY_DELAY_MS);
    recoveryTimers.add(timer);
  }

  async function reloginAccountWithQr(accountId: string, requestId: string, requestedTransport?: LineTransportKind): Promise<IpcResult> {
    return supervisor.runLifecycle(async () => {
      const account = await accounts.getAccount(accountId);
      if (!account) { await stopExternalImportForAccount(accountId); return failure(requestId, 'ACCOUNT_NOT_FOUND', 'LINE account not found.'); }
      // Reject the administrator before anything stops. External monitoring must keep running.
      if (!PRIMARY_ADMIN_LINE_LOGIN_ENABLED && account.productRole === 'PRIMARY_ADMIN') return failure(requestId, ADMIN_MONITOR_ONLY, 'The administrator account uses external monitoring only.');
      await stopExternalImportForAccount(accountId);
      if (!account.productRole) return failure(requestId, 'ACCOUNT_ROLE_UNCLASSIFIED', 'This account has no verified Agent or Primary Admin role.');
      if (account.mode === 'PAUSED') return failure(requestId, 'ACCOUNT_PAUSED', 'This LINE account is paused.');
      // No requested method means the current method of the account. A different method is only stored after the QR login succeeds.
      const lineTransport = resolveLineTransport(requestedTransport ?? await transportOf(accountId));
      const ltsmBlock = await chromeLtsmBlock(lineTransport);
      if (ltsmBlock) return chromeLtsmUnavailable(requestId, ltsmBlock);
      let control = await accounts.getControlState();
      if (account.productRole === 'PRIMARY_ADMIN' && control.activeAccountId === accountId) {
        return failure(requestId, 'ADMIN_CONTROL_FORBIDDEN', 'Primary Admin accounts cannot own Agent control.');
      }
      if (account.productRole === 'AGENT' && control.activeAccountId && control.activeAccountId !== accountId) {
        return failure(requestId, 'AGENT_CONTROL_CONFLICT', 'Another account owns control; Agent relogin is blocked.');
      }
      let accountMode = account.mode;
      if (account.productRole === 'AGENT' && !control.activeAccountId) {
        const activation = await accounts.activateControl(accountId, control.controlEpoch);
        control = await accounts.getControlState();
        if (!activation.activated && control.activeAccountId !== accountId) {
          return failure(requestId, 'AGENT_CONTROL_CONFLICT', 'Agent could not obtain vacant control.');
        }
        accountMode = 'ACTIVE_CONTROL';
      }
      if (account.mode === 'ACTIVE_CONTROL' && control.activeAccountId !== accountId) {
        return failure(requestId, 'ACCOUNT_NOT_ACTIVE', 'Account control state changed; refresh and retry.');
      }
      const previous = await options.workers.binding(accountId) ?? supervisor.binding(accountId);
      if (previous) {
        await auditWorkerStop(previous, () => options.workers.stopBinding(previous));
        lineService.unbind(previous.workerInstanceId);
        if (previous.mode === 'ACTIVE_CONTROL' && supervisor.isCurrent(previous)
          && !supervisor.retireWithinLifecycle(previous)) throw new Error('Stopped LINE worker no longer owns active control');
      }
      await accounts.setConnectionStatus(accountId, 'disconnected');
      const binding: Bound = { accountId, workerInstanceId: randomUUID(), controlEpoch: control.controlEpoch, mode: accountMode,
        ...transportFields(lineTransport) };
      try {
        await options.workers.start(accountId, binding);
        if (binding.mode === 'ACTIVE_CONTROL' && !await supervisor.adoptWithinLifecycle(binding, supervisedWorker(binding))) {
          throw new Error('Fresh LINE worker could not adopt active control');
        }
      } catch (error) {
        await auditWorkerStop(binding, () => options.workers.stopBinding(binding)).catch(() => undefined);
        lineService.unbind(binding.workerInstanceId);
        await accounts.setConnectionStatus(accountId, 'degraded');
        throw error;
      }
      if (!bindsOnStart) await lineService.bind(binding);
      const loginAttemptId = randomUUID();
      loginAttempts.set(accountId, loginAttemptId);
      options.publish?.({ type: 'lineLoginState', accountId, loginAttemptId, state: 'connecting', message: null });
      try { await lineService.requestQrLogin(accountId, binding.workerInstanceId, loginAttemptId); }
      catch (error) {
        if (loginAttempts.get(accountId) === loginAttemptId) loginAttempts.delete(accountId);
        await options.secretStore?.closeLogin(accountId, binding.workerInstanceId, loginAttemptId).catch(() => undefined);
        options.audit?.failure(diagnosticFailure('loginQr', 'dispatch', error), { accountId, loginAttemptId });
        options.publish?.({ type: 'lineLoginState', accountId, loginAttemptId, state: 'degraded',
          message: 'LINE QR login failed to start.' });
        throw error;
      }
      return accepted(requestId);
    });
  }

  async function replaceAgentAccountWithQr(accountId: string, requestId: string, requestedTransport?: LineTransportKind): Promise<IpcResult> {
    return supervisor.runLifecycle(async () => {
      let createdAccountId: string | null = null;
      try {
        chatResourceAdmission.close(accountId, 'Agent account replacement was requested.');
        await stopExternalImportForAccount(accountId);
        const old = await accounts.getAccount(accountId);
        if (!old || old.productRole !== 'AGENT' || !old.ownMid) return failure(requestId, 'AGENT_REPLACEMENT_STALE', 'Agent 帳號已變更，請重新整理後再試。');
        if (loginAttempts.has(accountId)) return failure(requestId, 'AGENT_LOGIN_IN_PROGRESS', '請先取消目前的 LINE 登入，再更換 Agent 帳號。', true);
        // Fail fast. Do this before Main stops or replaces anything.
        const ltsmBlock = await chromeLtsmBlock(requestedTransport);
        if (ltsmBlock) return chromeLtsmUnavailable(requestId, ltsmBlock);
        await stopAndClearWorkerBinding(accountId, 'user');
        let control = await accounts.getControlState();
        if (control.activeAccountId && control.activeAccountId !== accountId) {
          options.audit?.failure({ ...diagnosticFailure('revokeControl', 'admission'), category: 'denied', recovery: 'none' }, { accountId, requestId });
          return failure(requestId, 'AGENT_CONTROL_CONFLICT', '另一個帳號仍持有控制權，Agent 帳號尚未更換。');
        }
        if (control.activeAccountId === accountId) {
          const revoked = await supervisor.revokeControlAndCancel(control.controlEpoch);
          if (!revoked.revoked) return failure(requestId, 'AGENT_CONTROL_CONFLICT', 'Agent 控制狀態已變更，請重新整理後再試。');
          control = await accounts.getControlState();
        }
        await auditSecretClear(accountId, 'user', { requestId });
        await accounts.setConnectionStatus(accountId, 'disconnected');
        const reserved = await accounts.replaceAgentAccount(accountId, control.controlEpoch);
        if (!reserved.ok) {
          const message = reserved.code === 'AGENT_WORKER_ACTIVE' ? 'Agent LINE 工作程序尚未停止，帳號未更換。'
            : reserved.code === 'AGENT_CONTROL_ACTIVE' ? 'Agent 控制權尚未停止，帳號未更換。' : 'Agent 帳號已變更，請重新整理後再試。';
          options.audit?.failure({ ...diagnosticFailure('database', 'persist'), category: 'denied', recovery: 'retry' }, { accountId, requestId });
          return failure(requestId, reserved.code, message, true);
        }
        createdAccountId = reserved.account.accountId;
        // The new account has no marker yet. Store the chosen transport before the worker starts.
        await options.secretStore?.setTransport(createdAccountId, requestedTransport ?? 'DESKTOPWIN');
        const binding = await startStoredAccount(reserved.account);
        const loginAttemptId = randomUUID();
        loginAttempts.set(binding.accountId, loginAttemptId);
        options.publish?.({ type: 'lineLoginState', accountId: binding.accountId, loginAttemptId, state: 'connecting', message: null });
        await lineService.requestQrLogin(binding.accountId, binding.workerInstanceId, loginAttemptId);
        await publishSnapshot();
        return accepted(requestId);
      } catch (error) {
        options.audit?.failure({ ...(createdAccountId ? diagnosticFailure('loginQr', 'dispatch', error)
          : diagnosticFailure('revokeControl', 'execute', error)), ipcAction: 'lineReplaceAgentQr' }, { accountId, requestId });
        if (!createdAccountId) return failure(requestId, 'AGENT_REPLACEMENT_FAILED', 'Agent 帳號未更換；舊帳號的聊天與附件仍保留。請確認狀態後重試。', true);
        if (createdAccountId) {
          const newId = createdAccountId;
          const attemptId = loginAttempts.get(newId);
          if (attemptId) loginAttempts.delete(newId);
          const binding = await options.workers.binding(newId).catch(() => null);
          if (binding) {
            if (attemptId) await options.secretStore?.closeLogin(newId, binding.workerInstanceId, attemptId).catch(() => undefined);
            await auditWorkerStop(binding, () => options.workers.stopBinding(binding)).catch(() => undefined);
            lineService.unbind(binding.workerInstanceId);
            if (supervisor.isCurrent(binding)) supervisor.retireWithinLifecycle(binding);
          }
          const control = await accounts.getControlState().catch(() => null);
          if (control?.activeAccountId === newId) await supervisor.revokeControlAndCancel(control.controlEpoch).catch(() => undefined);
          await accounts.setConnectionStatus(newId, 'disconnected').catch(() => undefined);
        }
        return failure(requestId, 'AGENT_REPLACEMENT_QR_START_FAILED', '新 Agent 帳號已保留，但 QR 登入未能啟動；請重試登入。', true);
      }
    });
  }

  /**
   * New External Monitor attachments of the Primary Admin: after the page commit, verify them against the extension store.
   * The verification runs with the download switches on or off. It reads local extension memory only.
   * The attachment service downloads through the bridge only after a `match`, with both switches on, for a queued image or file
   * that is not older than the new-message limit. It never runs inside the ingest transaction. Errors never reach the monitor.
   */
  const queueNewExternalAttachments = async (accountId: string, changed: ReadonlyArray<{ chatType: string; chatId: string; messageId: string }>): Promise<void> => {
    if (closing || changed.length === 0) return;
    try {
      const rows = await options.pool.query<{ attachment_id: string }>(
        `SELECT a.attachment_id FROM attachments a JOIN messages m ON m.account_id=a.account_id AND m.chat_type=a.chat_type
           AND m.chat_id=a.chat_id AND m.message_id=a.message_id
         WHERE a.account_id=$1 AND a.status='queued' AND a.kind IN ('image','file') AND a.chat_type IN ('direct','group','room')
           AND (a.chat_type,a.chat_id,a.message_id) IN (SELECT * FROM unnest($2::text[],$3::text[],$4::text[]))
           AND m.occurred_at >= now() - ($5::integer * interval '1 millisecond')
           AND EXISTS (SELECT 1 FROM line_accounts la WHERE la.account_id=a.account_id AND la.product_role='PRIMARY_ADMIN')
           AND EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR')`,
        [accountId, changed.map((row) => row.chatType), changed.map((row) => row.chatId), changed.map((row) => row.messageId), EXTERNAL_BRIDGE_AUTO_MAX_AGE_MS]);
      // The bridge verification starts at once. A local success makes the row `ready`. The bridge download then stops at its status guard
      // (the claim needs `queued` or `failed`).
      for (const row of rows.rows) void attachmentService.verifyNewExternalAttachment(row.attachment_id).catch(() => undefined);
    } catch { /* A queue error must not change monitoring. The row waits for a user click. */ }
  };

  /**
   * Local official cache collection for the new External Monitor attachments of the Primary Admin (image, video, audio and file).
   * It uses the same account, source and new-message conditions as the bridge query above, with more kinds. It runs in parallel with the bridge.
   * It never runs inside the ingest transaction. Errors never reach the monitor.
   */
  const collectNewExternalAttachmentsLocally = async (accountId: string, changed: ReadonlyArray<{ chatType: string; chatId: string; messageId: string }>): Promise<void> => {
    if (closing || changed.length === 0) return;
    try {
      const rows = await options.pool.query<{ attachment_id: string }>(
        `SELECT a.attachment_id FROM attachments a JOIN messages m ON m.account_id=a.account_id AND m.chat_type=a.chat_type
           AND m.chat_id=a.chat_id AND m.message_id=a.message_id
         WHERE a.account_id=$1 AND a.status='queued' AND a.kind IN ('image','video','audio','file') AND a.chat_type IN ('direct','group','room','community')
           AND (a.chat_type,a.chat_id,a.message_id) IN (SELECT * FROM unnest($2::text[],$3::text[],$4::text[]))
           AND m.occurred_at >= now() - ($5::integer * interval '1 millisecond')
           AND EXISTS (SELECT 1 FROM line_accounts la WHERE la.account_id=a.account_id AND la.product_role='PRIMARY_ADMIN')
           AND EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR')`,
        [accountId, changed.map((row) => row.chatType), changed.map((row) => row.chatId), changed.map((row) => row.messageId), EXTERNAL_BRIDGE_AUTO_MAX_AGE_MS]);
      for (const row of rows.rows) void attachmentService.collectFromOfficialCache(row.attachment_id).catch(() => undefined);
    } catch { /* A collection error must not change monitoring. The row waits for the sweep or a user click. */ }
  };

  /**
   * Recovered (backlog) External Monitor attachments of the Primary Admin. The first complete polling round is archive-only,
   * so those rows get no new-message verification. After that round, verify the queued rows of the last 7 days one after another.
   * The attachment service downloads only after a `match`, with both switches on. It reads local extension memory only.
   * Errors never reach the monitor.
   */
  const sweepRecoveredExternalAttachments = async (accountId: string, signal: AbortSignal): Promise<void> => {
    if (closing || signal.aborted) return;
    try {
      const rows = await options.pool.query<{ attachment_id: string }>(
        `SELECT a.attachment_id FROM attachments a JOIN messages m ON m.account_id=a.account_id AND m.chat_type=a.chat_type
           AND m.chat_id=a.chat_id AND m.message_id=a.message_id
         WHERE a.account_id=$1 AND a.status='queued' AND a.kind IN ('image','file') AND a.chat_type IN ('direct','group','room')
           AND m.occurred_at >= now() - ($2::integer * interval '1 millisecond')
           AND EXISTS (SELECT 1 FROM line_accounts la WHERE la.account_id=a.account_id AND la.product_role='PRIMARY_ADMIN')
           AND EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR')
         ORDER BY m.occurred_at DESC LIMIT 200`,
        [accountId, EXTERNAL_BRIDGE_RECOVERED_MAX_AGE_MS]);
      for (const row of rows.rows) {
        if (closing || signal.aborted) return;
        await attachmentService.verifyRecoveredExternalAttachment(row.attachment_id).catch(() => undefined);
      }
    } catch { /* A sweep error must not change monitoring. The row waits for a user click. */ }
  };

  /**
   * Identity proof of the download bridge. After the page commit, take the new messages that the Primary Admin sent.
   * The extension store must hold the same message with the same sender as the logged-in Chrome account.
   * It reads local extension memory only. It never waits in the commit path. Errors never reach the monitor.
   */
  const queueBridgeIdentityProof = async (accountId: string, ownMid: string, changed: ReadonlyArray<{ chatType: string; chatId: string; messageId: string }>): Promise<void> => {
    if (closing || changed.length === 0 || !downloadBridge) return;
    const status = downloadBridge.status();
    if (status.accountId !== accountId || status.state !== 'logged_in' || status.identity !== 'pending') return;
    try {
      const rows = await options.pool.query<{ message_id: string }>(
        `SELECT m.message_id FROM messages m
         WHERE m.account_id=$1 AND m.sender_id=$2 AND m.chat_type IN ('direct','group','room')
           AND m.kind IN ('text','sticker','image','video','audio','file') -- The extension stores an own message from another device: handler kS (SEND_MESSAGE) for non-media, handler MS (SEND_CONTENT) for media.
           AND (m.chat_type,m.chat_id,m.message_id) IN (SELECT * FROM unnest($3::text[],$4::text[],$5::text[]))
           AND m.occurred_at >= now() - ($6::integer * interval '1 millisecond')
         ORDER BY m.occurred_at DESC LIMIT 5`,
        [accountId, ownMid, changed.map((row) => row.chatType), changed.map((row) => row.chatId), changed.map((row) => row.messageId), EXTERNAL_BRIDGE_AUTO_MAX_AGE_MS]);
      for (const row of rows.rows) {
        // The result shows in the bridge status detail (`proof=<result>`). Only an error needs a report here.
        void downloadBridge.proveIdentity(row.message_id).catch((error: unknown) => {
          try { options.audit?.failure(bridgeDiagnosticFailure('attachment', 'execute', error), { background: true }); } catch { /* Diagnostics never change monitoring. */ }
        });
      }
    } catch (error) {
      // A proof error must not change monitoring. The next message of the Primary Admin tries again.
      try { options.audit?.failure(diagnosticFailure('attachment', 'read', error), { background: true }); } catch { /* Diagnostics never change monitoring. */ }
    }
  };

  async function runDirectMonitor(input: {
    accountId: string; ownMid: string; sourceId: string; generation: number; modeRevision: number;
    sourceIdentityDigest: string; checkpoint: Record<string, unknown>; signal: AbortSignal;
    setProgress(progress: ExternalImportProgress): void;
  }): Promise<void> {
    const importer = (await ensureOfficialSnapshotImporter())?.readOfficialMonitor;
    let readerReady = false;
    let diagnosticPhase: ExternalMonitorFailurePhase = 'facade_checkpoint_fence';
    let readinessDiagnosticClear: Promise<void> | undefined;
    const repository = async <T>(operation: () => Promise<T>): Promise<T> => {
      try { return await operation(); } catch (error) {
        const failure = externalMonitorDatabaseFailure(error, readerReady ? 'runtime' : 'startup');
        throw new ExternalMonitorDiagnosticFailure(failure.code, failure.stage, failure.detail, diagnosticPhase, failure.errorCode);
      }
    };
    if (!importer) throw new ExternalMonitorDiagnosticFailure('external_monitor_reader_startup_failed', 'startup',
      officialImporterFailure, 'reader_resource_verification');
    const committer: Pick<ExternalMonitorRepository, 'commitDirectPoll'> = externalMonitor;
    let checkpoint = input.checkpoint;
    // The first complete native polling round establishes the monitor high-water mark.
    // Pages within that round remain archive-only, even when the reader paginates.
    let firstMonitorRoundComplete = false;
    const initialState = await repository(() => externalMonitor.getInitialImportState({ accountId: input.accountId, sourceId: input.sourceId,
      generation: input.generation, signal: input.signal }));
    if (!initialState?.initialImportComplete || initialState.sourceIdentityDigest !== input.sourceIdentityDigest) {
      throw new ExternalMonitorDiagnosticFailure('external_monitor_checkpoint_changed', 'startup', undefined, 'facade_checkpoint_fence');
    }
    input.setProgress({ stage: 'monitoring', copiedBytes: null, totalBytes: null,
      committedRows: initialState.committedCount, eligibleRows: initialState.eligibleCount, message: null });
    if (!pendingMonitorRefresh || pendingMonitorRefresh.accountId !== input.accountId
      || pendingMonitorRefresh.sourceId !== input.sourceId || pendingMonitorRefresh.generation !== input.generation) {
      pendingMonitorRefresh = { accountId: input.accountId, sourceId: input.sourceId, generation: input.generation, pending: false };
    }
    try { await importer({
      expectedMid: input.ownMid, sourceIdentityDigest: input.sourceIdentityDigest,
      cursor: importCursor(checkpoint) as ImportCursor | null, signal: input.signal,
      onPhase: (phase) => { diagnosticPhase = phase; },
      onReady: () => {
        if (input.signal.aborted) return;
        readerReady = true;
        readinessDiagnosticClear = clearExternalMonitorDiagnostic(options.externalMonitorDiagnosticPath);
      },
      onProgress: () => {
        input.setProgress({ stage: 'monitoring', copiedBytes: null, totalBytes: null,
          committedRows: initialState.committedCount, eligibleRows: initialState.eligibleCount, message: null });
      },
      onDirectoryPage: async (page, callbackSignal) => {
        diagnosticPhase = 'directory_callback_ack';
        const signal = callbackSignal ?? input.signal;
        if (signal.aborted) throw new Error('Direct LINE monitoring cancelled.');
        const stored = await repository(() => externalMonitor.storeNativeDirectoryPage({ accountId: input.accountId, sourceId: input.sourceId,
          generation: input.generation, expectedModeRevision: input.modeRevision, rows: page.rows, signal }));
        // A changed name must reach the open window even when no message arrives.
        if (stored.contactsChanged > 0 || stored.conversationsChanged > 0) pendingMonitorRefresh!.pending = true;
      },
      onPage: async (page, callbackSignal) => {
        diagnosticPhase = 'first_poll_callback_ack';
        const signal = callbackSignal ?? input.signal;
        if (signal.aborted) throw new Error('Direct LINE monitoring cancelled.');
        if (page.rows.length > 100 || page.tailRows.length > 50 || (page.rows.length > 0 && !page.lastCursor)) {
          throw new Error('Direct LINE source page is malformed.');
        }
        const fence = await repository(() => externalMonitor.readBatchFence({ accountId: input.accountId, sourceId: input.sourceId,
          generation: input.generation, signal }));
        if (fence.expectedModeRevision !== input.modeRevision || !sameJsonValue(fence.expectedCheckpoint, checkpoint)) {
          throw new Error('Direct LINE source checkpoint or authority changed.');
        }
        if (signal.aborted) throw new Error('Direct LINE monitoring cancelled.');
        const nextCursor = page.rows.length ? page.lastCursor! : importCursor(checkpoint);
        const poll: ExternalDirectPollInput = { accountId: input.accountId, sourceId: input.sourceId,
          generation: input.generation, expectedModeRevision: input.modeRevision,
          expectedCheckpoint: fence.expectedCheckpoint, batchId: `direct-${randomUUID()}`,
          cursor: nextCursor ?? {}, forwardObservations: page.rows.map(toExternalObservation),
          tailObservations: page.tailRows.map(toExternalObservation),
          ...(page.tailWindow === undefined ? {} : { tailWindow: { upper: page.tailWindow.upper, lower: page.tailWindow.lower,
            ids: [...page.tailWindow.ids] } }),
          ...(page.unreadCounts === undefined ? {} : { unreadCounts: { entries: page.unreadCounts.entries.map(([id, n]): [string, number] => [id, n]) } }),
          dispatchEligible: firstMonitorRoundComplete,
          signal };
        const committed: ExternalDirectPollResult = await repository(() => committer.commitDirectPoll(poll));
        monitorRetryDelayMs = MONITOR_RETRY_INITIAL_MS;
        requestMonitorDispatch();
        // Only after the first full round (not the backlog) and only for rows that this commit changed.
        if (poll.dispatchEligible === true && !committed.replayed) {
          void queueNewExternalAttachments(input.accountId, committed.changedMessages);
          void collectNewExternalAttachmentsLocally(input.accountId, committed.changedMessages);
          void queueBridgeIdentityProof(input.accountId, input.ownMid, committed.changedMessages);
        }
        // The repository commits this cursor atomically with the page. Advance
        // the local predecessor only after that transaction resolves.
        checkpoint = poll.cursor;
        if (!page.hasMore) {
          // One time for each monitor run: the backlog of the first round gets its verification now.
          if (!firstMonitorRoundComplete) void sweepRecoveredExternalAttachments(input.accountId, input.signal).catch(() => undefined);
          firstMonitorRoundComplete = true;
        }
        if (!committed.replayed && committed.changedMessages.length > 0) pendingMonitorRefresh!.pending = true;
        if (!committed.replayed && committed.unreadChanged > 0) pendingMonitorRefresh!.pending = true;
        if (!page.hasMore && pendingMonitorRefresh!.pending) {
          options.publish?.({ type: 'externalMonitorRoundComplete', accountId: input.accountId });
          todoJudge.kick();
          pendingMonitorRefresh!.pending = false;
        }
        return importCursor(checkpoint);
      },
    }); } catch (error) {
      await readinessDiagnosticClear;
      const stage = readerReady ? 'runtime' : 'startup';
      const phase = error instanceof ExternalMonitorDiagnosticFailure && error.phase ? error.phase : diagnosticPhase;
      throw new ExternalMonitorDiagnosticFailure(classifyExternalMonitorFailure(error, stage), stage, externalMonitorFailureDetail(error), phase,
        error instanceof ExternalMonitorDiagnosticFailure ? error.errorCode : safeErrorCode(error));
    }
  }

  async function beginExternalImport(requestId: string, accountId: string): Promise<IpcResult> {
    if (closing) return failure(requestId, 'SERVICE_CLOSING', 'Service is closing.');
    if (!await ensureOfficialSnapshotImporter()) return failure(requestId, 'EXTERNAL_IMPORT_UNAVAILABLE', 'LINE history import is not available in this build.');
    return supervisor.runLifecycle(async () => {
      if (externalImportOwner) return failure(requestId, 'EXTERNAL_IMPORT_BUSY', 'An official LINE import is already running.', true);
      const account = await accounts.getAccount(accountId);
      const stored = await options.pool.query<{ status: string }>('SELECT status FROM line_accounts WHERE account_id=$1', [accountId]);
      const agent = (await accounts.listAuthenticatedAccounts()).find((item) => item.productRole === 'AGENT');
      const control = await accounts.getControlState();
      if (!account || account.productRole !== 'PRIMARY_ADMIN' || !account.ownMid || account.mode === 'ACTIVE_CONTROL'
        || stored.rows[0]?.status !== 'disconnected' || control.activeAccountId === accountId
        || !await externalAdminAuthorized(agent, account.ownMid)
        || loginAttempts.has(accountId) || await options.workers.binding(accountId)) {
        return failure(requestId, 'EXTERNAL_IMPORT_NOT_ALLOWED', 'External history import requires a verified, logged-out Primary Admin account.', false);
      }
      const capability = await accounts.resolveCapabilities(accountId);
      let previousState: Awaited<ReturnType<ExternalMonitorRepository['getInitialImportState']>> = null;
      let expectedSource: { sourceId: string; generation: number } | null = null;
      if (capability?.selectedSourceType === 'EXTERNAL_MONITOR' && capability.selectedSourceId
        && capability.selectedSourceGeneration !== null) {
        expectedSource = { sourceId: capability.selectedSourceId, generation: capability.selectedSourceGeneration };
        previousState = await externalMonitor.getInitialImportState({ accountId, ...expectedSource });
      }
      if (closing) return failure(requestId, 'SERVICE_CLOSING', 'Service is closing.');
      const abort = new AbortController();
      externalImportOwner = { accountId, abort };
      clearMonitorRetry();
      const progressLog = !previousState?.initialImportComplete && options.externalImportProgressPath
        ? createFirstImportProgressLog(options.externalImportProgressPath, {
          onError: (error) => options.audit?.failure(diagnosticFailure('external_monitor', 'write', error)),
        }) : null;
      let progressLogReady = false;
      let latestCompletedPage: number | null = null;
      let lastSnapshotCopyProgress: { copiedBytes: string | null; totalBytes: string | null } | null = null;
      const setProgress = (progress: ExternalImportProgress) => {
        externalImportProgress.set(accountId, progress);
        if (progressLogReady) progressLog?.record({ stage: progress.stage, completedPage: latestCompletedPage,
          committedRows: progress.committedRows, updatedAt: new Date().toISOString() });
        void publishSnapshot().catch(() => undefined);
      };
      setProgress({ stage: 'checking_source', copiedBytes: null, totalBytes: null, committedRows: previousState?.committedCount ?? '0',
        eligibleRows: previousState?.eligibleCount ?? null, message: null });
      const task = track(async () => {
        try {
          let bound: { sourceId: string; generation: number; modeRevision: number } | null = null;
          let checkpoint: Record<string, unknown> | null = previousState?.cursor ?? null;
          let state = previousState;
          let startingCommittedCount = previousState?.committedCount ?? '0';
          let readyCursor: { createdTime: string; id: string } | null = null;
          let activeSnapshotDigest: string | null = null;
          let activeSourceIdentityDigest: string | null = null;
          if (previousState?.initialImportComplete && expectedSource) {
            let fence: Awaited<ReturnType<ExternalMonitorRepository['readBatchFence']>>;
            try {
              fence = await externalMonitor.readBatchFence({ accountId, sourceId: expectedSource.sourceId,
                generation: expectedSource.generation, signal: abort.signal });
            } catch (error) {
              throw externalMonitorDatabaseFailure(error, 'startup');
            }
            await runDirectMonitor({ accountId, ownMid: account.ownMid!, sourceId: expectedSource.sourceId,
              generation: expectedSource.generation, modeRevision: fence.expectedModeRevision,
              sourceIdentityDigest: previousState.sourceIdentityDigest, checkpoint: fence.expectedCheckpoint ?? {},
              signal: abort.signal, setProgress });
            return;
          }
          const completion = await officialImporter!.readOfficialSnapshot({
            expectedMid: account.ownMid!, signal: abort.signal,
            onProgress(progress) {
              progressLogReady = true;
              if (progress.phase === 'snapshot_copy') {
                lastSnapshotCopyProgress = { copiedBytes: progress.bytesCopied, totalBytes: progress.totalBytes };
              }
              const byteProgress = ['snapshot_hash', 'snapshot_reread'].includes(progress.phase)
                ? lastSnapshotCopyProgress ?? { copiedBytes: null, totalBytes: null }
                : { copiedBytes: progress.bytesCopied, totalBytes: progress.totalBytes };
              const stage = ['snapshot_copy', 'snapshot_hash', 'snapshot_reread'].includes(progress.phase) ? 'copying_snapshot'
                : progress.phase === 'close_line_window' ? 'closing_line_window'
                : progress.phase === 'count' ? 'counting_rows'
                  : progress.phase === 'page_read' ? 'importing_history' : 'checking_source';
              setProgress({ stage, ...byteProgress,
                committedRows: externalImportProgress.get(accountId)?.committedRows ?? state?.committedCount ?? '0',
                eligibleRows: progress.eligibleCount ?? state?.eligibleCount ?? null, message: null });
            },
            async onReady(metadata) {
              progressLogReady = true;
              if (abort.signal.aborted) throw new Error('External import cancelled.');
              activeSnapshotDigest = metadata.snapshotDigest;
              activeSourceIdentityDigest = metadata.sourceIdentityDigest;
              bound = await externalMonitor.bindVerifiedExternalSource({ accountId, ownMid: account.ownMid!,
                sourceIdentityDigest: metadata.sourceIdentityDigest, initialImport: { snapshotDigest: metadata.snapshotDigest,
                  schemaVersion: metadata.schemaVersion, highWater: metadata.highWatermark, eligibleCount: metadata.eligibleCount }, signal: abort.signal });
              state = await externalMonitor.getInitialImportState({ accountId, sourceId: bound.sourceId, generation: bound.generation, signal: abort.signal });
              if (!state || state.sourceIdentityDigest !== metadata.sourceIdentityDigest) throw new Error('Imported LINE source checkpoint could not be verified.');
              if (expectedSource && (expectedSource.sourceId !== bound.sourceId || expectedSource.generation !== bound.generation)) {
                throw new Error('LINE source identity changed. Start the import again to use its new checkpoint.');
              }
              if (state.initialImportComplete) throw new Error('Initial history import is already complete.');
              let restartFromBeginning = false;
              if (state.snapshotDigest !== metadata.snapshotDigest || state.schemaVersion !== metadata.schemaVersion
                || !sameJsonValue(state.highWater, metadata.highWatermark)
                || state.eligibleCount !== metadata.eligibleCount) {
                await externalMonitor.resetUnfinishedInitialImport({ accountId, sourceId: bound.sourceId, generation: bound.generation,
                  expectedModeRevision: bound.modeRevision, expectedCheckpoint: state.cursor, sourceIdentityDigest: metadata.sourceIdentityDigest,
                  snapshotDigest: metadata.snapshotDigest, schemaVersion: metadata.schemaVersion, highWater: metadata.highWatermark,
                  eligibleCount: metadata.eligibleCount, signal: abort.signal });
                checkpoint = {};
                restartFromBeginning = true;
                state = await externalMonitor.getInitialImportState({ accountId, sourceId: bound.sourceId, generation: bound.generation, signal: abort.signal });
                if (state?.committedCount !== '0') throw new Error('The saved snapshot changed; its unfinished rows were cleared. Start again to import the new snapshot.');
              } else checkpoint = state.cursor;
              const fence = await externalMonitor.readBatchFence({ accountId, sourceId: bound.sourceId, generation: bound.generation, signal: abort.signal });
              checkpoint = fence.expectedCheckpoint;
              if (fence.expectedModeRevision !== bound.modeRevision) throw new Error('External import account authority changed.');
              if (!sameJsonValue(checkpoint, state.cursor)) throw new Error('External import checkpoint changed before reading.');
              startingCommittedCount = state.committedCount;
              readyCursor = restartFromBeginning ? null : importCursor(checkpoint ?? {});
              if (abort.signal.aborted) throw new Error('External import cancelled.');
              setProgress({ stage: 'importing_history', copiedBytes: externalImportProgress.get(accountId)?.copiedBytes ?? null,
                totalBytes: externalImportProgress.get(accountId)?.totalBytes ?? null, committedRows: state.committedCount,
                eligibleRows: state.eligibleCount, message: null });
              return readyCursor;
            },
            async onCatalogPage(page, callbackSignal) {
              progressLogReady = true;
              if (abort.signal.aborted || callbackSignal?.aborted) throw new Error('External import cancelled.');
              if (!bound || !state || !checkpoint || !activeSnapshotDigest || !Number.isSafeInteger(page.pageNumber) || page.pageNumber < 1 ||
                !/^[0-9a-f]{64}$/.test(page.batchDigest) || page.rows.length > 1000 || (page.rows.length === 0 && page.hasMore)) {
                throw new Error('External import catalog page is malformed or arrived before source verification.');
              }
              const fence = await externalMonitor.readBatchFence({ accountId, sourceId: bound.sourceId,
                generation: bound.generation, signal: callbackSignal ?? abort.signal });
              if (!sameJsonValue(fence.expectedCheckpoint, checkpoint)) throw new Error('External import checkpoint changed during catalog commit.');
              if (fence.expectedModeRevision !== bound.modeRevision || state.sourceIdentityDigest !== activeSourceIdentityDigest ||
                state.snapshotDigest !== activeSnapshotDigest) {
                throw new Error('External import account authority changed.');
              }
              await externalMonitor.storeNativeCatalogPage({ accountId, sourceId: bound.sourceId, generation: bound.generation,
                expectedModeRevision: bound.modeRevision, expectedCheckpoint: checkpoint ?? {}, snapshotDigest: activeSnapshotDigest,
                batchId: `catalog:${page.requestId}:${page.pageNumber}:${page.batchDigest}`, records: page.rows,
                signal: callbackSignal ?? abort.signal });
            },
            async onDirectoryPage(page, callbackSignal) {
              progressLogReady = true;
              if (abort.signal.aborted || callbackSignal?.aborted) throw new Error('External import cancelled.');
              if (!bound || !state || !activeSnapshotDigest) throw new Error('External import directory page arrived before source verification.');
              const fence = await externalMonitor.readBatchFence({ accountId, sourceId: bound.sourceId,
                generation: bound.generation, signal: callbackSignal ?? abort.signal });
              if (fence.expectedModeRevision !== bound.modeRevision || state.sourceIdentityDigest !== activeSourceIdentityDigest) {
                throw new Error('External import account authority changed.');
              }
              await externalMonitor.storeNativeDirectoryPage({ accountId, sourceId: bound.sourceId, generation: bound.generation,
                expectedModeRevision: bound.modeRevision, rows: page.rows, signal: callbackSignal ?? abort.signal });
            },
            async onPage(page) {
              progressLogReady = true;
              if (abort.signal.aborted) throw new Error('External import cancelled.');
              if (!bound || !state || !checkpoint) throw new Error('External import page arrived before source verification.');
              if (page.rows.length > 2000 || (page.rows.length > 0 && page.lastCursor === null) || (page.rows.length === 0 && page.hasMore)) {
                throw new Error('External import page is malformed.');
              }
              if (page.rows.length === 0 && page.lastCursor === null && !page.hasMore) {
                // The native reader emits this terminal page when the durable
                // resume cursor already reaches the snapshot high water mark.
                // It carries no new checkpoint; keep the committed cursor and
                // count intact (which is `{}` only for a genuinely empty import).
                return;
              }
              const fence = await externalMonitor.readBatchFence({ accountId, sourceId: bound.sourceId, generation: bound.generation, signal: abort.signal });
              if (!sameJsonValue(fence.expectedCheckpoint, checkpoint)) throw new Error('External import checkpoint changed during page commit.');
              if (abort.signal.aborted) throw new Error('External import cancelled.');
              const observations = page.rows.map(toExternalObservation);
              await externalMonitor.stageAndProjectBatch({ accountId, sourceId: bound.sourceId, generation: bound.generation,
                expectedModeRevision: bound.modeRevision, expectedCheckpoint: checkpoint, batchId: `initial-${page.pageNumber}-${page.batchDigest}`,
                cursor: page.lastCursor ?? {}, initialImport: true, signal: abort.signal, observations });
              if (abort.signal.aborted) throw new Error('External import cancelled.');
              checkpoint = page.lastCursor ?? {};
              state = await externalMonitor.getInitialImportState({ accountId, sourceId: bound.sourceId, generation: bound.generation, signal: abort.signal });
              if (!state) throw new Error('External import checkpoint disappeared after commit.');
              latestCompletedPage = page.pageNumber;
              setProgress({ stage: 'importing_history', copiedBytes: externalImportProgress.get(accountId)?.copiedBytes ?? null,
                totalBytes: externalImportProgress.get(accountId)?.totalBytes ?? null, committedRows: state.committedCount,
                eligibleRows: state.eligibleCount, message: null });
            },
          });
          if (abort.signal.aborted) throw new Error('External import cancelled.');
          const suffixCountIsValid = Number.isSafeInteger(completion.rowCount) && completion.rowCount >= 0;
          const durableTotal = suffixCountIsValid
            ? (BigInt(startingCommittedCount) + BigInt(completion.rowCount)).toString() : null;
          if (!bound || !state || completion.sourceIdentityDigest !== state.sourceIdentityDigest
            || completion.snapshotDigest !== state.snapshotDigest || durableTotal !== state.committedCount
            || (state.eligibleCount !== null && state.committedCount !== state.eligibleCount)) {
            throw new Error('External import completion did not match its verified source and row count.');
          }
          const completedBinding = bound as { sourceId: string; generation: number; modeRevision: number };
          const finalCursor = completion.highWatermark ?? {};
          const fence = await externalMonitor.readBatchFence({ accountId, sourceId: completedBinding.sourceId, generation: completedBinding.generation, signal: abort.signal });
          if (!sameJsonValue(fence.expectedCheckpoint, finalCursor)) throw new Error('External import did not reach the verified high water mark.');
          if (abort.signal.aborted) throw new Error('External import cancelled.');
          await externalMonitor.completeInitialImport({ accountId, sourceId: completedBinding.sourceId, generation: completedBinding.generation,
            expectedModeRevision: completedBinding.modeRevision, expectedCheckpoint: fence.expectedCheckpoint!, finalCursor,
            highWater: completion.highWatermark, signal: abort.signal });
          if (progressLog) {
            progressLog.record({ stage: 'complete', completedPage: latestCompletedPage,
              committedRows: state.committedCount, updatedAt: new Date().toISOString() });
            await progressLog.close({ remove: true });
          }
          await runDirectMonitor({ accountId, ownMid: account.ownMid!, sourceId: completedBinding.sourceId,
            generation: completedBinding.generation, modeRevision: completedBinding.modeRevision,
            sourceIdentityDigest: state.sourceIdentityDigest, checkpoint: finalCursor, signal: abort.signal, setProgress });
        } catch (error) {
          if (abort.signal.aborted) {
            setProgress({ stage: 'complete', copiedBytes: externalImportProgress.get(accountId)?.copiedBytes ?? null,
              totalBytes: externalImportProgress.get(accountId)?.totalBytes ?? null,
              committedRows: externalImportProgress.get(accountId)?.committedRows ?? previousState?.committedCount ?? '0',
              eligibleRows: externalImportProgress.get(accountId)?.eligibleRows ?? previousState?.eligibleCount ?? null,
              message: 'External monitoring paused.' });
          } else {
            const monitorFailure = error instanceof ExternalMonitorDiagnosticFailure ? error : null;
            const safeCode = monitorFailure?.code ?? null;
            if (monitorFailure) await recordExternalMonitorDiagnostic(monitorFailure.errorCode, options.externalMonitorDiagnosticPath, monitorFailure.stage, monitorFailure.code,
              monitorFailure.detail, monitorFailure.phase, 'manual_start');
            // Every ExternalMonitorDiagnosticFailure comes from the monitor phase or from a database call. Only transient codes retry.
            scheduleMonitorRetry(safeCode);
            setProgress({ stage: 'failed', copiedBytes: externalImportProgress.get(accountId)?.copiedBytes ?? null,
              totalBytes: externalImportProgress.get(accountId)?.totalBytes ?? null,
              committedRows: externalImportProgress.get(accountId)?.committedRows ?? previousState?.committedCount ?? '0',
              eligibleRows: externalImportProgress.get(accountId)?.eligibleRows ?? previousState?.eligibleCount ?? null,
              message: monitorFailure ? externalMonitorProgressMessage(monitorFailure.code, monitorFailure.detail)
                : externalMonitorFailureDetail(error) ?? 'LINE import failed.' });
          }
        } finally {
          if (progressLog) await progressLog.close({ remove: false });
          if (externalImportOwner?.abort === abort) externalImportOwner = null;
          await publishSnapshot().catch(() => undefined);
        }
      }, { operation: 'external_monitor', identity: { accountId, requestId } });
      externalImportOwner.task = task;
      void task.catch(() => undefined);
      return accepted(requestId);
    });
  }

  async function resumeExternalMonitorOnStartup(producer: ExternalMonitorDiagnosticProducer = 'startup_resume'): Promise<void> {
    if (!officialImporter?.readOfficialMonitor) return;
    await supervisor.runLifecycle(async () => {
    if (closing || externalImportOwner) return;
    const selected = await options.pool.query<{ account_id: string; source_id: string; generation: string;
      identity_digest: string; own_mid: string }>(`SELECT a.account_id,s.source_id,s.generation,s.identity_digest,a.own_mid
      FROM line_accounts a JOIN line_account_sources s ON s.account_id=a.account_id
        AND s.source_id=a.selected_source_id AND s.generation=a.selected_source_generation
      JOIN external_source_checkpoints c ON c.account_id=a.account_id AND c.source_id=s.source_id AND c.generation=s.generation
      WHERE a.product_role='PRIMARY_ADMIN' AND a.connection_mode='EXTERNAL_MONITOR' AND a.source_transition_state='STABLE'
        AND a.mode<>'ACTIVE_CONTROL' AND a.status='disconnected' AND s.source_type='EXTERNAL_MONITOR' AND s.state='ACTIVE'
        AND c.initial_import_complete=true ORDER BY a.account_id LIMIT 2`);
    if (selected.rowCount !== 1) return;
    const candidate = selected.rows[0]!;
    const generation = Number(candidate.generation);
    if (!Number.isSafeInteger(generation) || generation < 1) return;
    const account = await accounts.getAccount(candidate.account_id);
    if (!account?.ownMid || account.ownMid !== candidate.own_mid || loginAttempts.has(candidate.account_id)
      || await options.workers.binding(candidate.account_id)) return;
    const authenticated = await accounts.listAuthenticatedAccounts();
    const agent = authenticated.find((item) => item.productRole === 'AGENT');
    const control = await accounts.getControlState();
    if (control.activeAccountId === candidate.account_id || !await externalAdminAuthorized(agent, candidate.own_mid)) return;
    let state: Awaited<ReturnType<ExternalMonitorRepository['getInitialImportState']>>;
    try {
      state = await externalMonitor.getInitialImportState({ accountId: candidate.account_id,
        sourceId: candidate.source_id, generation });
    } catch (error) {
      const diagnostic = externalMonitorDatabaseFailure(error, 'startup');
      await recordExternalMonitorDiagnostic(diagnostic.errorCode, options.externalMonitorDiagnosticPath, diagnostic.stage, diagnostic.code,
        undefined, 'facade_checkpoint_fence', producer);
      externalImportProgress.set(candidate.account_id, { stage: 'failed', copiedBytes: null, totalBytes: null,
        committedRows: '0', eligibleRows: null, message: diagnostic.code });
      await publishSnapshot().catch(() => undefined);
      scheduleMonitorRetry(diagnostic.code);
      return;
    }
    if (closing || externalImportOwner || !state?.initialImportComplete || state.sourceIdentityDigest !== candidate.identity_digest) return;
    const abort = new AbortController();
    externalImportOwner = { accountId: candidate.account_id, abort };
    const setProgress = (progress: ExternalImportProgress) => {
      externalImportProgress.set(candidate.account_id, progress);
      void publishSnapshot().catch(() => undefined);
    };
    setProgress({ stage: 'monitoring', copiedBytes: null, totalBytes: null,
      committedRows: state.committedCount, eligibleRows: state.eligibleCount, message: null });
    const task = track(async () => {
      try {
        let fence: Awaited<ReturnType<ExternalMonitorRepository['readBatchFence']>>;
        try {
          fence = await externalMonitor.readBatchFence({ accountId: candidate.account_id, sourceId: candidate.source_id,
            generation, signal: abort.signal });
        } catch (error) {
          const failure = externalMonitorDatabaseFailure(error, 'startup');
          throw new ExternalMonitorDiagnosticFailure(failure.code, failure.stage, failure.detail, 'facade_checkpoint_fence', failure.errorCode);
        }
        await runDirectMonitor({ accountId: candidate.account_id, ownMid: candidate.own_mid, sourceId: candidate.source_id,
          generation, modeRevision: fence.expectedModeRevision,
          sourceIdentityDigest: candidate.identity_digest, checkpoint: fence.expectedCheckpoint ?? {}, signal: abort.signal, setProgress });
      } catch (error) {
        const failureStage = error instanceof ExternalMonitorDiagnosticFailure ? error.stage : 'startup';
        const failureCode = abort.signal.aborted ? null : classifyExternalMonitorFailure(error, failureStage);
        if (failureCode) await recordExternalMonitorDiagnostic(error instanceof ExternalMonitorDiagnosticFailure ? error.errorCode : safeErrorCode(error),
          options.externalMonitorDiagnosticPath, failureStage, failureCode,
          externalMonitorFailureDetail(error), error instanceof ExternalMonitorDiagnosticFailure ? error.phase : undefined, producer);
        scheduleMonitorRetry(failureCode);
        setProgress({ stage: abort.signal.aborted ? 'complete' : 'failed', copiedBytes: null, totalBytes: null,
          committedRows: state.committedCount, eligibleRows: state.eligibleCount,
          message: abort.signal.aborted || !failureCode ? 'External monitoring paused.'
            : externalMonitorProgressMessage(failureCode, externalMonitorFailureDetail(error)) });
      } finally {
        if (externalImportOwner?.abort === abort) externalImportOwner = null;
        await publishSnapshot().catch(() => undefined);
      }
    }, { operation: 'external_monitor', identity: { accountId: candidate.account_id, background: true } });
    externalImportOwner.task = task;
    void task.catch(() => undefined);
    });
  }

  /**
   * Expected admin for external monitoring: the Agent's binding when an Agent account is logged in; with no Agent account
   * the Primary Admin slot's verified official identity is the authority (the `_profile._mid` re-check stays mandatory).
   */
  async function externalAdminAuthorized(agent: { accountId: string } | undefined, ownMid: string): Promise<boolean> {
    return agent ? admins.isPrimaryUser(agent.accountId, ownMid) : true;
  }

  const maskMid = (mid: string) => `${mid.slice(0, 5)}…${mid.slice(-4)}`;

  /**
   * Shared by the admin-binding preview and confirm: checks the preconditions and takes a fresh, read-only
   * identity reading of the account the official LINE is currently logged in to (active database only).
   */
  async function readBindableOfficialIdentity(requestId: string): Promise<
    { identity: { mid: string; displayName: string | null; picturePath?: string | null }; candidateCount: number } | IpcResult> {
    if (closing) return failure(requestId, 'SERVICE_CLOSING', 'Service is closing.');
    // The admin is unset when no Agent binding and no Primary Admin slot identity exist; an Agent account is optional.
    const authenticated = await accounts.listAuthenticatedAccounts();
    const agent = authenticated.find((item) => item.productRole === 'AGENT');
    const adminRow = authenticated.find((item) => item.productRole === 'PRIMARY_ADMIN');
    // An administrator made by pairing may start monitoring on its own row, when that row is not monitoring and the
    // official LINE account is the same person. Every other existing administrator state stays "already bound".
    let expectedAdminMid: string | null = null;
    if ((agent && await admins.hasPrimary(agent.accountId)) || adminRow) {
      const capability = adminRow ? await accounts.resolveCapabilities(adminRow.accountId) : null;
      if (!agent || !await admins.hasPrimary(agent.accountId) || !adminRow?.ownMid || !capability
        || capability.connectionMode !== 'OFFLINE' || capability.selectedSourceId !== null) {
        return failure(requestId, 'PRIMARY_ADMIN_ALREADY_BOUND', '已經設定主要管理者。');
      }
      expectedAdminMid = adminRow.ownMid;
    }
    if (externalImportOwner || identityReadAbort) return failure(requestId, 'EXTERNAL_IMPORT_BUSY', 'LINE 讀取正在進行中，請稍後再試。', true);
    const readerImporter = await ensureOfficialSnapshotImporter();
    const readIdentity = readerImporter?.readOfficialIdentity?.bind(readerImporter);
    if (!readIdentity) return failure(requestId, 'OFFICIAL_IDENTITY_UNAVAILABLE', officialImporterFailure ?? 'reader_missing');
    const abort = new AbortController();
    identityReadAbort = abort;
    try {
      const read = await track(() => readIdentity({ signal: abort.signal,
        onPhase: (phase) => { options.publish?.({ type: 'externalAdminBindingProgress', phase }); } }),
      { operation: 'native_reader', identity: { requestId }, reportFailure: false });
      if (read.status !== 'supported') {
        const code = typeof read.errorCode === 'string' && read.errorCode.length <= 120 && MACHINE_CODE_PATTERN.test(read.errorCode) ? read.errorCode : 'reader_unsupported';
        console.warn('[external-admin-binding] official identity read unsupported:', code);
        return failure(requestId, 'OFFICIAL_IDENTITY_UNAVAILABLE', code, true);
      }
      if (!/^u[0-9a-f]{32}$/.test(read.mid)) return failure(requestId, 'OFFICIAL_IDENTITY_UNAVAILABLE', 'identity_invalid');
      if (expectedAdminMid !== null && read.mid !== expectedAdminMid) {
        return failure(requestId, 'ADMIN_IDENTITY_MISMATCH', '目前登入的 LINE 帳號與主要管理者不是同一人。');
      }
      return { identity: { mid: read.mid, displayName: read.displayName, ...(read.picturePath === undefined ? {} : { picturePath: read.picturePath }) }, candidateCount: read.candidateCount };
    } catch (error) {
      // Never log the MID; the reader error is a finite code.
      options.audit?.failure(diagnosticFailure('native_reader', 'read', error), { requestId });
      // Only a finite machine code (bare, or `prefix:<code>`) reaches the renderer; any other text becomes `reader_failed`.
      const raw = error instanceof Error ? error.message : '';
      const last = raw.slice(raw.lastIndexOf(':') + 1);
      const code = raw.length <= 120 && MACHINE_CODE_PATTERN.test(raw) && last.length > 0 ? last : 'reader_failed';
      return failure(requestId, 'OFFICIAL_IDENTITY_UNAVAILABLE', code, true);
    } finally {
      if (identityReadAbort === abort) identityReadAbort = null;
    }
  }

  async function previewExternalAdminBinding(requestId: string): Promise<IpcResult> {
    const read = await readBindableOfficialIdentity(requestId);
    if ('type' in read) return read;
    return { type: 'previewExternalAdminBinding', requestId, ok: true, identity: read.identity,
      otherCandidates: Math.max(0, read.candidateCount - 1) };
  }

  async function startExternalMonitorAsAdmin(requestId: string, mid: string): Promise<IpcResult> {
    // The renderer's MID is only a confirmation token: the authority is the fresh native read.
    const read = await readBindableOfficialIdentity(requestId);
    if ('type' in read) return read;
    if (read.identity.mid !== mid) return failure(requestId, 'OFFICIAL_IDENTITY_CHANGED', 'LINE 目前登入的帳號已變更，請重新操作。');
    if (closing) return failure(requestId, 'SERVICE_CLOSING', 'Service is closing.');
    const bound = await supervisor.runLifecycle(() => accounts.bindPrimaryAdminFromExternalMonitor({
      mid, displayName: read.identity.displayName, ...(read.identity.picturePath === undefined ? {} : { picturePath: read.identity.picturePath }), correlationId: requestId,
    }));
    if (!bound.ok) {
      const message = bound.code === 'AGENT_ACCOUNT_REQUIRED' ? '請先登入 Agent 帳號。'
        : bound.code === 'PRIMARY_ADMIN_ALREADY_BOUND' ? '已經設定主要管理者。'
          : bound.code === 'ADMIN_IDENTITY_MISMATCH' ? '目前登入的 LINE 帳號與主要管理者不是同一人。'
          : 'LINE 目前的帳號無法成為主要管理者（與 Agent 帳號相同，或管理者帳號位已被其他帳號佔用）。';
      return failure(requestId, bound.code, message);
    }
    console.info(`[external-admin-binding] primary admin bound from official LINE ${maskMid(mid)}`);
    await publishSnapshot().catch(() => undefined);
    // The admin is confirmed by the user and now bound; a failed start leaves the card to retry.
    const started = await beginExternalImport(requestId, bound.accountId);
    return { type: 'startExternalMonitorAsAdmin', requestId, ok: true, bound: true, started: started.ok,
      message: started.ok ? null : started.message };
  }

  async function refreshOwnAvatar(accountId: string, requestId: string): Promise<IpcResult> {
    const currentFlight = avatarRefreshFlights.get(accountId);
    if (currentFlight) {
      const result = await currentFlight;
      return { ...result, requestId } as IpcResult;
    }
    const flight = (async (): Promise<IpcResult> => {
      if (closing) return failure(requestId, 'SERVICE_CLOSING', 'Service is closing.');
      const account = await accounts.getAccount(accountId);
      const capability = await accounts.resolveCapabilities(accountId);
      const binding = await options.workers.binding(accountId);
      if (!account?.ownMid || !account.productRole || !['AGENT', 'PRIMARY_ADMIN'].includes(account.productRole)
        || account.mode === 'PAUSED' || !binding
        || capability?.connectionMode !== 'SYSTEM_LOGIN' || capability.selectedSourceType === 'EXTERNAL_MONITOR'
        || capability.sourceState === 'FENCED' || capability.sourceState === 'RETIRED'
        || binding.mode === 'PAUSED' || !options.workers.refreshOwnProfile
        || !await accounts.canRefreshWorkerAvatar(binding, account.ownMid)) {
        return failure(requestId, 'LINE_PROFILE_REFRESH_UNAVAILABLE', 'A connected signed-in LINE account is required.', true);
      }
      const capturedBinding = { ...binding };
      try {
        const profile = await options.workers.refreshOwnProfile({ ...pickWorkerBinding(capturedBinding), type: 'refreshOwnProfile', requestId, timeoutMs: 15_000 });
        if (!profile.ok || profile.ownMid !== account.ownMid) return failure(requestId,
          'LINE_PROFILE_REFRESH_FAILED', profile.error === 'PROFILE_MISMATCH' ? 'The LINE account identity changed. Refresh was discarded.' : 'LINE profile could not be refreshed.', true,
          isLineServerErrorCode(profile.error) ? profile.error : undefined);
        const [current, currentCapabilities, currentBinding] = await Promise.all([
          accounts.getAccount(accountId), accounts.resolveCapabilities(accountId), options.workers.binding(accountId),
        ]);
        if (!current?.ownMid || current.ownMid !== account.ownMid || current.productRole !== account.productRole || current.mode === 'PAUSED'
          || currentBinding?.workerInstanceId !== capturedBinding.workerInstanceId
          || currentBinding.controlEpoch !== capturedBinding.controlEpoch || currentCapabilities?.connectionMode !== 'SYSTEM_LOGIN'
          || currentCapabilities.selectedSourceType === 'EXTERNAL_MONITOR'
          || currentCapabilities.sourceState !== capability.sourceState
          || currentCapabilities.selectedSourceId !== capability.selectedSourceId
          || currentCapabilities.selectedSourceGeneration !== capability.selectedSourceGeneration
          || !await accounts.canRefreshWorkerAvatar(capturedBinding, current.ownMid)) {
          return failure(requestId, 'LINE_PROFILE_REFRESH_STALE', 'The account connection changed during refresh. Try again.', true);
        }
        if (typeof profile.picturePath === 'string' && profile.picturePath.length > 0) await lineMedia.invalidateAvatar(profile.picturePath);
        if (!await accounts.refreshWorkerAvatar(capturedBinding, profile.ownMid, profile.displayName, profile.picturePath)) {
          return failure(requestId, 'LINE_PROFILE_REFRESH_STALE', 'The account connection changed during refresh. Try again.', true);
        }
        await publishSnapshot();
        options.publish?.({ type: 'lineAvatarRefreshed', accountId, ownMid: profile.ownMid });
        return { type: 'accepted', requestId, ok: true, ownMid: profile.ownMid };
      } catch (error) {
        options.audit?.failure(diagnosticFailure('refreshOwnProfile', 'execute', error),
          { accountId, requestId, initiator: 'user' }, 'PROFILE_REFRESH_FAILED');
        return failure(requestId, 'LINE_PROFILE_REFRESH_FAILED', 'LINE profile could not be refreshed.', true);
      }
    })();
    const tracked = flight.finally(() => { if (avatarRefreshFlights.get(accountId) === tracked) avatarRefreshFlights.delete(accountId); });
    avatarRefreshFlights.set(accountId, tracked);
    return tracked;
  }

  async function noteOwnAvatarAccountConnected(accountId: string): Promise<void> {
    const account = await accounts.getAccount(accountId);
    ownAvatarRefreshScheduler?.noteConnected(accountId, account?.productRole ?? null);
  }

  async function runPeriodicOwnAvatarRefreshes(accountsToRefresh: readonly { accountId: string; productRole: string }[]): Promise<void> {
    await runOwnAvatarRefreshes(accountsToRefresh,
      (accountId) => refreshOwnAvatar(accountId, `periodic-avatar-${randomUUID()}`), () => !closing);
  }

  async function dispatch(request: IpcRequest, signal?: AbortSignal): Promise<IpcResult> {
    const requestId = request.requestId;
    try {
      if (request.type === 'reportRendererFailure') {
        options.audit?.failure({ operation: 'renderer', stage: 'execute', category: 'unknown', recovery: 'reopen_app' }, { requestId });
        return accepted(requestId);
      }
      if (request.type === 'getSnapshot') return { type: request.type, requestId: request.requestId, ok: true, snapshot: await publishSnapshot.read() };
      if (request.type === 'getConversationSettings') {
        if (conversationSettingsError) return failure(requestId, 'SETTINGS_LOAD_FAILED', conversationSettingsError, true);
        return { type: request.type, requestId, ok: true, settings: await settings.getConversationSettings() };
      }
      if (request.type === 'getManualUnsendWindow') {
        const saved = await settings.getAppSetting('manual_unsend_window');
        return { type: request.type, requestId, ok: true, window: saved === '7d' ? '7d' : '1h' };
      }
      if (request.type === 'setManualUnsendWindow') {
        await settings.setAppSetting('manual_unsend_window', request.window);
        return { type: request.type, requestId, ok: true, window: request.window };
      }
      if (request.type === 'getLineLegyEncrypted') {
        return { type: request.type, requestId, ok: true, enabled: await settings.getLineLegyEncrypted().catch(() => false) };
      }
      if (request.type === 'setLineLegyEncrypted') {
        await settings.setLineLegyEncrypted(request.enabled);
        return { type: request.type, requestId, ok: true, enabled: request.enabled };
      }
      if (request.type === 'getLineSquareReceive') {
        return { type: request.type, requestId, ok: true, enabled: await settings.getLineSquareReceive().catch(() => false) };
      }
      if (request.type === 'setLineSquareReceive') {
        await settings.setLineSquareReceive(request.enabled);
        return { type: request.type, requestId, ok: true, enabled: request.enabled };
      }
      if (request.type === 'getAgentResidentLimits') {
        return { type: request.type, requestId, ok: true, limits: agentResidentLimits };
      }
      if (request.type === 'setAgentResidentLimits') {
        await settings.setAgentResidentLimits(request.limits);
        agentResidentLimits = request.limits;
        options.agent.setResidentLimits?.({ maxResidents: request.limits.maxResidents, idleMs: request.limits.idleMinutes * 60_000 });
        return { type: request.type, requestId, ok: true, limits: request.limits };
      }
      if (request.type === 'getJevSettings' || request.type === 'setJevApiKey' || request.type === 'disableJev' || request.type === 'setJevDailyLimit') {
        if (!jevSettings) return failure(requestId, 'JEV_SETTINGS_UNAVAILABLE', 'The secret store is not available.');
        const status = request.type === 'getJevSettings' ? await jevSettings.status()
          : request.type === 'setJevApiKey' ? await jevSettings.setApiKey(request.apiKey)
            : request.type === 'setJevDailyLimit' ? await jevSettings.setDailyLimit(request.dailyLimit) : await jevSettings.disable();
        return { type: request.type, requestId, ok: true, enabled: status.enabled, hasKey: status.hasKey, dailyLimit: status.dailyLimit, usage: status.usage };
      }
      if (request.type === 'getAgentPersona') return { type: request.type, requestId, ok: true, persona: await readGlobalPersona(settings) };
      if (request.type === 'setAgentPersona') {
        const description = request.persona.description.trim();
        await settings.setAppSetting(PERSONA_DESCRIPTION_SETTING, description);
        await settings.setAppSetting(PERSONA_LIVELINESS_SETTING, request.persona.liveliness);
        return { type: request.type, requestId, ok: true, persona: { description, liveliness: request.persona.liveliness } };
      }
      if (request.type === 'setConversationSettings') {
        let resolve!: (value: IpcResult) => void;
        const result = new Promise<IpcResult>((done) => { resolve = done; });
        settingsTail = settingsTail.then(async () => {
          await settings.setConversationSettings(request.settings);
          conversationSettings = request.settings;
          conversationSettingsError = null;
          attachmentService.setAutomaticAttemptLimit(request.settings.attachmentAutoAttemptLimit);
          agentService.setStatusRotationIntervalSeconds(request.settings.agentStatusRotationIntervalSeconds);
          resolve({ type: request.type, requestId, ok: true, settings: request.settings });
        }).catch((error: unknown) => {
          options.audit?.failure(diagnosticFailure('database', 'persist', error), { requestId });
          resolve(failure(requestId, 'SETTINGS_SAVE_FAILED', 'Unable to save settings', true));
        });
        return await result;
      }
      if (request.type === 'lineStart') {
        return await supervisor.runLifecycle(async () => {
          const account = await accounts.getAccount(request.accountId);
          if (!account) { await stopExternalImportForAccount(request.accountId); return failure(request.requestId, 'ACCOUNT_NOT_FOUND', 'LINE account not found.'); }
          if (!PRIMARY_ADMIN_LINE_LOGIN_ENABLED && account.productRole === 'PRIMARY_ADMIN') return failure(request.requestId, ADMIN_MONITOR_ONLY, 'The administrator account uses external monitoring only.');
          await stopExternalImportForAccount(request.accountId);
          if (!account.productRole) return failure(request.requestId, 'ACCOUNT_ROLE_UNCLASSIFIED', 'This account has no assigned role slot.');
          const ltsmBlock = await chromeLtsmBlock(await transportOf(account.accountId));
          if (ltsmBlock) return chromeLtsmUnavailable(request.requestId, ltsmBlock);
          await startStoredAccount(account);
          return accepted(request.requestId);
        });
      }
      if (request.type === 'refreshLineAvatar') {
        return refreshOwnAvatar(request.accountId, request.requestId);
      }
      if (request.type === 'refreshLineCatalog') {
        // Friends tab opened by the user: one catalog read for the account, at most one in 60 seconds. No timer sends this request.
        const account = await accounts.getAccount(request.accountId);
        const binding = account?.ownMid ? await options.workers.binding(request.accountId) : null;
        if (!binding || binding.mode === 'PAUSED') return accepted(requestId);
        const now = Date.now();
        const last = catalogRefreshAt.get(request.accountId);
        if (last !== undefined && now - last < CATALOG_REFRESH_MIN_GAP_MS) return accepted(requestId);
        catalogRefreshAt.set(request.accountId, now);
        try { await options.workers.send({ ...pickWorkerBinding(binding), type: 'refreshCatalog' }); }
        catch (error) {
          options.audit?.failure({ ...diagnosticFailure('catalog_refresh', 'execute', error), ipcAction: request.type }, { accountId: request.accountId, requestId, initiator: 'user' });
        }
        return accepted(requestId);
      }
      if (request.type === 'externalImportStop') {
        return await supervisor.runLifecycle(async () => {
          const account = await accounts.getAccount(request.accountId);
          const capability = account?.productRole === 'PRIMARY_ADMIN'
            ? await accounts.resolveCapabilities(request.accountId) : null;
          if (!account?.ownMid || account.productRole !== 'PRIMARY_ADMIN'
            || capability?.selectedSourceType !== 'EXTERNAL_MONITOR' || !capability.selectedSourceId
            || capability.selectedSourceGeneration === null) {
            return failure(request.requestId, 'EXTERNAL_MONITOR_NOT_ACTIVE', '此帳號沒有有效的外部監控檢查點。');
          }
          const state = await externalMonitor.getInitialImportState({ accountId: request.accountId,
            sourceId: capability.selectedSourceId, generation: capability.selectedSourceGeneration });
          if (!state?.initialImportComplete) {
            return failure(request.requestId, 'EXTERNAL_IMPORT_INCOMPLETE', '首次歷史匯入完成前無法關閉外部監控。');
          }
          const owner = externalImportOwner;
          if (owner && owner.accountId !== request.accountId) {
            return failure(request.requestId, 'EXTERNAL_MONITOR_BUSY', '目前由另一個帳號執行外部監控。');
          }
          if (!owner) return accepted(request.requestId);
          const stage = externalImportProgress.get(request.accountId)?.stage;
          if (stage !== 'monitoring' && stage !== 'syncing') {
            return failure(request.requestId, 'EXTERNAL_MONITOR_NOT_ACTIVE', '此帳號目前不在外部監控階段。');
          }
          await stopExternalImportForAccount(request.accountId);
          return accepted(request.requestId);
        });
      }
      if (request.type === 'externalImportStart') return await beginExternalImport(request.requestId, request.accountId);
      if (request.type === 'previewExternalAdminBinding') return await previewExternalAdminBinding(request.requestId);
      if (request.type === 'startExternalMonitorAsAdmin') return await startExternalMonitorAsAdmin(request.requestId, request.mid);
      if (request.type === 'officialLineApproveSigner') {
        // Explicit user approval only: pins the signer recorded by the last rotation observation.
        if (!options.officialBuildTrust) return failure(requestId, 'OFFICIAL_SIGNER_UNAVAILABLE', '目前無法確認 LINE 簽署憑證。');
        try { await options.officialBuildTrust.approveRotation(); }
        catch (error) {
          const code = error instanceof Error ? error.message : '';
          if (code === 'official_signer_not_pending') return failure(requestId, 'OFFICIAL_SIGNER_NOT_PENDING', '目前沒有待確認的 LINE 簽署憑證。');
          if (code === 'official_signer_limit') return failure(requestId, 'OFFICIAL_SIGNER_LIMIT', '已信任的 LINE 簽署憑證數量已達上限。');
          throw error;
        }
        await publishSnapshot().catch(() => undefined);
        return accepted(requestId);
      }
      if (request.type === 'lineLogout') {
        return await supervisor.runLifecycle(async () => {
        const account = await accounts.getAccount(request.accountId);
        if (!account) return failure(request.requestId, 'ACCOUNT_NOT_FOUND', '找不到這個 LINE 帳號。');
        if (!PRIMARY_ADMIN_LINE_LOGIN_ENABLED && account.productRole === 'PRIMARY_ADMIN') return failure(request.requestId, ADMIN_MONITOR_ONLY, 'The administrator account uses external monitoring only.');
        const loginAttemptId = loginAttempts.get(request.accountId);
        if (!account.ownMid && !loginAttemptId) return failure(request.requestId, 'ACCOUNT_NOT_AUTHENTICATED', '這不是已完成登入的 LINE 帳號。');
        const binding = await options.workers.binding(request.accountId) ?? supervisor.binding(request.accountId);
        // A pending login has no server session in the worker, so the worker cannot log out. Cancel it locally.
        const loginPending = !!loginAttemptId && completedLoginAttempts.get(request.accountId) !== loginAttemptId;
        if (account.ownMid && !loginPending) {
          // The real code goes on `code`: the diagnostic reads only that field, never the message.
          if (!binding) throw Object.assign(new Error('LINE_LOGOUT_WORKER_UNAVAILABLE'), { code: 'LINE_LOGOUT_WORKER_UNAVAILABLE' });
          const logout = await lineService.requestLogout(request.accountId, binding.workerInstanceId);
          if (!logout.ok && logout.error !== 'LINE_AUTH_INVALIDATED') throw Object.assign(new Error('LINE_LOGOUT_FAILED'), { code: logout.error ?? 'LINE_LOGOUT_FAILED' });
        }
        await releaseAccountSession(request.accountId, binding, loginAttemptId, 'user');
        // A cancelled login saved no secret, and the old method keeps its own. A real logout removes only the secrets of the
        // method of the session that logged out: the worker's own method when it runs, else the stored marker.
        if (!loginPending) {
          await auditSecretClear(request.accountId, 'user', { requestId: request.requestId },
            binding ? resolveLineTransport(binding.lineTransport) : await transportOf(request.accountId));
        }
        await accounts.setConnectionStatus(request.accountId, 'disconnected');
        options.publish?.({ type: 'lineLoginState', accountId: request.accountId, loginAttemptId: null,
          state: 'disconnected', message: '已登出；聊天紀錄與附件索引均已保留。' });
        options.publish?.({ type: 'controlChanged', control: (await publishSnapshot.read()).control });
        await publishSnapshot();
        return accepted(request.requestId);
        }).catch((error: unknown) => {
          const realCode = safeErrorCode(error);
          options.audit?.failure({ ...diagnosticFailure('revokeControl', 'execute', error), ipcAction: request.type }, { accountId: request.accountId, requestId: request.requestId },
            realCode !== undefined && realCode !== 'UNKNOWN' && AUDIT_ERROR_CODES.includes(realCode as AuditErrorCode) ? realCode as AuditErrorCode : 'UNKNOWN');
          return failure(request.requestId, 'LINE_LOGOUT_FAILED', 'LINE 登出未能安全完成，請確認帳號狀態後再試。', true);
        });
      }
      if (request.type === 'lineSetAutoLogin') {
        const account = await accounts.getAccount(request.accountId);
        if (!account) return failure(request.requestId, 'ACCOUNT_NOT_FOUND', '找不到這個 LINE 帳號。');
        if (!PRIMARY_ADMIN_LINE_LOGIN_ENABLED && request.enabled && account.productRole === 'PRIMARY_ADMIN') return failure(request.requestId, ADMIN_MONITOR_ONLY, 'The administrator account uses external monitoring only.');
        await accounts.setAutoLoginOnStartup(request.accountId, request.enabled);
        await publishSnapshot();
        return accepted(request.requestId);
      }
      if (request.type === 'lineBeginAdminPairing') {
        const account = await accounts.getAccount(request.accountId);
        if (!account?.ownMid || account.mode !== 'ACTIVE_CONTROL') return failure(request.requestId, 'ACCOUNT_NOT_ACTIVE', '只有已登入的主操作帳號可以新增主要管理者。');
        try {
          const pairing = await adminPairings.begin(request.accountId);
          return { type: 'lineAdminPairing', requestId, ok: true, ...pairing };
        } catch (error) {
          options.audit?.failure(diagnosticFailure('ipc', 'execute', error), { requestId });
          return failure(request.requestId, 'ADMIN_ALREADY_EXISTS', '無法建立主要管理者驗證。');
        }
      }
      if (request.type === 'lineBeginAdminChange') {
        const account = await accounts.getAccount(request.accountId);
        if (account?.productRole !== 'AGENT' || !account.ownMid || account.mode !== 'ACTIVE_CONTROL') return failure(request.requestId, 'ACCOUNT_NOT_ACTIVE', '只有已登入的主操作帳號可以更換主要管理者。');
        try {
          const change = await adminPairings.beginChange(request.accountId);
          return { type: 'lineBeginAdminChange', requestId, ok: true, ...change };
        } catch (error) {
          if (error instanceof AdminChangeError) return failure(request.requestId, error.code, '尚未設定主要管理者，無法更換。');
          options.audit?.failure(diagnosticFailure('ipc', 'execute', error), { requestId });
          return failure(request.requestId, 'ADMIN_CHANGE_FAILED', '無法開始更換主要管理者。');
        }
      }
      if (request.type === 'lineCancelAdminChange') {
        adminPairings.cancelChange(request.accountId);
        return accepted(request.requestId);
      }
      if (request.type === 'adminDownloadBridgeSetAutoDownload') {
        const account = await accounts.getAccount(request.accountId);
        if (account?.productRole !== 'PRIMARY_ADMIN') return failure(request.requestId, 'ADMIN_NOT_SET', '尚未設定主要管理者。');
        await settings.setExternalBridgeAutoDownload(request.enabled);
        externalBridgeAutoDownload = request.enabled;
        await publishSnapshot().catch(() => undefined);
        return accepted(request.requestId);
      }
      if (request.type === 'adminDownloadBridgeSetIntervals') {
        const account = await accounts.getAccount(request.accountId);
        if (account?.productRole !== 'PRIMARY_ADMIN') return failure(request.requestId, 'ADMIN_NOT_SET', '尚未設定主要管理者。');
        await settings.setExternalBridgeDownloadIntervals(request.intervals);
        externalBridgeDownloadIntervals = request.intervals;
        await publishSnapshot().catch(() => undefined);
        return accepted(request.requestId);
      }
      if (request.type === 'adminDownloadBridgeSetDownloadEnabled') {
        const account = await accounts.getAccount(request.accountId);
        if (account?.productRole !== 'PRIMARY_ADMIN') return failure(request.requestId, 'ADMIN_NOT_SET', '尚未設定主要管理者。');
        await settings.setExternalBridgeDownloadEnabled(request.enabled);
        externalBridgeDownloadEnabled = request.enabled;
        await publishSnapshot().catch(() => undefined);
        return accepted(request.requestId);
      }
      if (request.type === 'adminDownloadBridgeStart' || request.type === 'adminDownloadBridgeRefreshQr' || request.type === 'adminDownloadBridgeClear') {
        const account = await accounts.getAccount(request.accountId);
        if (account?.productRole !== 'PRIMARY_ADMIN') return failure(request.requestId, 'ADMIN_NOT_SET', '尚未設定主要管理者。');
        if (!downloadBridge) return failure(request.requestId, 'DOWNLOAD_BRIDGE_UNAVAILABLE', '下載登入無法使用。');
        if (request.type === 'adminDownloadBridgeClear') {
          await downloadBridge.clear();
          return accepted(request.requestId);
        }
        if (!account.ownMid) return failure(request.requestId, 'ADMIN_NOT_SET', '尚未設定主要管理者。');
        if (request.type === 'adminDownloadBridgeStart') {
          if (request.installExtension === true) {
            if (!await downloadBridge.installExtensionFromStore({ accountId: account.accountId, adminMid: account.ownMid })) {
              return failure(request.requestId, 'DOWNLOAD_BRIDGE_BUSY', '下載用 Chrome 正在使用中，請先清除下載登入。');
            }
            return accepted(request.requestId);
          }
          await downloadBridge.start({ accountId: account.accountId, adminMid: account.ownMid });
          return accepted(request.requestId);
        }
        if (!await downloadBridge.refreshQr()) return failure(request.requestId, 'QR_REFRESH_UNAVAILABLE', '目前沒有可重新產生的 QR 碼。');
        return accepted(request.requestId);
      }
      if (request.type === 'switchControl') {
        return failure(request.requestId, 'CONTROL_SWITCH_DISABLED', 'Account control is assigned to the fixed Agent role.');
      }
      if (request.type === 'sendText' || request.type === 'replyText') {
        let sendResult: Promise<SendResult> | undefined;
        const admissionFailure = await supervisor.runLifecycle(async () => {
          if (!await canWriteLine(request.accountId)) return { code: 'EXTERNAL_MONITOR_READ_ONLY', message: 'External monitoring is read-only.' };
          if (isLocalAgentRoom(request)) return { code: 'LOCAL_ROUTE_DENIED', message: 'Agent 室是本機對話，不會傳送到 LINE。' };
          const account = await accounts.getAccount(request.accountId);
          if (!account?.ownMid || (account.productRole !== 'AGENT' && account.productRole !== 'PRIMARY_ADMIN') || account.mode === 'PAUSED') {
            return { code: 'ACCOUNT_NOT_READY', message: 'LINE account is not ready for manual sending.' };
          }
          const binding = await options.workers.binding(request.accountId);
          if (!binding || binding.mode === 'PAUSED' || !options.workers.isCurrentManualSendBinding(binding)) {
            return { code: 'ACCOUNT_NOT_ACTIVE', message: 'LINE worker is not ready for manual sending.' };
          }
          if (!lineService.isAuthenticatedReady(binding)) {
            return { code: 'ACCOUNT_NOT_READY', message: 'LINE account has not completed native login and connection readiness.' };
          }
          // Queue the send while lifecycle transitions are serialized, then
          // await its physical outcome after releasing the lifecycle lane.
          sendResult = options.workers.sendManual({ type: 'sendText', ...binding, accountId: request.accountId,
            chatType: request.chatType, chatId: request.chatId, requestId: request.requestId, text: request.text,
            replyToMessageId: request.type === 'replyText' ? request.replyToMessageId : null,
            ...(request.mentions?.length ? { mentions: request.mentions } : {}) });
          return null;
        });
        if (admissionFailure) return failure(request.requestId, 'LINE_SEND_NOT_STARTED', admissionFailure.message);
        if (!sendResult) return failure(request.requestId, 'LINE_SEND_NOT_STARTED', 'LINE account is not ready for manual sending.');
        const result = await sendResult;
        if (result.status === 'sent') return accepted(request.requestId);
        // A LINE server code is audited by recordKnownServerResult; every other worker code is audited here.
        if (!isLineServerErrorCode(result.error)) recordSendFault(options.audit, { accountId: request.accountId, requestId: request.requestId,
          operation: 'manualSendText' }, workerFault(result, result.status === 'failed' ? 'failed' : 'unknown'));
        return result.status === 'failed'
          ? failure(request.requestId, 'LINE_SEND_NOT_STARTED', lineResultErrorMessage(result.error, 'LINE message was not sent.'), false,
            isLineServerErrorCode(result.error) ? result.error : undefined)
          : failure(request.requestId, 'LINE_SEND_OUTCOME_UNKNOWN', 'LINE send outcome is unknown.');
      }
      if (request.type === 'reactMessage') {
        // A manual reaction has the same admission checks as a manual send, and the account must be in ACTIVE_CONTROL.
        const admissionFailure = await supervisor.runLifecycle(async () => {
          if (!await canWriteLine(request.accountId)) return { code: 'EXTERNAL_MONITOR_READ_ONLY', message: 'External monitoring is read-only.' };
          if (isLocalAgentRoom(request)) return { code: 'LOCAL_ROUTE_DENIED', message: 'Agent 室是本機對話，不會傳送到 LINE。' };
          const account = await accounts.getAccount(request.accountId);
          if (!account?.ownMid || (account.productRole !== 'AGENT' && account.productRole !== 'PRIMARY_ADMIN') || account.mode !== 'ACTIVE_CONTROL') {
            return { code: 'ACCOUNT_NOT_ACTIVE', message: 'LINE account is not ready for reactions.' };
          }
          const binding = await options.workers.binding(request.accountId);
          if (!binding || binding.mode !== 'ACTIVE_CONTROL' || !options.workers.isCurrentManualSendBinding(binding)) {
            return { code: 'ACCOUNT_NOT_ACTIVE', message: 'LINE worker is not ready for reactions.' };
          }
          if (!lineService.isAuthenticatedReady(binding)) return { code: 'ACCOUNT_NOT_READY', message: 'LINE account has not completed native login and connection readiness.' };
          await lineService.reactToMessage({ accountId: request.accountId, chatType: request.chatType, chatId: request.chatId }, request.messageId, request.reaction);
          return null;
        }).catch((error: unknown) => {
          options.audit?.failure({ ...diagnosticFailure('reactMessage', 'execute', error), ipcAction: request.type }, { accountId: request.accountId, requestId: request.requestId });
          return { code: 'LINE_REACTION_FAILED', message: 'The LINE reaction could not be sent.' };
        });
        if (admissionFailure) return failure(request.requestId, admissionFailure.code, admissionFailure.message);
        return accepted(request.requestId);
      }
      if (request.type === 'setLineAddFriendBasis') {
        await settings.setLineAddFriendBasis(request.enabled);
        addFriendBasisEnabled = request.enabled;
        await publishSnapshot().catch(() => undefined);
        return accepted(request.requestId);
      }
      if (request.type === 'addFriendFromChat') {
        // The audit row holds the status and the code only. A LINE server code is kept; a local code that the audit table does not list
        // is written as SIDE_EFFECT_DENIED and the real code stays in the diagnostic detail.
        const auditAttempt = (status: 'added' | 'failed' | 'unknown', error: string | null, stage: 'admission' | 'response') => {
          const errorCode: AuditErrorCode | undefined = error === null ? undefined
            : AUDIT_ERROR_CODES.includes(error as AuditErrorCode) && error !== 'UNKNOWN' ? error as AuditErrorCode
              : error === 'ADD_FRIEND_DISABLED' || error === 'BASIS_NOT_VERIFIED' ? 'SIDE_EFFECT_DENIED' : 'FRIEND_ADD_FAILED';
          try {
            options.audit?.observed('friend_add_attempt', { initiator: 'user', accountId: request.accountId, requestId: request.requestId,
              resultCode: status === 'added' ? 'add_added' : status === 'unknown' ? 'add_unknown' : 'add_failed',
              ...(errorCode ? { errorCode, diagnostic: { operation: 'ipc' as const, stage, ipcAction: request.type,
                category: status === 'unknown' ? 'outcome_unknown' as const : errorCode === 'SIDE_EFFECT_DENIED' ? 'denied' as const : 'unknown' as const,
                recovery: status === 'unknown' ? 'inspect_outcome' as const : 'none' as const,
                ...(/^[A-Za-z0-9_.:-]{1,160}$/.test(error ?? '') ? { detail: `code:${error}` } : {}) } } : {}) });
          } catch { /* The audit never changes the add-friend result. */ }
        };
        const deny = (code: string, message: string): IpcResult => {
          auditAttempt('failed', code, 'admission');
          return failure(request.requestId, code, message);
        };
        if (!await settings.getLineAddFriendBasis().catch(() => false)) return deny('ADD_FRIEND_DISABLED', '尚未開啟「由聊天室加好友」。');
        type AddFriendRun = { value: Extract<LineWorkerEvent, { type: 'addFriendResult' }> } | { error: unknown };
        let addRun: Promise<AddFriendRun> | undefined;
        let addBinding: Bound | undefined;
        const admissionFailure = await supervisor.runLifecycle(async () => {
          const account = await accounts.getAccount(request.accountId);
          // Only the Agent account adds friends. The Primary Admin is refused.
          if (account?.productRole !== 'AGENT') return { code: 'SIDE_EFFECT_DENIED', message: '只有 Agent 帳號可以加好友。' };
          if (!account.ownMid || account.mode !== 'ACTIVE_CONTROL') return { code: 'ACCOUNT_NOT_ACTIVE', message: 'LINE 帳號尚未啟用。' };
          if (!await canWriteLine(request.accountId)) return { code: 'EXTERNAL_MONITOR_READ_ONLY', message: 'External monitoring is read-only.' };
          const binding = await options.workers.binding(request.accountId);
          if (!binding || binding.mode !== 'ACTIVE_CONTROL' || !options.workers.isCurrentManualSendBinding(binding)) {
            return { code: 'ACCOUNT_NOT_ACTIVE', message: 'LINE worker 尚未就緒。' };
          }
          if (!lineService.isAuthenticatedReady(binding)) return { code: 'ACCOUNT_NOT_READY', message: 'LINE 帳號尚未完成登入與連線。' };
          // Main chooses the basis from the chat. The renderer sends neither a basis nor a ticket.
          const basis = request.chatType === 'group' || request.chatType === 'room' ? { kind: 'sharedChat' as const, chatMid: request.chatId }
            : request.chatType === 'direct' && request.targetMid === request.chatId ? { kind: 'reciprocal' as const } : null;
          if (!basis) return { code: 'SIDE_EFFECT_DENIED', message: '這個聊天室無法用來加好友。' };
          if (!options.workers.addFriendByBasis) return { code: 'LINE_ADD_FRIEND_UNAVAILABLE', message: '目前無法加好友。' };
          addBinding = binding;
          addRun = options.workers.addFriendByBasis({ type: 'addFriendByBasis', ...pickWorkerBinding(binding), requestId: randomUUID(),
            targetMid: request.targetMid, basis, enabled: true }).then((value): AddFriendRun => ({ value }), (error: unknown): AddFriendRun => ({ error }));
          return null;
        });
        if (admissionFailure) return deny(admissionFailure.code, admissionFailure.message);
        if (!addRun) return deny('LINE_ADD_FRIEND_UNAVAILABLE', '目前無法加好友。');
        const run = await addRun;
        if ('error' in run) {
          options.audit?.failure({ ...diagnosticFailure('addFriendByMid', 'execute', run.error), ipcAction: request.type },
            { accountId: request.accountId, requestId: request.requestId }, 'FRIEND_ADD_FAILED', 'friend_add_attempt');
          return failure(request.requestId, 'LINE_ADD_FRIEND_FAILED', '無法送出加好友請求。', true);
        }
        auditAttempt(run.value.status, run.value.error, 'response');
        // After an added result the relation is read again (APK `contact/c.java:1764`, `:1796`, `ni3/j0.java:91`) and stored.
        // A failure of this read never changes the added result.
        let relation: ContactRelation | undefined;
        if (run.value.status === 'added' && addBinding && options.workers.readContactRelation) {
          try {
            const read = await options.workers.readContactRelation({ type: 'readContactRelation', ...pickWorkerBinding(addBinding),
              requestId: randomUUID(), targetMid: request.targetMid });
            if (read.ok) {
              relation = read.relation;
              await storeContactRelation(request.accountId, request.targetMid, read.relation, request.type, request.requestId);
            }
          } catch { /* The read never changes the added result. */ }
        }
        return { type: 'addFriendFromChat', requestId: request.requestId, ok: true, status: run.value.status, error: run.value.error,
          ...(relation ? { relation } : {}) };
      }
      if (request.type === 'readChatMemberCard') {
        // The member card of a group or room chat. The local contact row is used when it gives a relation. The server is read only when
        // there is no local row or its native_status is NULL (APK `contact/c.java:3110-3139`). The checks are those of addFriendFromChat.
        if (!await settings.getLineAddFriendBasis().catch(() => false)) return failure(request.requestId, 'ADD_FRIEND_DISABLED', '尚未開啟「由聊天室加好友」。');
        type RelationRun = { value: Extract<LineWorkerEvent, { type: 'contactRelationResult' }> } | { error: unknown };
        let localRelation: ContactRelation | null = null;
        let readRun: Promise<RelationRun> | undefined;
        const admissionFailure = await supervisor.runLifecycle(async () => {
          const account = await accounts.getAccount(request.accountId);
          // Only the Agent account has the entry. The Primary Admin is refused.
          if (account?.productRole !== 'AGENT') return { code: 'SIDE_EFFECT_DENIED', message: '只有 Agent 帳號可以加好友。' };
          if (!account.ownMid || account.mode !== 'ACTIVE_CONTROL') return { code: 'ACCOUNT_NOT_ACTIVE', message: 'LINE 帳號尚未啟用。' };
          if (!await canWriteLine(request.accountId)) return { code: 'EXTERNAL_MONITOR_READ_ONLY', message: 'External monitoring is read-only.' };
          const binding = await options.workers.binding(request.accountId);
          if (!binding || binding.mode !== 'ACTIVE_CONTROL' || !options.workers.isCurrentManualSendBinding(binding)) {
            return { code: 'ACCOUNT_NOT_ACTIVE', message: 'LINE worker 尚未就緒。' };
          }
          if (!lineService.isAuthenticatedReady(binding)) return { code: 'ACCOUNT_NOT_READY', message: 'LINE 帳號尚未完成登入與連線。' };
          if (request.chatType !== 'group' && request.chatType !== 'room') return { code: 'SIDE_EFFECT_DENIED', message: '這個聊天室沒有成員名片。' };
          localRelation = await messages.getContactRelation(request.accountId, request.targetMid);
          if (localRelation) return null;
          if (!options.workers.readContactRelation) return { code: 'LINE_ADD_FRIEND_UNAVAILABLE', message: '目前無法讀取好友關係。' };
          readRun = options.workers.readContactRelation({ type: 'readContactRelation', ...pickWorkerBinding(binding), requestId: randomUUID(),
            targetMid: request.targetMid }).then((value): RelationRun => ({ value }), (error: unknown): RelationRun => ({ error }));
          return null;
        });
        if (admissionFailure) return failure(request.requestId, admissionFailure.code, admissionFailure.message);
        let relation: ContactRelation | null = localRelation;
        if (!relation) {
          const run = await readRun;
          if (!run) return failure(request.requestId, 'LINE_ADD_FRIEND_UNAVAILABLE', '目前無法讀取好友關係。');
          if ('error' in run) {
            options.audit?.failure({ ...diagnosticFailure('checkFriendRelation', 'execute', run.error), ipcAction: request.type },
              { accountId: request.accountId, requestId: request.requestId }, 'FRIEND_RELATION_CHECK_FAILED');
            return failure(request.requestId, 'LINE_CONTACT_RELATION_READ_FAILED', '無法讀取好友關係。', true);
          }
          if (!run.value.ok) {
            const code = run.value.error;
            options.audit?.failure({ ...diagnosticFailure('checkFriendRelation', 'response'), ipcAction: request.type,
              ...(/^[A-Za-z0-9_.:-]{1,160}$/.test(code) ? { detail: `code:${code}` } : {}) },
            { accountId: request.accountId, requestId: request.requestId }, 'FRIEND_RELATION_CHECK_FAILED');
            return failure(request.requestId, 'LINE_CONTACT_RELATION_READ_FAILED', lineResultErrorMessage(code, '無法讀取好友關係。'), true,
              isLineServerErrorCode(code) ? code : undefined);
          }
          relation = run.value.relation;
          await storeContactRelation(request.accountId, request.targetMid, relation, request.type, request.requestId);
        }
        // A room has no group flag. A group row without the flag has none either. The APK treats both as true.
        const canAddMemberAsFriend = request.chatType === 'group'
          ? await messages.getChatCanAddMemberAsFriend(request.accountId, request.chatType, request.chatId).catch(() => null) : null;
        return { type: 'readChatMemberCard', requestId: request.requestId, ok: true, relation, addable: memberCardAddable(relation, canAddMemberAsFriend) };
      }
      if (request.type === 'sendManualMedia') {
        type ManualMediaAdmissionResult = { failure: { code: string; message: string } }
          | { binding: Bound; chatType: 'direct' | 'group' };
        const admission: ManualMediaAdmissionResult = await supervisor.runLifecycle(async (): Promise<ManualMediaAdmissionResult> => {
          if (!await canWriteLine(request.accountId)) return { failure: { code: 'EXTERNAL_MONITOR_READ_ONLY', message: 'External monitoring is read-only.' } };
          if (isLocalAgentRoom(request) || (request.chatType !== 'direct' && request.chatType !== 'group')) {
            return { failure: { code: 'LINE_MEDIA_UNSUPPORTED_CHAT', message: 'Attachments can only be sent to direct and group chats.' } };
          }
          const account = await accounts.getAccount(request.accountId);
          if (!account?.ownMid || (account.productRole !== 'AGENT' && account.productRole !== 'PRIMARY_ADMIN') || account.mode === 'PAUSED') {
            return { failure: { code: 'ACCOUNT_NOT_READY', message: 'LINE account is not ready for manual sending.' } };
          }
          const current = await options.workers.binding(request.accountId);
          if (!current || current.mode === 'PAUSED' || !options.workers.isCurrentManualSendBinding(current)) {
            return { failure: { code: 'ACCOUNT_NOT_ACTIVE', message: 'LINE worker is not ready for manual sending.' } };
          }
          if (!lineService.isAuthenticatedReady(current)) return { failure: { code: 'ACCOUNT_NOT_READY', message: 'LINE account has not completed native login and connection readiness.' } };
          if (request.files.length > 0 && !options.workers.sendMedia) return { failure: { code: 'LINE_MEDIA_UNAVAILABLE', message: 'LINE media sending is unavailable.' } };
          return { binding: current, chatType: request.chatType as 'direct' | 'group' };
        });
        if ('failure' in admission) return failure(request.requestId, admission.failure.code, admission.failure.message);
        if (signal?.aborted) return failure(request.requestId, 'LINE_SEND_NOT_STARTED', 'LINE attachment send was cancelled before staging.');
        let staged: Awaited<ReturnType<typeof stageManualMedia>> | undefined;
        try {
          staged = await stageManualMedia(request.files, undefined, signal);
          if (signal?.aborted) return failure(request.requestId, 'LINE_SEND_NOT_STARTED', 'LINE attachment send was cancelled before worker admission.');
          for (const [itemIndex, item] of staged.items.entries()) {
            const result = await options.workers.sendMedia!({ accountId: request.accountId, workerInstanceId: admission.binding.workerInstanceId,
              controlEpoch: admission.binding.controlEpoch, chatType: admission.chatType, chatId: request.chatId, requestId: randomUUID(),
              kind: item.kind, filePath: item.filePath, fileName: item.fileName, sizeBytes: item.sizeBytes, sha256: item.sha256,
              manualSend: true }, signal);
            if (result.status !== 'sent' && !isLineServerErrorCode(result.error)) recordSendFault(options.audit, { accountId: request.accountId,
              requestId: result.requestId, operation: 'sendMedia' }, workerFault(result, result.status === 'failed' ? 'failed' : 'unknown'));
            if (result.status !== 'sent') return result.status === 'failed'
              ? failure(request.requestId, 'LINE_SEND_NOT_STARTED', lineResultErrorMessage(result.error, 'LINE attachment was not sent.', result.detail), false,
                isLineServerErrorCode(result.error) ? result.error : undefined)
              : failure(request.requestId, 'LINE_SEND_OUTCOME_UNKNOWN', 'LINE attachment outcome is unknown.');
            // The sent file is stored from the local bytes. The app does not download its own file again from LINE.
            const sentBytes = request.files[itemIndex]?.bytes;
            if (result.messageId && sentBytes) {
              void attachmentService.storeSentMedia({ accountId: request.accountId, chatType: admission.chatType, chatId: request.chatId,
                messageId: result.messageId, name: item.fileName, bytes: sentBytes }).catch(() => undefined);
            }
          }
          return accepted(request.requestId);
        } catch (error) {
          if (error instanceof ManualMediaError) return failure(request.requestId, 'LINE_SEND_NOT_STARTED', error.message);
          // The thrown gateway reason is kept in the audit row; the user text stays the same.
          recordSendFault(options.audit, { accountId: request.accountId, requestId: request.requestId, operation: 'sendMedia' },
            gatewayFault(error));
          if (error instanceof ManualSendNotStartedError) return failure(request.requestId, 'LINE_SEND_NOT_STARTED', error.message);
          return failure(request.requestId, 'LINE_SEND_OUTCOME_UNKNOWN', 'LINE send outcome is unknown.');
        } finally { await staged?.cleanup().catch(() => undefined); }
      }
      if (request.type === 'unsendMessage') {
        if (!['direct', 'group', 'room'].includes(request.chatType)) return failure(request.requestId, 'UNSEND_CHAT_UNSUPPORTED', 'This conversation does not support message unsend.');
        const chatType = request.chatType as 'direct' | 'group' | 'room';
        if (!options.workers.unsend) return failure(request.requestId, 'LINE_UNSEND_NOT_STARTED', 'LINE worker does not support message unsend.');
        let resultPromise: Promise<Extract<LineWorkerEvent, { type: 'unsendResult' }>> | undefined;
        let ownMid: string | undefined;
        const admissionFailure = await supervisor.runLifecycle(async () => {
          if (!await canWriteLine(request.accountId)) return { code: 'EXTERNAL_MONITOR_READ_ONLY', message: 'External monitoring is read-only.' };
          if (isLocalAgentRoom(request)) return { code: 'LOCAL_ROUTE_DENIED', message: 'This conversation is local only.' };
          const account = await accounts.getAccount(request.accountId);
          if (!account?.ownMid || (account.productRole !== 'AGENT' && account.productRole !== 'PRIMARY_ADMIN') || account.mode === 'PAUSED') {
            return { code: 'ACCOUNT_NOT_READY', message: 'LINE account is not ready to unsend messages.' };
          }
          const storedMessage = await messages.getMessage(request, request.messageId);
          if (!storedMessage || storedMessage.senderId !== account.ownMid || storedMessage.content?.type === 'unsent' || storedMessage.sourceDeleted) {
            return { code: 'MESSAGE_NOT_ELIGIBLE', message: 'Only your own unrecalled messages can be unsent.' };
          }
          const binding = await options.workers.binding(request.accountId);
          if (!binding || binding.mode === 'PAUSED' || !options.workers.isCurrentManualSendBinding(binding)) {
            return { code: 'ACCOUNT_NOT_ACTIVE', message: 'LINE worker is not ready to unsend messages.' };
          }
          if (!lineService.isAuthenticatedReady(binding)) return { code: 'ACCOUNT_NOT_READY', message: 'LINE account is not connected.' };
          ownMid = account.ownMid;
          resultPromise = options.workers.unsend!({ type: 'unsendMessage', ...binding, accountId: request.accountId,
            chatType, chatId: request.chatId, requestId: request.requestId, messageId: request.messageId });
          return null;
        });
        if (admissionFailure) return failure(request.requestId, admissionFailure.code, admissionFailure.message);
        if (!resultPromise || !ownMid) return failure(request.requestId, 'LINE_UNSEND_NOT_STARTED', 'LINE account is not ready to unsend messages.');
        const result = await resultPromise;
        if (result.status !== 'unsent' && !isLineServerErrorCode(result.error)) recordSendFault(options.audit, { accountId: request.accountId,
          requestId: request.requestId, operation: 'unsendMessage' }, workerFault({ error: result.error }, result.status === 'failed' ? 'failed' : 'unknown'));
        if (result.status === 'failed') return failure(request.requestId, 'LINE_UNSEND_NOT_STARTED',
          lineResultErrorMessage(result.error, 'LINE message was not unsent.'), false,
          isLineServerErrorCode(result.error) ? result.error : undefined);
        if (result.status === 'unknown') return failure(request.requestId, 'LINE_UNSEND_OUTCOME_UNKNOWN', 'LINE unsend outcome is unknown.');
        try {
          await messages.recordManualUnsend(request, request.messageId, ownMid);
          return accepted(request.requestId);
        } catch (error) {
          options.audit?.failure(diagnosticFailure('unsendMessage', 'persist', error), { requestId });
          return failure(request.requestId, 'LINE_UNSEND_RECONCILIATION_FAILED', 'LINE unsend succeeded but local reconciliation failed.');
        }
      }
      // The shared Agent room is the operator's own: no LINE account, so no canWriteLine / ACTIVE_CONTROL gate.
      if (request.type === 'submitAgentRoomPrompt') {
        let result: Awaited<ReturnType<typeof agentService.submitFromUi>>;
        try {
          result = await agentService.submitFromUi({ provider: request.provider, requestId: request.requestId, prompt: request.prompt,
            ...(request.attachments?.length ? { attachments: request.attachments } : {}) });
        } catch (error) {
          // Attachment problems have user-readable zh-TW messages; nothing was stored and no job exists.
          if (error instanceof AgentAttachmentError) return failure(request.requestId, error.code, error.message);
          throw error;
        }
        await publishSnapshot();
        return { type: request.type, requestId: request.requestId, ok: true, jobId: result.jobId };
      }
      // The Jobs page and the schedule run history address any account-less job by id: a scheduled run lives on its own queue,
      // everything else is a room job. Only the job's stored source type decides; the room's lookups never see schedule jobs.
      // A task run lives on the task queue (its events are read with the key of that queue).
      const accountLessKey = async (jobId: string) => {
        const sourceType = (await agents.getJob(jobId))?.sourceType;
        return sourceType === 'schedule' ? AGENT_SCHEDULE_QUEUE_KEY : sourceType === 'task' ? AGENT_TASK_QUEUE_KEY : sourceType === 'worker' ? AGENT_WORKER_QUEUE_KEY : AGENT_ROOM_KEY;
      };
      if (request.type === 'stopAgentRoomJob') {
        // A worker job (Agent record origin `worker`) stops through the worker cancellation: the row and the job in one transaction, then the process.
        if (!await agentWorkerService.stopByJobId(request.jobId)) await agentService.stopJob(await accountLessKey(request.jobId), request.jobId);
        await publishSnapshot(); return accepted(request.requestId);
      }
      if (request.type === 'retryAgentRoomJob') {
        if (!await agentService.retryJob(await accountLessKey(request.jobId), request.jobId)) return failure(request.requestId, JOB_NOT_RETRYABLE, JOB_NOT_RETRYABLE_MESSAGE);
        await publishSnapshot(); return accepted(request.requestId);
      }
      if (request.type === 'getAgentRoomJobEvents') {
        const eventsKey = await accountLessKey(request.jobId);
        const events = eventsKey === AGENT_SCHEDULE_QUEUE_KEY ? await agentService.getScheduleJobEvents(request.jobId)
          : eventsKey === AGENT_TASK_QUEUE_KEY ? await agentService.getJobEvents(AGENT_TASK_QUEUE_KEY, request.jobId)
          : eventsKey === AGENT_WORKER_QUEUE_KEY ? await agentService.getJobEvents(AGENT_WORKER_QUEUE_KEY, request.jobId)
          : await agentService.getRoomJobEvents(request.jobId);
        return { type: request.type, requestId: request.requestId, ok: true, events };
      }
      if (request.type === 'stopJob') {
        // UI stop of a direct chat job is `/stop` for the Session (design 01): pending messages are ignored and the unsent segments are cancelled.
        // One transaction (queue lock, then Session lock) checks the target, cancels the jobs of the chat in the database and changes the Session: the
        // target is right when the job is the active job of the open Session or its Turn is the active Turn (a continuation job counts). The physical
        // stop is for exactly the returned job ids. When the target is not right (a newer Session, a closed Session) the Session stays and only the job stops.
        if (request.chatType === 'direct') {
          const job = await agents.getJob(request.jobId);
          if (job && job.sourceType === 'line' && job.accountId === request.accountId && job.chatId === request.chatId) {
            const stopped = await conversation.stopForJob({ accountId: request.accountId, chatId: request.chatId }, job.jobId, job.turnId ?? null);
            if (stopped) {
              await agentService.stopChat(request, { jobIds: stopped.jobIds, replay: false });
              await publishSnapshot(); return accepted(request.requestId);
            }
          }
        }
        await agentService.stopJob(request, request.jobId);
        // The open workers of the chat stop with the job, the same as in stopForJob (rows and worker jobs in one transaction, then the processes).
        if (request.chatType === 'direct') await agentWorkerService.stopChatWorkers({ accountId: request.accountId, chatType: 'direct', chatId: request.chatId });
        await publishSnapshot(); return accepted(request.requestId);
      }
      if (request.type === 'retryJob') {
        if (!await agentService.retryJob(request, request.jobId)) return failure(request.requestId, JOB_NOT_RETRYABLE, JOB_NOT_RETRYABLE_MESSAGE);
        await publishSnapshot(); return accepted(request.requestId);
      }
      if (request.type === 'newSession') {
        if (request.chatType === 'direct') {
          // The UI "new session" of a direct chat is `/new` (design 13). One transaction (queue lock, then Session lock) cancels the jobs of the chat,
          // closes the Session that is open at lock time and raises the generation. Then the physical stop of exactly the returned jobs, and the
          // distill of the retired generation.
          const outcome = await conversation.closeForCommand({ accountId: request.accountId, chatId: request.chatId }, `ui-new:${request.requestId}`, { ui: true });
          await agentService.resetChat(request, undefined, { jobIds: outcome.jobIds });
          if (outcome.closed) await conversation.distillRetired(outcome.closed);
        } else await agentService.resetChat(request);
        await publishSnapshot(); return accepted(request.requestId);
      }
      if (request.type === 'getJobEvents') return { type: request.type, requestId: request.requestId, ok: true, events: await agentService.getJobEvents(request, request.jobId) };
      if (request.type === 'searchMessages') {
        const input = request.query;
        const query: Parameters<MessageRepository['searchMessages']>[0] = { limit: input.limit,
          ...(input.key ? { key: input.key } : {}), ...(input.accountId ? { accountId: input.accountId } : {}), ...(input.scope ? { scope: input.scope } : {}),
          ...(input.senderId ? { senderId: input.senderId } : {}), ...(input.text !== undefined ? { text: input.text } : {}),
          ...(input.from ? { from: input.from } : {}), ...(input.to ? { to: input.to } : {}),
          ...(input.hasAttachment !== undefined ? { hasAttachment: input.hasAttachment } : {}),
          ...(input.attachmentKind ? { attachmentKind: input.attachmentKind } : {}) };
        return { type: request.type, requestId: request.requestId, ok: true, messages: await messages.searchMessages(query) };
      }
      if (request.type === 'searchAgentJobs') {
        const page = await health.searchAgentJobs(request.query);
        return { type: request.type, requestId: request.requestId, ok: true, ...page };
      }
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
      if (request.type === 'setConversationAgent') {
        if (request.chatType !== 'direct' && request.enabled) return failure(requestId, 'ROOM_REQUIRES_CONFIRMATION', 'Group and room Agent access requires a primary-admin confirmation in that room.');
        await settings.setConversationAgent(request); await publishSnapshot(); return accepted(request.requestId);
      }
      if (request.type === 'setDefaultAgent') { await settings.setAppSetting('default_provider', request.provider); await publishSnapshot(); return accepted(request.requestId); }
      if (request.type === 'setWorkspace') { await workspace.configure(request.workspacePath); return accepted(request.requestId); }
      if (request.type === 'agentRefreshStatus') {
        await options.refreshProcessEnvironment?.().catch(() => undefined);
        const auth = await options.agent.agentRefreshStatus(request.provider, await quotaAccount(request.provider));
        if (auth.status === 'error') options.audit?.failure({ ...diagnosticFailure('provider_auth', 'authenticate'), provider: request.provider });
        applyProviderAuthStatus(health, {provider:request.provider,...auth});
        await publishSnapshot();
        return accepted(request.requestId);
      }
      if (request.type === 'agentSourceSetAutoFailover') {
        await settings.setAgentAutoFailoverEnabled(request.enabled);
        await publishSnapshot();
        return { type: request.type, requestId, ok: true, enabled: request.enabled };
      }
      if (request.type === 'agentSourceAdd' || request.type === 'agentSourceRename' || request.type === 'agentSourceRemove'
        || request.type === 'agentSourceSetDefault' || request.type === 'agentSourceMove' || request.type === 'agentSourceSetFallback'
        || request.type === 'agentSourceLogin' || request.type === 'agentSourceLogout' || request.type === 'agentSourceRefresh'
        || request.type === 'agentSourceUsage') {
        const sourceService = accountSourceService;
        if (!sourceService) return failure(requestId, 'SERVICE_UNAVAILABLE', 'CLI 帳號功能目前無法使用。', true);
        // Audit: login and logout reuse the provider login and logout actions. The other changes use the provider status action.
        // The audit has no field for the account id or the label, so it holds the request id only.
        const providerOf = async (id: string) => (await sourceService.list()).find((row) => row.id === id)?.provider;
        const action: AuditAction | null = request.type === 'agentSourceLogin'
          ? (await providerOf(request.id)) === 'codex' ? 'agent_codex_login' : 'agent_claude_login'
          : request.type === 'agentSourceLogout'
            ? (await providerOf(request.id)) === 'codex' ? 'agent_codex_logout' : 'agent_claude_logout'
            : request.type === 'agentSourceRefresh' || request.type === 'agentSourceUsage' ? null : 'agent_provider_status';
        const correlationId = action ? options.audit?.request(action, { initiator: 'user', requestId: request.requestId, reasonCode: 'operator_action' }) : undefined;
        try {
          let result: IpcResult;
          let ok = true;
          if (request.type === 'agentSourceAdd') result = { type: request.type, requestId, ok: true, sources: await sourceService.add({ provider: request.provider, label: request.label }) };
          else if (request.type === 'agentSourceRename') result = { type: request.type, requestId, ok: true, sources: await sourceService.rename(request.id, request.label) };
          else if (request.type === 'agentSourceRemove') result = { type: request.type, requestId, ok: true, sources: await sourceService.remove(request.id) };
          else if (request.type === 'agentSourceSetDefault') result = { type: request.type, requestId, ok: true, sources: await sourceService.setDefault(request.provider, request.id) };
          else if (request.type === 'agentSourceMove') result = { type: request.type, requestId, ok: true, sources: await sourceService.move(request.id, request.direction) };
          else if (request.type === 'agentSourceSetFallback') result = { type: request.type, requestId, ok: true, sources: await sourceService.setFallbackEnabled(request.id, request.enabled) };
          else if (request.type === 'agentSourceLogin' || request.type === 'agentSourceLogout') {
            const done = request.type === 'agentSourceLogin' ? await sourceService.login(request.id) : await sourceService.logout(request.id);
            ok = done.result.ok;
            result = ok ? { type: request.type, requestId, ok: true, sources: done.sources }
              : failure(requestId, 'AGENT_AUTH_FAILED', done.result.detail ?? 'Agent 登入操作失敗。');
          } else if (request.type === 'agentSourceRefresh') {
            await options.refreshProcessEnvironment?.().catch(() => undefined);
            await sourceService.refresh(request.id);
            result = { type: request.type, requestId, ok: true, sources: await sourceService.list() };
          } else {
            const usage = await sourceService.usage(request.id, request.force);
            result = { type: 'agentSourceUsage', requestId, ok: true, sources: await sourceService.list(), usage };
          }
          if (correlationId) options.audit?.complete(correlationId, ok ? 'succeeded' : 'failed', ok
            ? { resultCode: 'agent_auth_action_completed' } : { errorCode: 'AGENT_AUTH_FAILED' });
          // The provider status follows the effective default source, which an action may have changed.
          if (request.type !== 'agentSourceUsage') {
            for (const provider of ['claude', 'codex'] as const) {
              const status = sourceService.cachedStatus((await quotaAccount(provider)).id);
              if (status) applyProviderAuthStatus(health, { provider, ...status });
            }
            await publishSnapshot();
          }
          return result;
        } catch (error) {
          if (correlationId) options.audit?.complete(correlationId, 'failed', { errorCode: error instanceof AccountSourceServiceError ? 'UNKNOWN' : 'AGENT_AUTH_FAILED' });
          if (error instanceof AccountSourceServiceError) return failure(requestId, error.code, error.message);
          throw error;
        }
      }
      if (request.type === 'agentLogin' || request.type === 'agentLogout') {
        const action = request.type === 'agentLogin'
          ? request.provider === 'codex' ? 'agent_codex_login' : 'agent_claude_login'
          : request.provider === 'codex' ? 'agent_codex_logout' : 'agent_claude_logout';
        const correlationId = options.audit?.request(action, { initiator: 'user', requestId: request.requestId,
          reasonCode: 'operator_action' });
        let result: { ok: boolean; detail?: string };
        try {
          const account = await quotaAccount(request.provider);
          result = request.type === 'agentLogin' ? await options.agent.openLogin(request.provider, account) : await options.agent.logout(request.provider, account);
          if (correlationId) options.audit?.complete(correlationId, result.ok ? 'succeeded' : 'failed', result.ok
            ? { resultCode: 'agent_auth_action_completed' } : { errorCode: 'AGENT_AUTH_FAILED',
              diagnostic: { ...diagnosticFailure('provider_auth', 'authenticate'), provider: request.provider } });
        } catch (error) {
          if (correlationId) options.audit?.complete(correlationId, 'failed', { errorCode: 'AGENT_AUTH_FAILED',
            diagnostic: { ...diagnosticFailure('provider_auth', 'authenticate', error), provider: request.provider } });
          throw error;
        }
        const auth = await options.agent.getAuthStatus(request.provider, await quotaAccount(request.provider));
        applyProviderAuthStatus(health, { provider: request.provider, ...auth });
        await publishSnapshot();
        return result.ok ? accepted(request.requestId) : failure(request.requestId, 'AGENT_AUTH_FAILED', result.detail ?? 'Agent 登入操作失敗。');
      }
      if (request.type === 'getChromeLoginAvailability') {
        const status = await options.chromeLogin?.ltsm.status().catch(() => null)
          ?? { kind: 'missing' as const, required: CHROME_EXTENSION_VERSION };
        return { type: 'getChromeLoginAvailability', requestId, ok: true, status };
      }
      if (request.type === 'detectChromeLtsm' || request.type === 'chooseChromeLtsmFolder') {
        if (!options.chromeLogin) return failure(requestId, 'CHROME_LOGIN_UNAVAILABLE', 'Chrome 登入在此環境不可用。');
        try {
          if (request.type === 'detectChromeLtsm') {
            return { type: 'detectChromeLtsm', requestId, ok: true, result: await options.chromeLogin.ltsm.detectAndInstall() };
          }
          const folder = await options.chromeLogin.chooseFolder();
          if (folder === null) return { type: 'chooseChromeLtsmFolder', requestId, ok: true, result: { kind: 'cancelled' } };
          return { type: 'chooseChromeLtsmFolder', requestId, ok: true, result: await options.chromeLogin.ltsm.installFromFolder(folder) };
        } catch (error) {
          options.audit?.failure({ ...diagnosticFailure('ipc', 'execute', error), ipcAction: request.type }, { requestId });
          return failure(requestId, 'CHROME_LTSM_INSTALL_FAILED', '無法讀取或複製 LINE Chrome 安全模組檔案。', true);
        }
      }
      if (request.type === 'openChromeExtensionStore') {
        if (!options.chromeLogin) return failure(requestId, 'CHROME_LOGIN_UNAVAILABLE', 'Chrome 登入在此環境不可用。');
        try { await options.chromeLogin.openStore(CHROME_EXTENSION_STORE_URL); }
        catch (error) {
          options.audit?.failure({ ...diagnosticFailure('ipc', 'execute', error), ipcAction: request.type }, { requestId });
          return failure(requestId, 'SERVICE_UNAVAILABLE', '無法開啟外部瀏覽器。', true);
        }
        return { type: 'openChromeExtensionStore', requestId, ok: true };
      }
      if (request.type === 'lineLoginQr') {
        try { return await reloginAccountWithQr(request.accountId, request.requestId, request.lineTransport); }
        catch (error) {
          options.audit?.failure({ ...diagnosticFailure('loginQr', 'dispatch', error), ipcAction: request.type }, { accountId: request.accountId, requestId: request.requestId });
          return failure(request.requestId, 'LINE_LOGIN_QR_START_FAILED', 'LINE QR 登入未能啟動，請重試。', true);
        }
      }
      if (request.type === 'lineReplaceAgentQr') {
        return await replaceAgentAccountWithQr(request.accountId, request.requestId, request.lineTransport);
      }
      if (request.type === 'lineAddAccountQr') {
        try { return await supervisor.runLifecycle(async () => {
        // Check the chosen login method before Main reserves a slot. A refused CHROMEOS login leaves no slot and no worker.
        const requestedBlock = await chromeLtsmBlock(request.lineTransport);
        if (requestedBlock) return chromeLtsmUnavailable(request.requestId, requestedBlock);
        // With a logged-in Agent, the only free slot is the Primary Admin slot. That slot uses external monitoring only.
        if (!PRIMARY_ADMIN_LINE_LOGIN_ENABLED && (await accounts.listAuthenticatedAccounts()).some((item) => item.productRole === 'AGENT')) {
          return failure(request.requestId, ADMIN_MONITOR_ONLY, 'The administrator account uses external monitoring only.');
        }
        const reserved = await accounts.reserveAccountSlot();
        if (!PRIMARY_ADMIN_LINE_LOGIN_ENABLED && reserved.productRole === 'PRIMARY_ADMIN') return failure(request.requestId, ADMIN_MONITOR_ONLY, 'The administrator account uses external monitoring only.');
        if (request.lineTransport && await transportOf(reserved.accountId) !== request.lineTransport) {
          // Stop a worker that remains from the previous login method. Then store the chosen method.
          const leftover = await options.workers.binding(reserved.accountId);
          if (leftover) await stopAndClearWorkerBinding(reserved.accountId, 'user');
          await options.secretStore?.setTransport(reserved.accountId, request.lineTransport);
        }
        const slotBlock = await chromeLtsmBlock(await transportOf(reserved.accountId));
        if (slotBlock) return chromeLtsmUnavailable(request.requestId, slotBlock);
        const account = reserved;
        const binding = await options.workers.binding(account.accountId) ?? await startStoredAccount(account);
        await publishSnapshot();
        const loginAttemptId = randomUUID();
        loginAttempts.set(binding.accountId, loginAttemptId);
        options.publish?.({ type: 'lineLoginState', accountId: binding.accountId, loginAttemptId,
          state: 'connecting', message: null });
        try { await lineService.requestQrLogin(binding.accountId, binding.workerInstanceId, loginAttemptId); }
        catch (error) {
          if (loginAttempts.get(binding.accountId) === loginAttemptId) loginAttempts.delete(binding.accountId);
          await options.secretStore?.closeLogin(binding.accountId, binding.workerInstanceId, loginAttemptId).catch(() => undefined);
          options.audit?.failure(diagnosticFailure('loginQr', 'dispatch', error), { accountId: binding.accountId, loginAttemptId });
          options.publish?.({ type: 'lineLoginState', accountId: binding.accountId, loginAttemptId,
            state: 'degraded', message: 'LINE QR 登入啟動失敗' });
          await auditWorkerStop(binding, () => options.workers.stopBinding(binding)).catch(() => undefined);
          lineService.unbind(binding.workerInstanceId);
          if (supervisor.isCurrent(binding)) supervisor.retireWithinLifecycle(binding);
          const control = await accounts.getControlState().catch(() => null);
          if (control?.activeAccountId === binding.accountId) await supervisor.revokeControlAndCancel(control.controlEpoch).catch(() => undefined);
          await accounts.setConnectionStatus(binding.accountId, 'disconnected').catch(() => undefined);
          throw error;
        }
        return accepted(request.requestId);
        }); } catch (error) {
          options.audit?.failure({ ...diagnosticFailure('loginQr', 'dispatch', error), ipcAction: request.type }, { requestId: request.requestId });
          return failure(request.requestId, 'LINE_LOGIN_QR_START_FAILED', 'LINE QR 登入未能啟動，請重試。', true);
        }
      }
      if (request.type === 'lineSyncHistory') {
        if (isLocalAgentRoom(request)) return failure(request.requestId, 'LOCAL_ONLY', 'Agent 室沒有 LINE 歷史訊息。');
        const binding = await options.workers.binding(request.accountId);
        if (!binding) return failure(request.requestId, 'WORKER_UNAVAILABLE', 'LINE Worker 尚未啟動。', true);
        if (binding.mode === 'PAUSED') return failure(request.requestId, 'WORKER_PAUSED', 'LINE Worker 已暫停。', true);
        const { mode: _mode, ...lease } = binding;
        await options.workers.send({ type: 'history', ...lease, requestId: request.requestId,
          chatType: request.chatType, chatId: request.chatId, cursor: request.cursor, limit: request.limit });
        return accepted(request.requestId);
      }
      if (request.type === 'openAttachment') return { type: request.type, requestId: request.requestId, ok: true, opened: false };
      if (request.type === 'openStoredAttachmentsFolder') return { type: request.type, requestId: request.requestId, ok: true, opened: false };
      if (request.type === 'revealAttachment') return { type: request.type, requestId: request.requestId, ok: true, revealed: false };
      if (request.type === 'subscribeEvents') return accepted(request.requestId);
      if (request.type === 'mcpGetStatus') {
        return { type: request.type, requestId, ok: true, status: await mcpService.getStatus(mcpHttpServer.status()) };
      }
      if (request.type === 'mcpLocalClientStatus') {
        return { type: request.type, requestId, ok: true, clients: await mcpLocalClients.status() };
      }
      if (request.type === 'mcpLocalClientConnect') {
        const status = await mcpLocalClients.connect(request.client as LocalClientKind);
        return { type: request.type, requestId, ok: true, status };
      }
      if (request.type === 'mcpLocalClientDisconnect') {
        await mcpLocalClients.disconnect(request.client as LocalClientKind);
        return { type: request.type, requestId, ok: true };
      }
      if (request.type === 'mcpCallInternalTool') {
        const result = await mcpService.callInternalTool(request.tool, {
          sourceType: 'ui',
          requestId: request.requestId,
        });
        return { type: request.type, requestId, ok: true, result };
      }
      if (request.type === 'getAgentPermissions') {
        const state = await permissionRepository.getState(request.accountId);
        let workspaceRoot: string | null = null;
        try { workspaceRoot = await realpath(await workspace.current()); } catch { workspaceRoot = null; }
        const folders = [];
        for (const folder of state.folders) {
          const usage = await chatFolders.inspect(folder);
          folders.push({ folderId: folder.folderId, chatType: folder.chatType, chatId: folder.chatId, title: folder.title,
            fileCount: usage.fileCount, bytes: usage.bytes });
        }
        return { type: request.type, requestId, ok: true, view: {
          catalog: AGENT_PERMISSIONS.map((entry) => ({ ...entry })),
          defaults: state.defaults,
          subjects: state.subjects,
          rules: state.rules, links: state.links, folders, eligibleChats: state.eligibleChats, workspaceRoot,
          groupAdmins: state.groupAdmins } };
      }
      if (request.type === 'revokeAgentWhitelistUser') {
        const state = await permissionRepository.getState(request.accountId);
        if (!state.subjects.some((subject) => subject.mid === request.targetMid)) {
          return failure(requestId, 'INVALID_CHAT', '此使用者已沒有有效的 Agent 白名單資格。');
        }
        const revoked = await friendWhitelist.revokeAll(request.accountId, request.targetMid, 'operator');
        return { type: request.type, requestId, ok: true, revoked };
      }
      if (request.type === 'getAgentPermissionDefaults') {
        return { type: request.type, requestId, ok: true, defaults: await permissionRepository.getGlobalDefaults() };
      }
      if (request.type === 'setAgentPermissionDefault') {
        const { requestId: _requestId, type: _type, ...input } = request;
        const version = await permissionRepository.setGlobalDefault(input, 'operator');
        return { type: request.type, requestId, ok: true, version };
      }
      if (request.type === 'getAgentExecutionPolicy') {
        return { type: request.type, requestId, ok: true, policy: await permissionRepository.getExecutionPolicy() };
      }
      if (request.type === 'setAgentExecutionPolicy') {
        const { requestId: _requestId, type: _type, ...input } = request;
        const version = await permissionRepository.setExecutionPolicy(input, 'operator');
        publishExecutionPolicyChanged();
        return { type: request.type, requestId, ok: true, version };
      }
      if (request.type === 'decideAgentApproval') {
        // Main derives what is remembered from the pending record; the renderer only names the approval and decision.
        await approvalBroker.decide(request.approvalId, request.decision);
        return { type: request.type, requestId, ok: true };
      }
      if (request.type === 'listPendingAgentApprovals') {
        return { type: request.type, requestId, ok: true, approvals: approvalBroker.listPending() };
      }
      if (request.type === 'listAgentToolAllowlist') {
        return { type: request.type, requestId, ok: true, entries: await permissionRepository.listToolAllowlist() };
      }
      if (request.type === 'removeAgentToolAllowlistEntry') {
        await permissionRepository.removeToolAllowlistEntry(request.id, 'operator');
        return { type: request.type, requestId, ok: true };
      }
      if (request.type === 'clearAgentToolAllowlist') {
        await permissionRepository.clearToolAllowlist('operator');
        return { type: request.type, requestId, ok: true };
      }
      if (request.type === 'setAgentPermission') {
        // Local operator UI only: this IPC surface is never reachable from LINE or an MCP principal.
        const { requestId: _requestId, type: _type, ...input } = request;
        return { type: request.type, requestId, ok: true, version: await permissionRepository.setPermission(input, 'operator') };
      }
      if (request.type === 'setAgentGroupAdmin') {
        // Local operator UI only. The write needs an active whitelist grant of the member in this chat (checked in the repository).
        const { requestId: _requestId, type: _type, ...input } = request;
        if (input.enabled) {
          // Naming a group admin needs a current member of this group. Turning it off never needs the check, so a stale row can be removed.
          const members = await messages.listConversationMembers({ accountId: input.accountId, chatType: input.chatType, chatId: input.chatId });
          if (!members.some((member) => member.mid === input.mid)) return failure(requestId, 'GROUP_ADMIN_NOT_MEMBER', '這個使用者不是此群組的成員。');
        }
        const version = await permissionRepository.setGroupAdmin(input, 'operator');
        options.publish?.({ type: 'agentPermissionsChanged' });
        return { type: request.type, requestId, ok: true, version };
      }
      if (request.type === 'setAgentFolderLink') {
        const { requestId: _requestId, type: _type, ...input } = request;
        return { type: request.type, requestId, ok: true, version: await permissionRepository.setFolderLink(input, 'operator') };
      }
      if (request.type === 'createChatFolder') {
        const { folder, path } = await chatFolders.resolve(request.accountId, request.chatType, request.chatId, 'operator');
        const usage = await chatFolders.stats(path);
        return { type: request.type, requestId, ok: true, folder: { folderId: folder.folderId, chatType: folder.chatType,
          chatId: folder.chatId, title: folder.title, fileCount: usage.fileCount, bytes: usage.bytes } };
      }
      if (request.type === 'openChatFolder') {
        const row = await permissionRepository.getChatFolder(request.folderId);
        if (!row) return failure(requestId, 'CHAT_FOLDER_NOT_FOUND', '找不到這個資料夾。');
        const { path } = await chatFolders.resolve(row.accountId, row.chatType, row.chatId, 'operator');
        const open = options.openFolderPath ?? options.openAttachmentPath;
        return { type: request.type, requestId, ok: true, opened: open ? (await open(path)) === '' : false };
      }
      if (request.type === 'getChatWorkNotes') {
        const chat = { accountId: request.accountId, chatType: request.chatType, chatId: request.chatId };
        return { type: request.type, requestId, ok: true, view: await chatNotes.view(chat) };
      }
      if (request.type === 'getChatWorkNoteVersion') {
        const found = await chatNotes.version({ accountId: request.accountId, chatType: request.chatType, chatId: request.chatId }, request.version);
        if (!found) return failure(requestId, 'CHAT_NOTE_VERSION_NOT_FOUND', '找不到這個版本。');
        return { type: request.type, requestId, ok: true, version: found };
      }
      if (request.type === 'saveChatWorkNote') {
        const chat = { accountId: request.accountId, chatType: request.chatType, chatId: request.chatId };
        try {
          const written = await chatNotes.write(chat, { text: request.text, baseVersion: request.baseVersion, author: 'admin' });
          const view = await chatNotes.view(chat);
          return { type: request.type, requestId, ok: true, result: { status: written.status, view } };
        } catch (error) {
          if (error instanceof ChatNotesError) {
            return error.code === 'TOO_LARGE' ? failure(requestId, 'CHAT_NOTE_TOO_LARGE', '筆記超過 8 KB。') : failure(requestId, 'CHAT_NOTE_NO_FOLDER', '這個聊天室不能有筆記。');
          }
          throw error;
        }
      }
      // Agent tasks (the 任務 page). Read only; local data only: no request reaches LINE.
      if (request.type === 'listAgentTasks') {
        const result = await agentTaskView.listTasks({ status: request.status, ...(request.cursor !== undefined ? { cursor: request.cursor } : {}) });
        return { type: request.type, requestId, ok: true, result };
      }
      if (request.type === 'getAgentTask') {
        const task = await agentTaskView.getTaskByNumber(request.taskNumber);
        if (!task) return { type: request.type, requestId, ok: true, detail: null };
        const [notes, openAsks, triggers, events] = await Promise.all([
          agentTaskView.listNotes(task.taskId), agentTaskView.openAsks(task.taskId), agentTaskView.listTriggers(task.taskId), agentTaskView.listRecentEvents(task.taskId, 100),
        ]);
        return { type: request.type, requestId, ok: true, detail: { task, notes, openAsks, triggers, events } };
      }
      // Group todo list (the 待辦 page). Local data only: no request reaches LINE.
      if (request.type === 'listTodos') {
        const { type: _type, requestId: _requestId, ...filter } = request;
        return { type: request.type, requestId, ok: true, page: await todoRepository.page(filter) };
      }
      if (request.type === 'addTodo') {
        try {
          const added = await todoRepository.add({ chat: request.chat, text: request.text, source: 'admin' });
          return { type: request.type, requestId, ok: true, created: added.created, todo: added.todo };
        } catch (error) {
          if (error instanceof TodoError) return failure(requestId, 'TODO_NO_CHAT', '找不到這個群組或聊天室。');
          throw error;
        }
      }
      if (request.type === 'updateTodo') {
        try {
          return { type: request.type, requestId, ok: true, todo: await todoRepository.update(request.todoId, request.status) };
        } catch (error) {
          if (error instanceof TodoError) {
            return error.code === 'PINNED' ? failure(requestId, 'TODO_PINNED', '這筆待辦已釘選，請先取消釘選，或改為完成。') : failure(requestId, 'TODO_NOT_FOUND', '找不到這筆待辦。');
          }
          throw error;
        }
      }
      if (request.type === 'setTodoPinned') {
        try {
          return { type: request.type, requestId, ok: true, todo: await todoRepository.setPinned(request.todoId, request.pinned) };
        } catch (error) {
          if (error instanceof TodoError) return failure(requestId, 'TODO_NOT_FOUND', '找不到這筆待辦，或它已不是未完成。');
          throw error;
        }
      }
      if (request.type === 'getTodoOpenCount') return { type: request.type, requestId, ok: true, count: await todoRepository.openCount() };
      if (request.type === 'getTodoAutoCapture') return { type: request.type, requestId, ok: true, enabled: await todoRepository.getAutoCapture() };
      if (request.type === 'setTodoAutoCapture') {
        await todoRepository.setAutoCapture(request.enabled);
        return { type: request.type, requestId, ok: true, enabled: request.enabled };
      }
      if (request.type === 'listChatExtraFolders' || request.type === 'addChatExtraFolder' || request.type === 'removeChatExtraFolder'
        || request.type === 'setDefaultChatExtraFolder' || request.type === 'setChatExtraFolderDescription' || request.type === 'retryChatExtraFolders'
        || request.type === 'openChatExtraFolder') {
        // The extra folders of one chat. The fixed attachment location never changes; a change here only adds or removes a copy target.
        const key = { accountId: request.accountId, chatType: request.chatType, chatId: request.chatId };
        const folderResult = (result: FolderActionResult) => result.ok ? { ok: true as const } : { ok: false as const, code: result.code };
        if (request.type === 'listChatExtraFolders') return { type: request.type, requestId, ok: true, status: await attachmentStorageService.getStatus(key) };
        if (request.type === 'retryChatExtraFolders') return { type: request.type, requestId, ok: true, count: await attachmentStorageService.retryFailed(key) };
        if (request.type === 'removeChatExtraFolder') return { type: request.type, requestId, ok: true, result: folderResult(await attachmentStorageService.removeFolder(key, request.folderId)) };
        if (request.type === 'setDefaultChatExtraFolder') {
          if (!options.chooseChatExtraFolder) return failure(requestId, 'CHAT_EXTRA_FOLDER_PICKER_UNAVAILABLE', '此環境無法開啟資料夾選擇視窗。');
          const chosen = await options.chooseChatExtraFolder();
          return { type: request.type, requestId, ok: true, result: chosen === null ? null : folderResult(await attachmentStorageService.setDefaultFolder(key, chosen)) };
        }
        if (request.type === 'setChatExtraFolderDescription') return { type: request.type, requestId, ok: true, result: folderResult(await attachmentStorageService.setFolderDescription(key, request.folderId, request.description)) };
        if (request.type === 'addChatExtraFolder') {
          if (!options.chooseChatExtraFolder) return failure(requestId, 'CHAT_EXTRA_FOLDER_PICKER_UNAVAILABLE', '此環境無法開啟資料夾選擇視窗。');
          const chosen = await options.chooseChatExtraFolder();
          return { type: request.type, requestId, ok: true, result: chosen === null ? null : folderResult(await attachmentStorageService.addFolder(key, chosen)) };
        }
        const open = options.openFolderPath ?? options.openAttachmentPath;
        const root = await attachmentStorageService.getFolderRoot(key, request.folderId);
        return { type: request.type, requestId, ok: true, opened: open && root ? (await open(root)) === '' : false };
      }
      if (request.type === 'listProjectFolders' || request.type === 'chooseProjectFolder' || request.type === 'bindProjectFolder' || request.type === 'unbindProjectFolder') {
        // Settings → 資料夾 (local operator UI only). A change writes the row and the audit row; it never sends a LINE message.
        if (request.type === 'chooseProjectFolder') {
          if (!options.chooseProjectFolder) return failure(requestId, 'PROJECT_FOLDER_PICKER_UNAVAILABLE', '此環境無法開啟資料夾選擇視窗。');
          return { type: request.type, requestId, ok: true, path: await options.chooseProjectFolder() };
        }
        if (!projectFolders || (await accounts.getAccount(request.accountId))?.productRole !== 'AGENT') {
          return failure(requestId, 'PROJECT_FOLDER_ACCOUNT_INVALID', '專案資料夾只能設定在已連線的 Agent 帳號上。');
        }
        const key = { accountId: request.accountId, chatType: request.chatType, chatId: request.chatId };
        if (request.type === 'listProjectFolders') return { type: request.type, requestId, ok: true, folders: await projectFolders.listFolders(key) };
        if (request.type === 'bindProjectFolder') {
          const bound = await projectFolders.bindFromSettings(key, request.path, request.mode);
          return { type: request.type, requestId, ok: true, status: bound.status, folder: bound.folder };
        }
        return { type: request.type, requestId, ok: true, removed: await projectFolders.unbindFromSettings(key, request.path) };
      }
      if (request.type === 'getAgentExtensions') {
        return { type: request.type, requestId, ok: true, extensions: await agentExtensions.state() };
      }
      if (request.type === 'saveAgentMcpServer' || request.type === 'deleteAgentMcpServer' || request.type === 'setAgentMcpServerEnabled'
        || request.type === 'setAgentExtensionTools' || request.type === 'listAgentMcpImportCandidates' || request.type === 'importAgentMcpServers') {
        try {
          if (request.type === 'saveAgentMcpServer') { const server = await agentExtensions.save(request.server); agentService.noteAgentPolicyChanged(); return { type: request.type, requestId, ok: true, server }; }
          if (request.type === 'deleteAgentMcpServer') { await agentExtensions.delete(request.serverId); agentService.noteAgentPolicyChanged(); return { type: request.type, requestId, ok: true }; }
          if (request.type === 'setAgentMcpServerEnabled') { const server = await agentExtensions.setEnabled(request.serverId, request.enabled); agentService.noteAgentPolicyChanged(); return { type: request.type, requestId, ok: true, server }; }
          if (request.type === 'setAgentExtensionTools') { const tools = await agentExtensions.setTools(request.tools); agentService.noteAgentPolicyChanged(); return { type: request.type, requestId, ok: true, tools }; }
          if (request.type === 'listAgentMcpImportCandidates') return { type: request.type, requestId, ok: true, listing: await agentExtensions.listImportCandidates() };
          const result = await agentExtensions.importSelected(request.items);
          agentService.noteAgentPolicyChanged();
          return { type: request.type, requestId, ok: true, result };
        } catch (error) {
          if (error instanceof AgentExtensionsServiceError) return failure(requestId, `AGENT_EXTENSION_${error.code}`, error.message);
          throw error;
        }
      }
      if (request.type === 'listAgentSchedules') {
        return { type: request.type, requestId, ok: true, schedules: await agentSchedules.list() };
      }
      if (request.type === 'createAgentSchedule') {
        return { type: request.type, requestId, ok: true, schedule: await agentSchedules.create(request.schedule) };
      }
      if (request.type === 'updateAgentSchedule') {
        return { type: request.type, requestId, ok: true, schedule: await agentSchedules.update(request.scheduleId, request.patch) };
      }
      if (request.type === 'deleteAgentSchedule') {
        if (!await agentSchedules.delete(request.scheduleId)) return failure(requestId, 'SCHEDULE_NOT_FOUND', '找不到這個排程。');
        return { type: request.type, requestId, ok: true };
      }
      if (request.type === 'listAgentScheduleRuns') {
        return { type: request.type, requestId, ok: true, runs: await agentSchedules.listRuns(request.scheduleId, request.limit) };
      }
      if (request.type === 'previewAgentScheduleNewMessages') {
        return { type: request.type, requestId, ok: true, preview: await agentSchedules.previewNewMessages(request.preview) };
      }
      if (request.type === 'listAgentScheduleTargets') {
        return { type: request.type, requestId, ok: true, targets: await agentSchedules.listTargets(request.query || undefined, request.limit, request.purpose) };
      }
      return failure(requestId, 'UNSUPPORTED_REQUEST', '此操作尚未支援。');
    } catch (error) {
      if (error instanceof AgentPermissionError) return failure(requestId, error.code, error.message);
      if (error instanceof AgentApprovalBrokerError) {
        return failure(requestId, error.code, error.code === 'APPROVAL_NOT_PENDING' ? '這項核可已結束或不存在。' : '這個命令太長，無法記住，只能允許一次或拒絕。');
      }
      if (error instanceof ChatFolderError) return failure(requestId, error.code, error.message);
      if (error instanceof ProjectFolderUiError) return failure(requestId, error.code, error.message);
      if (error instanceof ChatResourceUnsupportedError || error instanceof ChatResourceNoHomeChatError) return failure(requestId, error.code, error.message);
      if (error instanceof AgentScheduleError) {
        return failure(requestId, error.code, error.code === 'SCHEDULE_NOT_FOUND' ? '找不到這個排程。'
          : error.code === 'SCHEDULE_LIMIT' ? '啟用中的排程最多 50 個。'
          : error.code === 'SCHEDULE_INVALID_TARGET' ? '找不到指定的聊天室，或這個聊天室不能使用。'
          : error.code === 'SCHEDULE_INVALID' ? error.message : '這個排程沒有未來的觸發時間。');
      }
      if (error instanceof InvalidWorkspaceError) return failure(requestId, error.code, error.message);
      if (error instanceof McpDomainError) return failure(requestId, error.code, error.message);
      if (error instanceof LocalMcpConfigError) return failure(requestId, error.code, error.message);
      if (signal?.aborted && (error === signal.reason || (error instanceof Error && error.name === 'AbortError')))
        return failure(requestId, 'CANCELLED', 'Chat resource request cancelled');
      options.audit?.failure({ ...diagnosticFailure('ipc', 'execute', error), ipcAction: request.type }, { requestId, initiator: 'user' });
      return failure(requestId, 'SERVICE_ERROR', 'The operation failed. See System Errors for diagnostic details.', true);
    }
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

  type ReadState<T> = { available: boolean; partial: boolean; value: T };
  type SystemSnapshotState = {
    audit: ReadState<AuditEventsReadResult['events']>;
    attachments: ReadState<Awaited<ReturnType<MessageRepository['listAttachmentActivity']>>>;
    terminalAttachments: ReadState<Awaited<ReturnType<MessageRepository['listTerminalAttachmentErrors']>>>;
  };
  const systemSnapshot = createSingleFlightRead<SystemSnapshotState>({
    createState: () => ({
      audit: { available: false, partial: true, value: [] },
      attachments: { available: false, partial: false, value: [] },
      terminalAttachments: { available: false, partial: false, value: [] },
    }),
    timeoutMs: 5000,
    start: async (state) => {
      const updateAudit = (result: AuditEventsReadResult) => {
        state.audit = { available: result.available, partial: result.partial, value: result.events };
      };
      const auditRead = options.audit?.listEvents
        ? options.audit.listEvents(500, updateAudit).then(updateAudit, () => updateAudit({ events: [], available: false, partial: true }))
        : Promise.resolve(updateAudit({ events: [], available: false, partial: true }));
      const attachmentRead = messages.listAttachmentActivity(100).then((value) => {
        state.attachments = { available: true, partial: false, value };
      }, () => { state.attachments = { available: false, partial: false, value: [] }; });
      const terminalRead = messages.listTerminalAttachmentErrors(100, conversationSettings.attachmentAutoAttemptLimit).then((value) => {
        state.terminalAttachments = { available: true, partial: false, value };
      }, () => { state.terminalAttachments = { available: false, partial: false, value: [] }; });
      await Promise.all([auditRead, attachmentRead, terminalRead]);
    },
    drain: async () => {
      await Promise.all([messages.waitForReadDrain(), options.audit?.waitForReadDrain?.()]);
    },
  });

  const facade: DesktopServiceFacade = {
    dispatch: (request, signal) => {
      if (closing) return Promise.resolve(failure(request.requestId, 'SERVICE_CLOSING', 'Service is closing.'));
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
      if (closing) return false;
      return attachmentOpenService?.open(attachmentId, { senderId }) ?? false;
    },
    async openStoredAttachmentsFolder(key) {
      if (closing) return false;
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
      if (closing) return false;
      return await track(() => attachmentService.downloadManually(key, attachmentId),
        { operation: 'attachment', identity: { accountId: key.accountId } });
    },
    async handleLineMedia(target, signal) {
      const serve = (source: import('./line-media.js').LineMediaSource | null) => lineMedia.handle(source, signal);
      if (target.type === 'sticon') {
        const stored = await options.pool.query<{ raw: unknown; text_content: string | null }>(
          `SELECT text_content,${boundedSticonRawSql()} raw
           FROM messages WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3 AND message_id=$4`,
          [target.accountId, target.chatType, target.chatId, target.messageId]);
        const raw = stored.rows[0]?.raw;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return serve(null);
        const rawRecord = raw as Record<string, unknown>;
        const range = projectSticons(rawRecord, stored.rows[0]?.text_content ?? null)[target.index];
        if (!range) return serve(null);
        return serve(lineMedia.sticonSource(range.resource.productId, range.resource.sticonId, range.resource.animated));
      }
      if (target.type === 'reaction') {
        // Paid reaction icon: only when the stored native row really holds that reaction; same sticon source and disk cache.
        const stored = await options.pool.query<{ row: unknown }>(
          `SELECT raw #> '{native,row}' AS row FROM messages WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3 AND message_id=$4`,
          [target.accountId, target.chatType, target.chatId, target.messageId]);
        const present = nativeReactions({ native: { row: stored.rows[0]?.row } })
          .some((group) => group.kind === 'PAID' && group.productId === target.productId && group.emojiId === target.emojiId);
        return serve(present ? lineMedia.sticonSource(target.productId, target.emojiId, false) : null);
      }
      if (target.type === 'sticker') {
        const stored = await options.pool.query<{ kind: string; raw: unknown }>(
          'SELECT kind,raw FROM messages WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3 AND message_id=$4',
          [target.accountId, target.chatType, target.chatId, target.messageId]);
        const row = stored.rows[0];
        // A recalled sticker is displayed from its preserved pre-recall envelope (raw.recall.original).
        const rawRecord = typeof row?.raw === 'object' && row.raw !== null ? row.raw as { recall?: { original?: unknown } } : null;
        const sticker = (row?.kind === 'sticker' ? parseLineStickerDescriptor(row.raw) : null)
          ?? (rawRecord?.recall?.original ? parseLineStickerDescriptor({ native: rawRecord.recall.original }) : null);
        if (!sticker) return serve(null);
        return serve(lineMedia.stickerSource(sticker.stickerId, sticker.animated));
      }
      if (target.type === 'attachment') {
        const item = await messages.getAttachment(target.attachmentId);
        if (!item || item.accountId !== target.accountId || item.chatType !== target.chatType || item.chatId !== target.chatId
          || item.kind !== 'image') return serve(null);
        // A not-ready image gets its preview file from the preview service, or nothing when it has none.
        return serve(lineMedia.attachmentSource(target.attachmentId, target));
      }
      if (target.type === 'albumPhoto') return serve(lineMedia.albumPhotoSource(target.albumId, target.photoId, target));
      if (target.type === 'profilePicture') return serve(lineMedia.avatarSource(target.picturePath));
      let result: { rows: Array<{ picture_path: string | null }> };
      if (target.type === 'account') {
        result = await options.pool.query('SELECT picture_path FROM line_accounts WHERE account_id=$1 AND own_mid IS NOT NULL', [target.accountId]);
      } else if (target.type === 'conversation') {
        result = await options.pool.query(`SELECT ${CONVERSATION_PICTURE_SQL} picture_path FROM conversations c JOIN line_accounts la ON la.account_id=c.account_id ${PEER_CONTACT_JOIN} WHERE c.account_id=$1 AND c.chat_type=$2 AND c.chat_id=$3`,
          [target.accountId, target.chatType, target.chatId]);
      } else {
        result = await options.pool.query(`SELECT ${senderPictureSql({ m: 'm', la: 'la', c: 'c', cm: 'cm', senderContact: 'sender_contact', peerContact: 'peer_contact' })} picture_path
          FROM (SELECT $2::text chat_type,$4::text sender_id) m JOIN line_accounts la ON la.account_id=$1
          JOIN conversations c ON c.account_id=$1 AND c.chat_type=$2 AND c.chat_id=$3
          LEFT JOIN conversation_members cm ON cm.account_id=$1 AND cm.chat_type=$2 AND cm.chat_id=$3 AND cm.member_id=$4
          LEFT JOIN line_contacts sender_contact ON sender_contact.account_id=$1 AND sender_contact.mid=$4
          LEFT JOIN line_contacts peer_contact ON peer_contact.account_id=$1 AND c.chat_type='direct' AND peer_contact.mid=c.chat_id`,
          [target.accountId, target.chatType, target.chatId, target.memberId]);
      }
      const picturePath = result.rows[0]?.picture_path;
      return serve(picturePath ? lineMedia.avatarSource(picturePath) : null);
    },
    async listMessages(key, cursor, limit, exactMessageId) {
      const page = exactMessageId
        ? { messages: [await messages.getMessage(key, exactMessageId)].filter((item): item is NonNullable<typeof item> => item !== null), nextCursor: null }
        : await messages.listMessages(key, cursor, limit);
      // External-monitor accounts mirror LINE's own unread count; opening a chat here must not clear it.
      if (cursor === null && !exactMessageId && (await accounts.resolveCapabilities(key.accountId))?.connectionMode !== 'EXTERNAL_MONITOR') {
        await messages.markConversationRead(key);
      }
      const sticonRows = page.messages.length ? await options.pool.query<{ message_id: string; raw: unknown; text_content: string | null }>(
        `SELECT message_id,text_content,${boundedSticonRawSql()} raw
         FROM messages WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3 AND message_id=ANY($4::text[]) LIMIT 100`,
          [key.accountId, key.chatType, key.chatId, page.messages.slice(0, 100).map((item) => item.messageId)]) : { rows: [] };
      const sticonsById = new Map(sticonRows.rows.map((row) => {
        const raw = row.raw && typeof row.raw === 'object' && !Array.isArray(row.raw) ? row.raw as Record<string, unknown> : {};
        return [row.message_id, projectSticons(raw, row.text_content)] as const;
      }));
      const details = page.messages.length ? await options.pool.query<{
        message_id: string; reply_to_message_id: string | null; sender_id: string; own_mid: string | null; is_own: boolean;
        resolved_sender_name: string | null;
        reply_message_id: string | null; reply_sender_id: string | null; reply_own_mid: string | null; reply_is_own: boolean;
        reply_sender_name: string | null; reply_sender_picture_path: string | null; reply_conversation_picture_path: string | null;
        reply_account_picture_path: string | null;
        reply_text: string | null; reply_kind: string | null;
        sender_picture_path: string | null; account_picture_path: string | null;
        attachments: Array<{ id: string; kind: 'image' | 'video' | 'audio' | 'file'; name: string; mimeType: string | null; sizeBytes: number | null; status: string; canRetryManually: boolean; blockReason?: string | null; previewKind?: string | null }>;
      }>(`SELECT m.message_id,m.reply_to_message_id,m.sender_id,la.own_mid,
          ${ownMessageSql('m', 'la')} AS is_own,
          ${SENDER_NAME_SQL} resolved_sender_name,
          rd.message_id reply_message_id,rd.sender_id reply_sender_id,rd.own_mid reply_own_mid,rd.is_own reply_is_own,
          rd.sender_name reply_sender_name,rd.sender_picture_path reply_sender_picture_path,
          rd.conversation_picture_path reply_conversation_picture_path,
          rd.account_picture_path reply_account_picture_path,rd.text_content reply_text,rd.kind reply_kind,
          ${SENDER_PICTURE_SQL} sender_picture_path,la.picture_path account_picture_path,
          COALESCE(jsonb_agg(jsonb_build_object('id',a.attachment_id,'kind',a.kind,'name',COALESCE(NULLIF(BTRIM(a.name), ''), ''),
            'mimeType',COALESCE(a.mime_type,'application/octet-stream'),'sizeBytes',COALESCE(a.size_bytes,0),
            'status',CASE WHEN a.status <> 'ready' AND m.occurred_at < now() - interval '7 days'
                AND EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id
                  AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR') THEN 'expired'
              WHEN a.status='failed' AND a.retry_count < $5 AND a.retry_after IS DISTINCT FROM 'infinity'::timestamptz
                AND NOT EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id
                  AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR') THEN 'queued' ELSE a.status END,
            'blockReason',CASE WHEN a.status='queued' AND a.error = ANY($6::text[]) THEN a.error END,
            'previewKind',CASE WHEN a.status <> 'ready' AND a.kind = 'image' THEN (SELECT s.source_kind FROM external_attachment_sources s
                WHERE s.attachment_id = a.attachment_id AND s.source_status = 'thumb_ready' AND s.thumbnail_relative_path IS NOT NULL
                  AND s.source_kind IN ('original_preview','thumbnail')) END,
            'canRetryManually',(la.status='connected' AND (m.occurred_at >= now() - interval '7 days' OR NOT EXISTS (SELECT 1 FROM message_source_provenance p
                WHERE p.account_id=a.account_id AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR'))
              AND (a.status='expired' OR (a.status='failed' AND (a.retry_count >= $5 OR a.retry_after='infinity'::timestamptz
                OR EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id
                  AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR')))
                OR (a.status='queued' AND EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id
                  AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR'))))
              OR (a.status IN ('queued','failed') AND a.kind IN ('image','file') AND a.chat_type IN ('direct','group','room')
             AND m.occurred_at >= now() - interval '7 days' AND EXISTS (SELECT 1 FROM message_source_provenance p
               WHERE p.account_id=a.account_id AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR'))))
            FILTER (WHERE a.attachment_id IS NOT NULL),'[]'::jsonb) attachments
        FROM messages m JOIN line_accounts la ON la.account_id=m.account_id
        JOIN conversations c ON c.account_id=m.account_id AND c.chat_type=m.chat_type AND c.chat_id=m.chat_id
        LEFT JOIN conversation_members cm ON cm.account_id=m.account_id AND cm.chat_type=m.chat_type
          AND cm.chat_id=m.chat_id AND cm.member_id=m.sender_id
        ${SENDER_CONTACT_JOIN}
        ${PEER_CONTACT_JOIN}
        LEFT JOIN LATERAL (
          SELECT qm.message_id,qm.sender_id,qla.own_mid,${ownMessageSql('qm', 'qla')} AS is_own,${REPLY_SENDER_NAME_SQL} sender_name,
            ${REPLY_SENDER_PICTURE_SQL} sender_picture_path,${conversationPictureSql({ c: 'qc', la: 'qla', peerContact: 'quoted_peer_contact' })} conversation_picture_path,
            qla.picture_path account_picture_path,qm.text_content,qm.kind
          FROM messages qm
          JOIN line_accounts qla ON qla.account_id=qm.account_id
          JOIN conversations qc ON qc.account_id=qm.account_id AND qc.chat_type=qm.chat_type AND qc.chat_id=qm.chat_id
          LEFT JOIN conversation_members qcm ON qcm.account_id=qm.account_id AND qcm.chat_type=qm.chat_type
            AND qcm.chat_id=qm.chat_id AND qcm.member_id=qm.sender_id
          LEFT JOIN line_contacts quoted_sender_contact ON quoted_sender_contact.account_id=qm.account_id AND quoted_sender_contact.mid=qm.sender_id
          LEFT JOIN line_contacts quoted_peer_contact ON quoted_peer_contact.account_id=qc.account_id
            AND qc.chat_type='direct' AND quoted_peer_contact.mid=qc.chat_id
          WHERE qm.account_id=m.account_id AND qm.chat_type=m.chat_type AND qm.chat_id=m.chat_id
            AND qm.message_id=m.reply_to_message_id
          LIMIT 1
        ) rd ON true
        LEFT JOIN attachments a ON a.account_id=m.account_id AND a.chat_type=m.chat_type AND a.chat_id=m.chat_id AND a.message_id=m.message_id
        WHERE m.account_id=$1 AND m.chat_type=$2 AND m.chat_id=$3 AND m.message_id=ANY($4::text[])
        GROUP BY m.message_id,m.reply_to_message_id,m.sender_id,m.chat_type,cm.picture_path,la.picture_path,c.picture_path,
          sender_contact.picture_path,peer_contact.picture_path,
          rd.message_id,rd.sender_id,rd.own_mid,rd.sender_name,rd.sender_picture_path,rd.conversation_picture_path,rd.account_picture_path,rd.text_content,rd.kind,
          ${ownMessageSql('m', 'la')},rd.is_own,
          ${NAME_RESOLUTION_GROUP_COLUMNS}`,
      [key.accountId, key.chatType, key.chatId, page.messages.map((item) => item.messageId), conversationSettings.attachmentAutoAttemptLimit, [...ATTACHMENT_BLOCK_REASONS]]) : { rows: [] };
      const byId = new Map(details.rows.map((row) => [row.message_id, row]));
      const agentStatuses = new Map<string, { jobId: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'; revision: string }>();
      if (page.messages.length) {
        try {
          const jobs = await options.pool.query<{ job_id: string; source_message_id: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'; revision: string }>(
            `SELECT DISTINCT ON (source_message_id) job_id, source_message_id, status, ((extract(epoch FROM updated_at) * 1000000)::numeric(20,0))::text AS revision FROM agent_jobs WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3
             AND source_type='line' AND source_message_id=ANY($4::text[]) ORDER BY source_message_id,(retry_of_job_id IS NOT NULL) DESC,updated_at DESC`,
            [key.accountId, key.chatType, key.chatId, page.messages.map((item) => item.messageId)]);
          for (const job of jobs.rows) agentStatuses.set(job.source_message_id, { jobId: job.job_id, status: job.status, revision: job.revision });
          for (const job of await monitorAliasedStatuses(key,page.messages.map((item)=>item.messageId))) {
            agentStatuses.set(job.messageId,{jobId:job.jobId,status:job.status,revision:job.revision});
          }
        } catch { /* Agent projection is optional; message detail must remain available. */ }
      }
      const timeline: TimelineMessage[] = page.messages.map((item) => { const detail = byId.get(item.messageId);
        const outbound = detail?.is_own === true;
        // Display-only original recovered from the stored pre-recall envelope; never written back to `content`.
        const recalledBridge = item.recallOriginal ? bridgeNativeEnvelope(item.recallOriginal) : null;
        const recalledText = item.recallOriginal ? nativeMessageText(item.recallOriginal) : null;
        const recalledSticker = item.recallOriginal && recalledBridge?.kind === 'sticker' ? parseLineStickerDescriptor({ native: item.recallOriginal }) : null;
        const { sourceDeleted: _sourceDeleted, recallOriginal: _recallOriginal, reactions: itemReactions, ...visible } = item;
        return ({ ...visible, text: item.text?.trim() || !recalledText ? item.text : recalledText, sticonRanges: (sticonsById.get(item.messageId) ?? []).map(({ start, end, resource }) => ({ ...resource, start, end })), senderName: detail?.resolved_sender_name ?? item.senderId,
        kind: item.kind, sticker: item.sticker ?? recalledSticker,
        agentJobStatus: agentStatuses.get(item.messageId)?.status ?? null,
        agentJobId: agentStatuses.get(item.messageId)?.jobId ?? null,
        agentJobRevision: agentStatuses.get(item.messageId)?.revision ?? null,
        senderAvatarAvailable: outbound ? Boolean(detail?.account_picture_path) : Boolean(detail?.sender_picture_path),
        replyTo: detail?.reply_message_id ? (() => {
          const replyOutbound = detail.reply_is_own === true;
          const textPreview = detail.reply_text?.trim();
          const previewCharacters = textPreview ? Array.from(textPreview) : [];
          return { messageId: detail.reply_message_id, senderId: detail.reply_sender_id!,
            senderName: detail.reply_sender_name ?? detail.reply_sender_id!, direction: replyOutbound ? 'outbound' as const : 'inbound' as const,
            senderAvatarAvailable: replyOutbound ? Boolean(detail.reply_account_picture_path)
              : key.chatType === 'direct' ? Boolean(detail.reply_conversation_picture_path) : Boolean(detail.reply_sender_picture_path),
            preview: textPreview ? (previewCharacters.length > 80 ? `${previewCharacters.slice(0, 79).join('')}…` : textPreview) : kindPreview(detail.reply_kind) ?? '訊息內容',
            ...(!textPreview ? { display: { kind: (['sticker', 'image', 'video', 'audio', 'file', 'contact', 'location'].includes(detail.reply_kind ?? '') ? detail.reply_kind : 'message') as import('@line-agent/contracts').GeneratedPreview['kind'] } } : {}) };
        })() : null,
        direction: outbound ? 'outbound' : 'inbound', replyToMessageId: detail?.reply_to_message_id ?? null,
        deleted: item.content?.type === 'unsent' || item.sourceDeleted, deletedAtSource: item.sourceDeleted,
        ...(outbound && (item.readCount ?? 0) > 0 ? { readCount: Math.min(item.readCount!, MESSAGE_READER_LIMIT) } : {}),
        ...(itemReactions && itemReactions.length > 0 ? { reactions: itemReactions.slice(0, 20).map((group) => ({ kind: group.kind,
          ...(group.productId ? { productId: group.productId } : {}), ...(group.emojiId ? { emojiId: group.emojiId } : {}),
          count: Math.min(group.count, 10000), reactorNames: group.reactorNames.slice(0, 50).map((name) => name.slice(0, 100)),
          ...(group.own ? { own: true } : {}) })) } : {}),
        recalledContent: recalledBridge?.content?.type === 'unsent' ? null : recalledBridge?.content ?? null,
        recalledKind: recalledBridge?.kind ?? null, recalledText,
        edited: item.edited ? { editedAt: item.edited.editedAt, versions: item.edited.versions.slice(0, 20).map((version) => ({ text: version.text.slice(0, 4000), until: version.until })) } : null,
        attachments: (detail?.attachments ?? []).map((attachment) => ({ id: attachment.id, kind: attachment.kind, name: attachment.name,
          mimeType: attachment.mimeType ?? 'application/octet-stream', sizeBytes: Number(attachment.sizeBytes ?? 0), status: attachment.status,
          canRetryManually: attachment.canRetryManually,
          ...(attachment.previewKind === 'original_preview' || attachment.previewKind === 'thumbnail' ? { previewKind: attachment.previewKind } : {}),
          ...(isAttachmentBlockReason(attachment.blockReason) ? { blockReason: attachment.blockReason } : {}) })) }); });
      return { messages: timeline, olderCursor: page.nextCursor };
    },
    async listChatNotes(key, cursor) { return chatResources.listNotes(key, cursor); },
    async getChatNote(key, postId) { return chatResources.getNote(key, postId); },
    async listChatAlbums(key, cursor, refresh) { return chatResources.listAlbums(key, cursor, undefined, 'modal', undefined, refresh); },
    async listChatAlbumPhotos(key, albumId, cursor, refresh) { return chatResources.listAlbumPhotos(key, albumId, cursor, undefined, refresh); },
    async downloadChatAlbumPhoto(key, albumId, photoId, oid, prefix) { return chatResources.downloadAlbumPhoto(key, albumId, photoId, oid, prefix); },
    async openChatAlbum(key, albumId, signal) { return chatResources.openAlbum(key, albumId, signal); },
    async openReadableChatAlbumFolder(key, albumId, signal) { return chatResources.openReadableAlbumFolder(key, albumId, signal); },
    async listAttachmentStates(key, attachmentIds) {
      return messages.listAttachmentStates(key, attachmentIds, conversationSettings.attachmentAutoAttemptLimit);
    },
    async listStoredAttachments(key, cursor, limit, senderId) {
      return attachmentStorage.listStoredAttachments(key, cursor, limit, senderId ?? null);
    },
    async listStoredAttachmentSenders(key) {
      return { senders: await attachmentStorage.listStoredAttachmentSenders(key) };
    },
    async listAgentStatuses(key, messageIds) {
      if (!isWritableChatType(key.chatType)) return [];
      const rows = await agents.listLineJobStatus({ ...key, chatType: key.chatType }, messageIds);
      const statuses=rows.filter((row): row is typeof row & { sourceMessageId: string } => row.sourceMessageId !== null)
        .map((row) => ({ messageId: row.sourceMessageId, jobId: row.jobId, status: row.status, revision: row.revision }));
      return [...statuses,...await monitorAliasedStatuses(key,messageIds)];
    },
    async listWorkRecords() {
      const result = await options.pool.query<{ work_record_id: string; title: string; status: WorkRecord['status']; account_id: string; chat_type: WorkRecord['key']['chatType']; chat_id: string; updated_at: Date }>(
        "SELECT work_record_id,title,'todo'::text AS status,account_id,chat_type,chat_id,updated_at FROM work_records WHERE account_id IS NOT NULL ORDER BY updated_at DESC LIMIT 100");
      return result.rows.map((row) => ({ id: row.work_record_id, title: row.title, status: row.status,
        key: { accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id }, messageIds: [], attachmentIds: [], updatedAt: row.updated_at.toISOString() }));
    },
    async listFriends(accountId) {
      // LINE ContactStatus 1 = FRIEND. Name rule matches the chat list: nickname, then profile name (then the stored chat title).
      const result = await options.pool.query<{ mid: string; name: string; avatar_available: boolean; has_conversation: boolean }>(
        `SELECT lc.mid, COALESCE(NULLIF(lc.nickname, ''), NULLIF(lc.display_name, ''), NULLIF(c.title, ''), '') AS name,
           (COALESCE(lc.picture_path, '') <> '') AS avatar_available, (c.chat_id IS NOT NULL) AS has_conversation
         FROM line_contacts lc
         LEFT JOIN conversations c ON c.account_id = lc.account_id AND c.chat_type = 'direct' AND c.chat_id = lc.mid
         WHERE lc.account_id = $1 AND lc.native_status = 1
         ORDER BY name, lc.mid LIMIT ${FRIEND_LIST_LIMIT}`, [accountId]);
      return result.rows.map((row) => ({ mid: row.mid, name: row.name, avatarAvailable: row.avatar_available, hasConversation: row.has_conversation }));
    },
    async listConversationMembers(key) {
      return { members: await messages.listConversationMembers(key) };
    },
    async listMessageReaders(key, messageId) {
      return { readers: await messages.listMessageReaders(key, messageId, { limit: MESSAGE_READER_LIMIT }) };
    },
    async listSystemActivity() {
      const state = await systemSnapshot();
      return systemActivityResult(state.audit, state.attachments);
    },
    async listSystemErrors() {
      const state = await systemSnapshot();
      return systemErrorsResult({ ...state.audit, events: state.audit.value }, state.terminalAttachments);
    },
    async controlState() {
      const state = await accounts.getControlState();
      const pending = await options.pool.query<{ count: string }>("SELECT count(*) FROM agent_deliveries WHERE status IN ('pending','sending')");
      return { activeAccountId: state.activeAccountId, epoch: state.controlEpoch, pendingOutbound: Number(pending.rows[0]?.count ?? 0) };
    },
    async isIdle() {
      const busy = await options.pool.query<{ jobs: boolean; deliveries: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM agent_jobs WHERE status IN ('queued','running')) AS jobs, EXISTS (SELECT 1 FROM agent_deliveries WHERE status IN ('pending','sending')) AS deliveries");
      const row = busy.rows[0];
      // A missing row is not proof of idle: report the unknown state as busy without a reason.
      if (!row) return { idle: false, reason: null };
      if (row.jobs) return { idle: false, reason: 'agent_jobs' };
      if (row.deliveries) return { idle: false, reason: 'deliveries' };
      if (agentLineSend.hasPending()) return { idle: false, reason: 'line_send' };
      return { idle: true, reason: null };
    },
    shutdown() {
      closing = true;
      clearInterval(monitorDispatchTimer);
      clearInterval(todoPurgeTimer);
      clearMonitorRetry();
      manualMediaAdmission.shutdown();
      return shutdownPromise ??= (async () => {
        const errors: unknown[] = [];
        // First: the embedder ends, so no save or search of a memory waits for it while AgentService stops.
        await disposeMemoryEmbedder().catch((error: unknown) => { errors.push(error); });
        externalImportOwner?.abort.abort();
        identityReadAbort?.abort();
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
        // Invoke every owner before awaiting any of them so admission remains closed.
        const owners = Promise.allSettled([
          () => lineService.shutdownIngress(), () => permissionCommands.close(), () => options.agent.shutdown(),
          () => options.workers.shutdown(), stopAgentService,
          stopDelivery, stopLineSend, stopAttachmentService, stopAttachmentStorageService, stopMcpHttpServer, stopMcpService, stopDownloadBridge,
        ].map((cleanup) => Promise.resolve().then(cleanup)));
        while (inFlight.size) await Promise.allSettled([...inFlight]);

        collect(await owners);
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
  // The other account sources are checked in the background, one at a time. The start is late, so the check does not compete with the startup
  // work, and its snapshot publish does not use the first publish slot of the coalescing publisher.
  if (accountSourceService) {
    const sourceService = accountSourceService;
    const refreshTimer = setTimeout(() => { if (!closing) void sourceService.refreshAll().catch(() => undefined); }, 5_000);
    refreshTimer.unref?.();
    startupCleanup.add(() => clearTimeout(refreshTimer));
  }
  await options.beforeMcpListen?.();
  await mcpHttpServer.start();
  // The restart gate: pending-turn recovery, the restart settle, the Session recovery. After the last step succeeded it opens the job claims
  // and the judges and reclaims the queued jobs. A failed step is retried in the background (the start-up goes on; no job runs meanwhile).
  await restartGate.run();
  // P5 D27: every 30 s the blocked sources are probed and the exhausted pending turns replay; every 300 s all sources are refreshed.
  // The loop starts after the recovery above, so its first tick comes 30 s later.
  failoverProbe = new ProviderFailoverProbe({
    enabled: () => failoverRouting.enabled(),
    isClosing: () => closing,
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
      if (closing || !admin?.own_mid) return;
      await downloadBridge?.startAtAppStart({ accountId: admin.account_id, adminMid: admin.own_mid });
    }, { operation: 'external_monitor', identity: { background: true }, reportFailure: false })
      .catch(() => console.warn('[download-bridge] startup resume failed'));
  }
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
