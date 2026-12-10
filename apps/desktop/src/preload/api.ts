import {
  AgentPermissionsViewSchema,
  AgentApprovalDecisionSchema,
  AgentSchedulePreviewNewMessagesInputSchema,
  PendingAgentApprovalSchema,
  type DownloadBridgeIntervals,
  type JevSettingsStatus,
  type AgentTaskDetail,
  type AgentTaskListFilter,
  type AgentTaskListResult,
  type Todo,
  type TodoAddFromAdminInput,
  type TodoListFilter,
  type TodoJudgeSettings,
  type TodoPage,
  type TodoSettableStatus,
  type AgentResidentLimits,
  type OutgoingMention,
  type AgentApprovalDecision,
  type AgentExtensionTools,
  type AgentExtensionsState,
  type AgentMcpImportListing,
  type AgentMcpServerChat,
  type AgentMcpServerInput,
  type AgentSchedule,
  type AgentScheduleCreateInput,
  type AgentSchedulePreviewNewMessagesInput,
  type AgentSchedulePreviewNewMessagesOutput,
  type AgentScheduleRun,
  type AgentScheduleTargetOption,
  type AgentScheduleUpdatePatch,
  type PendingAgentApproval,
  type AgentPermissionsView,
  AgentPermissionDefaultsViewSchema,
  type AgentPermissionDefaultsView,
  type SetAgentFolderLinkInput,
  type ProjectFolderBindInput,
  type ProjectFolderChatInput,
  type ProjectFolderUnbindInput,
  type SetAgentPermissionInput,
  type SetAgentGroupAdminInput,
  type SetAgentPermissionDefaultInput,
  type AgentExecutionPolicy,
  type AgentToolAllowlistEntry,
  type SetAgentExecutionPolicyInput,
  AppSnapshotSchema,
  type LineTransportKind,
  ChatResourceNoteSchema,
  ChatResourceAlbumSchema,
  ChatResourcePhotoSchema,
  AutoResponderSettingsSchema,
  IpcEventSchema,
  IpcResultSchema,
  McpServerStatusSchema,
  McpLocalClientKindSchema,
  McpLocalClientStatusSchema,
  McpToolOutputUnionSchema,
  MessageSearchResultSchema,
  type AgentJobSearchQuery,
  type AgentJobSummary,
  type AgentAttachmentUpload,
  type AgentEvent,
  type AgentPersona,
  type AgentCliProvider,
  type AgentProvider,
  type AppSnapshot,
  type AlbumFailureContextDto,
  type AutoResponderRule,
  type AutoResponderSettings,
  type ConversationKey,
  type StoredAttachmentPage,
  type StoredAttachmentSenders,
  type ChatExtraFolderStatus,
  type ChatExtraFolderResult,
  type TalkConversationKey,
  type WritableConversationKey,
  type IpcEvent,
  type IpcRequest,
  type IpcResult,
  type McpServerStatus,
  type McpLocalClientKind,
  type McpLocalClientStatus,
  type McpToolInputUnion,
  type McpToolName,
  type McpToolOutputUnion,
  type MessageSearchResult,
  type MessageSearchScope,
  type ChatResourceNote,
  type ChatResourceAlbum,
  type ChatResourcePhoto,
} from '@line-agent/contracts';
import { ConversationMembersSchema, FriendListSchema, MessageReadersSchema, AttachmentStateListSchema, ControlStateSchema, DesktopReadResultSchema, MessagePageSchema, SystemActivityResultSchema, SystemErrorsResultSchema, WorkRecordSchema } from '../desktop-protocol.js';
import { StoredAttachmentPageSchema, StoredAttachmentSendersSchema } from '@line-agent/contracts';
import { DatabaseSetupResultSchema, SETUP_PROGRESS_CHANNEL, SetupProgressEventSchema, type DatabaseConnectionInput, type DatabaseSetupStatus,
  type EmbeddedConnectionInfo, type SetupProgressEvent } from '../setup-protocol.js';
import type { FriendRow, MessagePage, MessageReader, WorkRecord } from '../main/service-facade.js';
import { LocaleSnapshotSchema, type LocalePreference, type LocaleSnapshot } from '../locale.js';
import { AUTO_START_CHANNEL, AutoStartStateSchema, type AutoStartRequest, type AutoStartState } from '../auto-start-protocol.js';
import { UPDATE_CHECK_CHANNEL, UPDATE_CHECK_STATE_CHANNEL, UpdateCheckStateSchema, type UpdateCheckRequest, type UpdateCheckState } from '../update-check-protocol.js';

import { ENVIRONMENT_CHECK_CHANGED_CHANNEL, ENVIRONMENT_CHECK_CHANNEL, EnvironmentCheckResultSchema, EnvironmentInstallResultSchema,
  type EnvironmentCheckResult, type EnvironmentInstallResult, type EnvironmentItemId } from '../environment-check-protocol.js';

export type DesktopApi = {
  /** Environment check (Settings → 系統). Optional so older test doubles stay valid. */
  getEnvironmentCheck?(): Promise<EnvironmentCheckResult>;
  installEnvironmentItem?(id: EnvironmentItemId): Promise<EnvironmentInstallResult>;
  onEnvironmentCheckChanged?(callback: () => void): () => void;
  reportRendererFailure?(): Promise<IpcResult>;
  getLocale(): Promise<LocaleSnapshot>;
  setLocale(preference: LocalePreference): Promise<LocaleSnapshot>;
  /** Start at Windows login (Settings > System). A set updates the login item at once. */
  getAutoStart?(): Promise<AutoStartState>;
  setAutoStart?(enabled: boolean): Promise<AutoStartState>;
  /** Update check against the public repository (Settings → About). Optional so older test doubles stay valid. */
  getUpdateCheckState?(): Promise<UpdateCheckState>;
  setUpdateCheckEnabled?(enabled: boolean): Promise<UpdateCheckState>;
  setUpdateAutoInstall?(autoInstall: boolean): Promise<UpdateCheckState>;
  checkForUpdateNow?(): Promise<UpdateCheckState>;
  openUpdateReleasePage?(): Promise<UpdateCheckState>;
  openInstalledUpdateDetails?(): Promise<UpdateCheckState>;
  ignoreUpdateVersion?(version: string): Promise<UpdateCheckState>;
  installUpdate?(): Promise<UpdateCheckState>;
  onUpdateCheckState?(callback: (state: UpdateCheckState) => void): () => void;
  getSnapshot(): Promise<AppSnapshot>;
  listMessages(key: ConversationKey, cursor: string | null, limit?: number, messageId?: string): Promise<MessagePage>;
  listChatNotes(key: ConversationKey, cursor: string | null, requestId?: string): Promise<{ notes: ChatResourceNote[]; nextCursor: string | null }>;
  getChatNote(key: ConversationKey, postId: string, requestId?: string): Promise<ChatResourceNote>;
  listChatAlbums(key: ConversationKey, cursor: string | null, requestId?: string, refresh?: boolean): Promise<{ albums: ChatResourceAlbum[]; nextCursor: string | null }>;
  listChatAlbumPhotos(key: ConversationKey, albumId: string, cursor: string | null, requestId?: string, refresh?: boolean): Promise<{ photos: ChatResourcePhoto[]; nextCursor: string | null }>;
  downloadChatAlbumPhoto(key: ConversationKey, albumId: string, photoId: string, oid: string, prefix: 'album/a' | 'album/v', requestId?: string): Promise<{ albumId: string; photoId: string; sizeBytes: number }>;
  openChatAlbum(key: ConversationKey, albumId: string, requestId?: string): Promise<{ albumId: string; savedCount: number; failedCount: number; totalCount: number;
    byteCount: number; complete: boolean; failureCodes: string[]; errorCode: string | null; failureContext?: AlbumFailureContextDto }>;
  openReadableChatAlbumFolder(key: ConversationKey, albumId: string, requestId?: string): Promise<{ albumId: string; exportedCount: number; failedCount: number; totalCount: number; complete: boolean; failureCodes: string[]; folderName: string; opened: boolean }>;
  cancelChatResourceRequest(targetRequestId: string): Promise<boolean>;
  listAttachmentStates(key: ConversationKey, attachmentIds: readonly string[]): Promise<ReturnType<typeof AttachmentStateListSchema.parse>>;
  listStoredAttachments(key: ConversationKey, cursor: string | null, limit?: number, senderId?: string | null): Promise<StoredAttachmentPage>;
  listStoredAttachmentSenders(key: ConversationKey): Promise<StoredAttachmentSenders>;
  listAgentStatuses(key: ConversationKey, messageIds: readonly string[]): Promise<Array<{ messageId: string; jobId: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'; revision: string }>>;
  listWorkRecords(): Promise<WorkRecord[]>;
  listFriends(accountId: string): Promise<FriendRow[]>;
  listMessageReaders(key: ConversationKey, messageId: string): Promise<{ readers: MessageReader[] }>;
  /** Members of a group or room with resolved names, for the @ mention list. Optional so that older test doubles stay valid. */
  listConversationMembers?(key: ConversationKey): Promise<{ members: Array<{ mid: string; name: string }> }>;
  listSystemActivity(): Promise<ReturnType<typeof SystemActivityResultSchema.parse>>;
  listSystemErrors(): Promise<ReturnType<typeof SystemErrorsResultSchema.parse>>;
  getControlState(): Promise<{ activeAccountId: string | null; epoch: number; pendingOutbound: number }>;
  getJobEvents(key: WritableConversationKey,jobId: string): Promise<AgentEvent[]>;
  searchMessages(query: { key?: ConversationKey; accountId?: string; scope?: MessageSearchScope; senderId?: string; text?: string; limit: number }): Promise<MessageSearchResult[]>;
  searchAgentJobs(query: AgentJobSearchQuery): Promise<{ jobs: AgentJobSummary[]; nextCursor: NonNullable<AgentJobSearchQuery['cursor']> | null }>;
  sendText(key: WritableConversationKey, text: string, mentions?: readonly OutgoingMention[]): Promise<IpcResult>;
  replyText(key: WritableConversationKey,replyToMessageId: string, text: string, mentions?: readonly OutgoingMention[]): Promise<IpcResult>;
  /** A manual reaction on one message. `UNDO` removes the own reaction. */
  reactMessage?(key: TalkConversationKey, messageId: string, reaction: 'NICE' | 'AMAZING' | 'FUN' | 'LOVE' | 'SAD' | 'OMG' | 'UNDO'): Promise<IpcResult>;
  /** Add the sender of a chat as a LINE friend. Main chooses the basis. The result carries `status` and the real `error` code. */
  addFriendFromChat?(key: ConversationKey, targetMid: string): Promise<IpcResult>;
  /** Read the contact relation of a group or room member and whether the add-friend button shows. Main decides; the result carries `relation` and `addable`. */
  readChatMemberCard?(key: ConversationKey, targetMid: string): Promise<IpcResult>;
  setLineAddFriendBasis?(enabled: boolean): Promise<IpcResult>;
  sendManualMedia?(key: WritableConversationKey,files: AgentAttachmentUpload[]): Promise<IpcResult>;
  unsendMessage(key: ConversationKey, messageId: string): Promise<IpcResult>;
  getManualUnsendWindow(): Promise<'1h' | '7d'>;
  setManualUnsendWindow(window: '1h' | '7d'): Promise<'1h' | '7d'>;
  getLineLegyEncrypted(): Promise<boolean>;
  setLineLegyEncrypted(enabled: boolean): Promise<boolean>;
  getLineSquareReceive(): Promise<boolean>;
  setLineSquareReceive(enabled: boolean): Promise<boolean>;
  /** Limits of the resident Claude processes (Settings > System). A save applies at once. */
  getAgentResidentLimits(): Promise<AgentResidentLimits>;
  setAgentResidentLimits(limits: AgentResidentLimits): Promise<AgentResidentLimits>;
  /** The global Agent persona (Settings > Assistant). */
  getAgentPersona(): Promise<AgentPersona>;
  setAgentPersona(persona: AgentPersona): Promise<AgentPersona>;
  /** The shared Agent room: operator-owned, independent of every LINE account. */
  submitAgentRoomPrompt(input: { provider: AgentProvider; prompt: string; attachments?: AgentAttachmentUpload[] }): Promise<IpcResult>;
  getAgentRoomJobEvents(jobId: string): Promise<AgentEvent[]>;
  stopAgentRoomJob(jobId: string): Promise<IpcResult>;
  retryAgentRoomJob(jobId: string): Promise<IpcResult>;
  openAttachment(attachmentId: string): Promise<boolean>;
  openStoredAttachmentsFolder(route: ConversationKey): Promise<boolean>;
  /** The extra attachment folders of one chat, their progress, the classifier queue and the last decisions. The fixed location never changes. */
  listChatExtraFolders(key: WritableConversationKey): Promise<ChatExtraFolderStatus>;
  /** Adds a classification folder by name (a relative path) inside the chat folder 附件. No folder picker opens. */
  addChatExtraFolder(key: WritableConversationKey, name: string, description?: string): Promise<ChatExtraFolderResult>;
  removeChatExtraFolder(key: WritableConversationKey, folderId: string): Promise<ChatExtraFolderResult>;
  setChatExtraFolderDescription(key: WritableConversationKey, folderId: string, description: string): Promise<ChatExtraFolderResult>;
  retryChatExtraFolders(key: WritableConversationKey): Promise<number>;
  openChatExtraFolder(key: WritableConversationKey, folderId: string): Promise<boolean>;
  openExternalUrl(url: string): Promise<IpcResult>;
  downloadAttachment(key: WritableConversationKey, attachmentId: string): Promise<IpcResult>;
  resolveFileTypeIcon(extension: string): Promise<string | null>;
  lineAddAccountQr(lineTransport?: LineTransportKind): Promise<IpcResult>;
  lineLoginQr(accountId: string, lineTransport?: LineTransportKind): Promise<IpcResult>;
  lineReplaceAgentQr(accountId: string, lineTransport?: LineTransportKind): Promise<IpcResult>;
  getChromeLoginAvailability(): Promise<IpcResult>;
  detectChromeLtsm(): Promise<IpcResult>;
  chooseChromeLtsmFolder(): Promise<IpcResult>;
  openChromeExtensionStore(): Promise<IpcResult>;
  lineLogout(accountId: string): Promise<IpcResult>;
  refreshLineAvatar(accountId: string): Promise<IpcResult>;
  /** Friends tab opened: asks Main for one catalog refresh from LINE. Main allows one for each account in 60 seconds. */
  refreshLineCatalog?(accountId: string): Promise<IpcResult>;
  lineSetAutoLogin(accountId: string, enabled: boolean): Promise<IpcResult>;
  lineBeginAdminPairing(accountId: string): Promise<{ token: string; expiresAt: string }>;
  /** Starts the administrator change for the Agent account; resolves with code 1. Later stages arrive as `adminChangeProgress` events. */
  lineBeginAdminChange(accountId: string): Promise<{ token: string; expiresAt: string; stage: 'confirm_current' }>;
  lineCancelAdminChange(accountId: string): Promise<IpcResult>;
  /** Primary Admin download bridge. Progress arrives as `adminDownloadBridgeStatus` events. */
  adminDownloadBridgeStart(accountId: string, installExtension?: boolean): Promise<IpcResult>;
  adminDownloadBridgeRefreshQr(accountId: string): Promise<IpcResult>;
  adminDownloadBridgeClear(accountId: string): Promise<IpcResult>;
  adminDownloadBridgeSetAutoDownload(accountId: string, enabled: boolean): Promise<IpcResult>;
  adminDownloadBridgeSetIntervals(accountId: string, intervals: DownloadBridgeIntervals): Promise<IpcResult>;
  adminDownloadBridgeSetDownloadEnabled(accountId: string, enabled: boolean): Promise<IpcResult>;
  lineStart(accountId: string): Promise<IpcResult>;
  externalImportStart(accountId: string): Promise<IpcResult>;
  externalImportStop(accountId: string): Promise<IpcResult>;
  /** Stops an unfinished first import and deletes the data that it wrote. The deletion runs in the background. */
  externalImportCancel(accountId: string): Promise<IpcResult>;
  /** Operator-only: reads the official LINE identity for the admin-binding confirmation dialog. */
  previewExternalAdminBinding(): Promise<IpcResult>;
  /** Operator-only: binds `mid` (re-verified natively) as Primary Admin, then starts External Monitor. `importHistory` false only binds. */
  startExternalMonitorAsAdmin(mid: string, importHistory?: boolean): Promise<IpcResult>;
  officialLineApproveSigner(): Promise<IpcResult>;
  lineSyncHistory?(key: TalkConversationKey, cursor: string | null, limit?: number): Promise<IpcResult>;
  agentLogin(provider: AgentCliProvider): Promise<IpcResult>;
  agentLogout(provider: AgentCliProvider): Promise<IpcResult>;
  agentRefreshStatus(provider: AgentProvider): Promise<IpcResult>;
  agentSourceAdd(provider: AgentCliProvider, label: string): Promise<IpcResult>;
  agentSourceRename(id: string, label: string): Promise<IpcResult>;
  agentSourceRemove(id: string): Promise<IpcResult>;
  agentSourceSetDefault(provider: AgentCliProvider, id: string): Promise<IpcResult>;
  agentSourceMove(id: string, direction: 'up' | 'down'): Promise<IpcResult>;
  agentSourceSetFallback(id: string, enabled: boolean): Promise<IpcResult>;
  agentSourceSetAutoFailover(enabled: boolean): Promise<IpcResult>;
  agentSourceLogin(id: string): Promise<IpcResult>;
  agentSourceLogout(id: string): Promise<IpcResult>;
  agentSourceRefresh(id: string): Promise<IpcResult>;
  agentSourceUsage(id: string, force: boolean): Promise<IpcResult>;
  stopJob(key: WritableConversationKey, jobId: string): Promise<IpcResult>;
  retryJob(key: WritableConversationKey,jobId: string): Promise<IpcResult>;
  setWorkspace(workspacePath: string): Promise<IpcResult>;
  setDefaultAgent(provider: AgentProvider): Promise<IpcResult>;
  getConversationSettings(): Promise<Extract<IpcResult, { type: 'getConversationSettings' }>['settings']>;
  setConversationSettings(settings: Extract<IpcRequest, { type: 'setConversationSettings' }>['settings']): Promise<Extract<IpcResult, { type: 'setConversationSettings' }>['settings']>;
  getAutoResponderSettings(): Promise<AutoResponderSettings>;
  setAutoResponderSettings(expectedVersion: number, settings: Pick<AutoResponderSettings, 'displayName' | 'fallback' | 'rules'>): Promise<IpcResult>;
  mcpGetStatus(): Promise<McpServerStatus>;
  mcpLocalClientStatus(): Promise<McpLocalClientStatus[]>;
  mcpLocalClientConnect(client: McpLocalClientKind): Promise<McpLocalClientStatus>;
  mcpLocalClientDisconnect(client: McpLocalClientKind): Promise<void>;
  mcpCallInternalTool(tool: McpToolInputUnion): Promise<McpToolOutputUnion>;
  getAgentPermissions(accountId: string): Promise<AgentPermissionsView>;
  getAgentPermissionDefaults(): Promise<AgentPermissionDefaultsView>;
  setAgentPermissionDefault(input: SetAgentPermissionDefaultInput): Promise<IpcResult>;
  revokeAgentWhitelistUser(accountId: string, targetMid: string): Promise<IpcResult>;
  /** Resolves to `{ type: 'setAgentPermission', version }` or an error result (code `PERMISSION_VERSION_CONFLICT` on a stale expectedVersion). */
  setAgentPermission(input: SetAgentPermissionInput): Promise<IpcResult>;
  /** Resolves to the new group admin row version. Rejects with an error named by the code (`PERMISSION_VERSION_CONFLICT`, `INVALID_CHAT`). */
  setAgentGroupAdmin(input: SetAgentGroupAdminInput): Promise<number>;
  getAgentExecutionPolicy(): Promise<AgentExecutionPolicy>;
  setAgentExecutionPolicy(input: SetAgentExecutionPolicyInput): Promise<IpcResult>;
  listAgentToolAllowlist(): Promise<AgentToolAllowlistEntry[]>;
  removeAgentToolAllowlistEntry(id: string): Promise<IpcResult>;
  clearAgentToolAllowlist(): Promise<IpcResult>;
  /**
   * Resolves to `{ type: 'decideAgentApproval' }` or an error result (`APPROVAL_NOT_PENDING`, `APPROVAL_REMEMBER_UNAVAILABLE`).
   * Main owns the approval decision; the renderer sends only the approval ID and choice.
   */
  decideAgentApproval(approvalId: string, decision: AgentApprovalDecision): Promise<IpcResult>;
  listPendingAgentApprovals(): Promise<PendingAgentApproval[]>;
  /** Resolves to `{ type: 'setAgentFolderLink', version }` or an error result (`PERMISSION_VERSION_CONFLICT`, `INVALID_LINK`, `LINK_WRITE_UNSUPPORTED`). */
  setAgentFolderLink(input: SetAgentFolderLinkInput): Promise<IpcResult>;
  createChatFolder(input: { accountId: string; chatType: 'direct' | 'group' | 'room'; chatId: string }): Promise<IpcResult>;
  openChatFolder(folderId: string): Promise<IpcResult>;
  /** The 筆記 window. Each resolves to its own result type (`view`, `version`, `result`) or an error result. A save writes a version with the author `admin`. */
  getChatWorkNotes(input: { accountId: string; chatType: 'direct' | 'group' | 'room' | 'community'; chatId: string }): Promise<IpcResult>;
  getChatWorkNoteVersion(input: { accountId: string; chatType: 'direct' | 'group' | 'room' | 'community'; chatId: string; version: number }): Promise<IpcResult>;
  saveChatWorkNote(input: { accountId: string; chatType: 'direct' | 'group' | 'room' | 'community'; chatId: string; text: string; baseVersion: number }): Promise<IpcResult>;
  /** The 任務 page. Read only; local data only. Each rejects with the error code of an error result. */
  listAgentTasks(filter: AgentTaskListFilter): Promise<AgentTaskListResult>;
  getAgentTask(taskNumber: number): Promise<AgentTaskDetail | null>;
  /** The 待辦 page (docs/design/group-todos.md). Local data only. Each rejects with the error code of an error result. */
  listTodos(filter?: TodoListFilter): Promise<TodoPage>;
  addTodo(input: TodoAddFromAdminInput): Promise<{ created: boolean; todo: Todo }>;
  updateTodo(todoId: string, status: TodoSettableStatus): Promise<Todo>;
  setTodoPinned(todoId: string, pinned: boolean): Promise<Todo>;
  getTodoOpenCount(): Promise<number>;
  getTodoAutoCapture(): Promise<boolean>;
  setTodoAutoCapture(enabled: boolean): Promise<boolean>;
  getTodoJudgeSettings(): Promise<TodoJudgeSettings>;
  setTodoJudgeSettings(settings: TodoJudgeSettings): Promise<TodoJudgeSettings>;
  /** Settings → 助理 → Jev. The API key is never returned. Each rejects with the error code of an error result. */
  getJevSettings(): Promise<JevSettingsStatus>;
  setJevApiKey(apiKey: string): Promise<JevSettingsStatus>;
  disableJev(): Promise<JevSettingsStatus>;
  /** A whole number from 1 to 1,000,000, or null for no limit. */
  setJevDailyLimit(dailyLimit: number | null): Promise<JevSettingsStatus>;
  /** Settings → 資料夾. Each resolves to its own result type or an error result with a PROJECT_FOLDER_* code. */
  listProjectFolders(input: ProjectFolderChatInput): Promise<IpcResult>;
  /** Opens the OS folder picker in Main; resolves to `{ type: 'chooseProjectFolder', path }` (path is null when cancelled). */
  chooseProjectFolder(): Promise<IpcResult>;
  bindProjectFolder(input: ProjectFolderBindInput): Promise<IpcResult>;
  unbindProjectFolder(input: ProjectFolderUnbindInput): Promise<IpcResult>;
  /** Extra Agent tools (Settings → 助理). Secrets are masked on the way out and never come back. Mutations resolve to the result or an `AGENT_EXTENSION_*` error. */
  getAgentExtensions(): Promise<AgentExtensionsState>;
  saveAgentMcpServer(server: AgentMcpServerInput): Promise<IpcResult>;
  deleteAgentMcpServer(serverId: string): Promise<IpcResult>;
  setAgentMcpServerEnabled(serverId: string, enabled: boolean): Promise<IpcResult>;
  confirmAgentMcpServer(serverId: string): Promise<IpcResult>;
  setAgentExtensionTools(tools: AgentExtensionTools): Promise<IpcResult>;
  listAgentMcpImportCandidates(): Promise<AgentMcpImportListing>;
  importAgentMcpServers(items: Array<{ source: 'claude-code' | 'claude-desktop' | 'codex'; sourceName: string }>): Promise<IpcResult>;
  listAgentMcpServerChats(serverId: string): Promise<IpcResult>;
  /** ACP external bots (Settings → ACP Bot). Each resolves to the result of its type or an error result (`NAME_TAKEN`, `NOT_FOUND`, `NOT_PENDING`, `NOT_APPROVED`, `ACP_*`). */
  acpBotList?(): Promise<IpcResult>;
  acpBotSave?(bot: Extract<IpcRequest, { type: 'acpBotSave' }>['bot']): Promise<IpcResult>;
  acpBotDelete?(botId: string): Promise<IpcResult>;
  acpBotTest?(input: { command: string; args: string[]; cwd: string }): Promise<IpcResult>;
  acpBotStop?(botId: string): Promise<IpcResult>;
  acpBotApprove?(botId: string): Promise<IpcResult>;
  acpBotReject?(botId: string): Promise<IpcResult>;
  /** Community (Square) member grants. Set in the App only; the renderer UI comes with C3. */
  listCommunityMembers?(accountId: string, chatId: string): Promise<IpcResult>;
  setCommunityMemberGrant?(input: { accountId: string; chatId: string; memberMid: string;
    role: 'MEMBER' | 'PRIMARY_ADMIN'; level: 'AGENT_USE'; status: 'ACTIVE' | 'REVOKED' }): Promise<IpcResult>;
  setAgentMcpServerChats(serverId: string, chats: AgentMcpServerChat[]): Promise<IpcResult>;
  /** The 「登入」 button of an `oauth` MCP server. Resolves to `{ type: 'loginAgentMcpServer', login }` when the browser flow ends (up to 5 minutes), or an error result. */
  loginAgentMcpServer(serverId: string): Promise<IpcResult>;
  /** Scheduled Agent triggers. Live updates arrive as an `agentSchedulesChanged` event on onEvent; re-read with listAgentSchedules. */
  listAgentSchedules(): Promise<AgentSchedule[]>;
  /** Resolves to `{ type: 'createAgentSchedule', schedule }` or an error result (`SCHEDULE_LIMIT`, `SCHEDULE_NO_FUTURE_TIME`). */
  createAgentSchedule(schedule: AgentScheduleCreateInput): Promise<IpcResult>;
  /** Resolves to `{ type: 'updateAgentSchedule', schedule }` or an error result (`SCHEDULE_NOT_FOUND`, `SCHEDULE_LIMIT`, `SCHEDULE_NO_FUTURE_TIME`). */
  updateAgentSchedule(scheduleId: string, patch: AgentScheduleUpdatePatch): Promise<IpcResult>;
  /** Resolves to `{ type: 'deleteAgentSchedule' }` or an error result (`SCHEDULE_NOT_FOUND`). */
  deleteAgentSchedule(scheduleId: string): Promise<IpcResult>;
  listAgentScheduleRuns(scheduleId: string, limit?: number): Promise<AgentScheduleRun[]>;
  /** Chats a schedule can use. read (default): any chat the Agent can read, communities included; delivery: the Agent account's direct, group and room chats. */
  listAgentScheduleTargets(query?: string, limit?: number, purpose?: 'read' | 'delivery'): Promise<AgentScheduleTargetOption[]>;
  /** Reads and evaluates the latest window of a new_messages form. Never sends and never starts a job. */
  previewAgentScheduleNewMessages(input: AgentSchedulePreviewNewMessagesInput): Promise<AgentSchedulePreviewNewMessagesOutput>;
  getDatabaseSetupStatus(): Promise<DatabaseSetupStatus>;
  listDatabases(connection: DatabaseConnectionInput): Promise<string[]>;
  createDatabase(connection: DatabaseConnectionInput, database: string): Promise<string[]>;
  chooseAttachmentRoot(): Promise<string | null>;
  prepareAttachmentRootChange?(): Promise<{ id: string; path: string } | null>;
  moveAttachmentRoot?(selectionId: string): Promise<{ saved: true; restartRequired: true; path: string; sourceRetained: true }>;
  openAttachmentRoot?(): Promise<void>;
  chooseAgentWorkspace(): Promise<string | null>;
  saveDatabaseSetup(connection: DatabaseConnectionInput, database: string, attachmentRoot: string, agentWorkspace: string): Promise<{ saved: true; restartRequired: true }>;
  restartApplication(): Promise<void>;
  /** Resolves when the embedded PostgreSQL is installed, started and saved; rejects with `errorCode` set on failure. */
  startEmbeddedProvision(): Promise<void>;
  cancelEmbeddedProvision(): Promise<void>;
  /** Explicit request: the only way the renderer receives the embedded password. */
  getEmbeddedConnectionInfo(): Promise<EmbeddedConnectionInfo>;
  /** Changes the app-managed database password; rejects with `errorCode` set on failure. The caller restarts afterwards. */
  changeEmbeddedPassword(password: string): Promise<void>;
  saveEmbeddedSetup(attachmentRoot: string, agentWorkspace: string): Promise<{ saved: true; restartRequired: true }>;
  onSetupProgress(callback: (event: SetupProgressEvent) => void): () => void;
  onSnapshot(callback: (snapshot: AppSnapshot) => void): () => void;
  onEvent(callback: (event: IpcEvent) => void): () => void;
};

type Transport = { invoke(channel: string, payload: unknown): Promise<unknown>; on(channel: string, callback: (_event: unknown, payload: unknown) => void): void; removeListener(channel: string, callback: (_event: unknown, payload: unknown) => void): void };
type RequestBody = IpcRequest extends infer Item ? Item extends IpcRequest ? Omit<Item, 'requestId'> : never : never;

function throwIpcErrorOrUnexpected(result: IpcResult, message: string): never {
  if (result.type === 'error') {
    const error = new Error(result.message);
    error.name = result.code;
    throw error;
  }
  throw new Error(message);
}

export function createDesktopApi(transport: Transport): DesktopApi {
  const request = async (body: RequestBody, requestId: string = crypto.randomUUID()): Promise<IpcResult> => {
    const result = IpcResultSchema.parse(await transport.invoke('line-agent:request', { ...body, requestId }));
    if (result.requestId !== requestId) throw new Error('IPC correlation mismatch');
    return result;
  };
  const read = async <T extends 'listMessages' | 'listAttachmentStates' | 'listStoredAttachments' | 'listStoredAttachmentSenders' | 'listAgentStatuses' | 'listWorkRecords' | 'listFriends' | 'listMessageReaders' | 'listConversationMembers' | 'listSystemActivity' | 'listSystemErrors' | 'getControlState'>(body: { type: T; [key: string]: unknown }): Promise<Extract<ReturnType<typeof DesktopReadResultSchema.parse>, { type: T }>> => {
    const result = DesktopReadResultSchema.parse(await transport.invoke('line-agent:read', body));
    if (result.type !== body.type) throw new Error('IPC read response mismatch');
    return result as Extract<ReturnType<typeof DesktopReadResultSchema.parse>, { type: T }>;
  };
  const setup = async (body: Record<string, unknown>) => {
    const requestId = crypto.randomUUID();
    const result = DatabaseSetupResultSchema.parse(await transport.invoke('line-agent:setup', { ...body, requestId }));
    if (result.requestId !== requestId) throw new Error('IPC correlation mismatch');
    if (!result.ok) throw Object.assign(new Error(result.message), { ...(result.errorCode ? { errorCode: result.errorCode } : {}), ...(result.restartRequired ? { restartRequired: true } : {}) });
    return result;
  };
  const autoStart = async (body: AutoStartRequest) => AutoStartStateSchema.parse(await transport.invoke(AUTO_START_CHANNEL, body));
  const updateCheck = async (body: UpdateCheckRequest) => UpdateCheckStateSchema.parse(await transport.invoke(UPDATE_CHECK_CHANNEL, body));
  return Object.freeze({
    async getLocale() { return LocaleSnapshotSchema.parse(await transport.invoke('line-agent:locale', { type: 'getLocale' })); },
    async setLocale(preference) { return LocaleSnapshotSchema.parse(await transport.invoke('line-agent:locale', { type: 'setLocale', preference })); },
    getAutoStart: () => autoStart({ type: 'getState' }),
    setAutoStart: (enabled) => autoStart({ type: 'setEnabled', enabled }),
    getUpdateCheckState: () => updateCheck({ type: 'getState' }),
    setUpdateCheckEnabled: (enabled) => updateCheck({ type: 'setEnabled', enabled }),
    setUpdateAutoInstall: (autoInstall) => updateCheck({ type: 'setAutoInstall', autoInstall }),
    checkForUpdateNow: () => updateCheck({ type: 'checkNow' }),
    openUpdateReleasePage: () => updateCheck({ type: 'openReleasePage' }),
    openInstalledUpdateDetails: () => updateCheck({ type: 'openInstalledDetails' }),
    ignoreUpdateVersion: (version) => updateCheck({ type: 'ignore', version }),
    installUpdate: () => updateCheck({ type: 'install' }),
    onUpdateCheckState(callback) {
      const listener = (_event: unknown, payload: unknown) => { const parsed = UpdateCheckStateSchema.safeParse(payload); if (parsed.success) callback(parsed.data); };
      transport.on(UPDATE_CHECK_STATE_CHANNEL, listener);
      return () => transport.removeListener(UPDATE_CHECK_STATE_CHANNEL, listener);
    },
    getEnvironmentCheck: async () => EnvironmentCheckResultSchema.parse(await transport.invoke(ENVIRONMENT_CHECK_CHANNEL, { type: 'getEnvironmentCheck' })),
    installEnvironmentItem: async (id) => EnvironmentInstallResultSchema.parse(await transport.invoke(ENVIRONMENT_CHECK_CHANNEL, { type: 'installEnvironmentItem', id })),
    onEnvironmentCheckChanged(callback) {
      const listener = () => callback();
      transport.on(ENVIRONMENT_CHECK_CHANGED_CHANNEL, listener);
      return () => transport.removeListener(ENVIRONMENT_CHECK_CHANGED_CHANNEL, listener);
    },
    reportRendererFailure: () => request({ type: 'reportRendererFailure' }),
    async getSnapshot() { const result = await request({ type: 'getSnapshot' }); if (result.type !== 'getSnapshot') throw new Error(result.type === 'error' ? result.message : 'Unexpected snapshot response'); return AppSnapshotSchema.parse(result.snapshot); },
    async listMessages(key, cursor, limit = 75, messageId) { const result = await read({ type: 'listMessages', key, cursor, limit, ...(messageId ? { messageId } : {}) }); return MessagePageSchema.parse(result.page); },
    async listChatNotes(key, cursor, requestId) { const result = await request({ type: 'listChatNotes', ...key, cursor }, requestId); if (result.type !== 'listChatNotes') throwIpcErrorOrUnexpected(result, 'Unexpected Note response'); return { notes: ChatResourceNoteSchema.array().max(50).parse(result.notes), nextCursor: result.nextCursor }; },
    async getChatNote(key, postId, requestId) { const result = await request({ type: 'getChatNote', ...key, postId }, requestId); if (result.type !== 'getChatNote') throwIpcErrorOrUnexpected(result, 'Unexpected Note response'); return ChatResourceNoteSchema.parse(result.note); },
    async listChatAlbums(key, cursor, requestId, refresh) { const result = await request({ type: 'listChatAlbums', ...key, cursor, ...(refresh ? { refresh: true } : {}) }, requestId); if (result.type !== 'listChatAlbums') throwIpcErrorOrUnexpected(result, 'Unexpected Album response'); return { albums: ChatResourceAlbumSchema.array().max(50).parse(result.albums), nextCursor: result.nextCursor }; },
    async listChatAlbumPhotos(key, albumId, cursor, requestId, refresh) { const result = await request({ type: 'listChatAlbumPhotos', ...key, albumId, cursor, ...(refresh ? { refresh: true } : {}) }, requestId); if (result.type !== 'listChatAlbumPhotos') throwIpcErrorOrUnexpected(result, 'Unexpected Album photo response'); return { photos: ChatResourcePhotoSchema.array().max(50).parse(result.photos), nextCursor: result.nextCursor }; },
    async downloadChatAlbumPhoto(key, albumId, photoId, oid, prefix, requestId) { const result = await request({ type: 'downloadChatAlbumPhoto', ...key, albumId, photoId, oid, prefix }, requestId); if (result.type !== 'downloadChatAlbumPhoto') throwIpcErrorOrUnexpected(result, 'Unexpected Album photo download response'); return { albumId: result.albumId, photoId: result.photoId, sizeBytes: result.sizeBytes }; },
    async openChatAlbum(key, albumId, requestId) { const result = await request({ type: 'openChatAlbum', ...key, albumId }, requestId); if (result.type !== 'openChatAlbum') throwIpcErrorOrUnexpected(result, 'Unexpected Album archive response'); return { albumId: result.albumId, savedCount: result.savedCount, failedCount: result.failedCount, totalCount: result.totalCount,
      byteCount: result.byteCount, complete: result.complete, failureCodes: result.failureCodes, errorCode: result.errorCode,
      ...(result.failureContext ? { failureContext: result.failureContext } : {}) }; },
    async openReadableChatAlbumFolder(key, albumId, requestId) { const result = await request({ type: 'openReadableChatAlbumFolder', ...key, albumId }, requestId); if (result.type !== 'openReadableChatAlbumFolder') throwIpcErrorOrUnexpected(result, 'Unexpected readable album folder response'); return { albumId: result.albumId, exportedCount: result.exportedCount, failedCount: result.failedCount, totalCount: result.totalCount, complete: result.complete, failureCodes: result.failureCodes, folderName: result.folderName, opened: result.opened }; },
    async cancelChatResourceRequest(targetRequestId) { const result = await request({ type: 'cancelChatResourceRequest', targetRequestId }); return result.type === 'cancelChatResourceRequest' && result.cancelled; },
    async listAttachmentStates(key, attachmentIds) { if (attachmentIds.length > 225) throw new Error('Attachment state lookup exceeds 225 IDs'); if (attachmentIds.some((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))) throw new Error('Invalid attachment ID'); const result = await read({ type: 'listAttachmentStates', key, attachmentIds: [...new Set(attachmentIds)] }); return AttachmentStateListSchema.parse(result.attachments); },
    async listStoredAttachments(key, cursor, limit = 50, senderId = null) { const result = await read({ type: 'listStoredAttachments', key, cursor, limit, senderId }); return StoredAttachmentPageSchema.parse(result.page); },
    async listStoredAttachmentSenders(key) { const result = await read({ type: 'listStoredAttachmentSenders', key }); return StoredAttachmentSendersSchema.parse({ senders: result.senders }); },
    async listAgentStatuses(key, messageIds) { if (messageIds.length > 225) throw new Error('Agent status lookup exceeds 225 IDs'); const result = await read({ type: 'listAgentStatuses', key, messageIds: [...new Set(messageIds)] }); return result.statuses; },
    async listWorkRecords() { const result = await read({ type: 'listWorkRecords' }); return WorkRecordSchema.array().parse(result.records); },
    async listFriends(accountId) { const result = await read({ type: 'listFriends', accountId }); return FriendListSchema.parse(result.friends); },
    async listConversationMembers(key) { const result = await read({ type: 'listConversationMembers', key }); return ConversationMembersSchema.parse({ members: result.members }); },
    async listMessageReaders(key, messageId) { const result = await read({ type: 'listMessageReaders', key, messageId }); return MessageReadersSchema.parse({ readers: result.readers }); },
    async listSystemActivity() { const result = await read({ type: 'listSystemActivity' }); return SystemActivityResultSchema.parse({ activity: result.activity, partial: result.partial }); },
    async listSystemErrors() { const result = await read({ type: 'listSystemErrors' }); return SystemErrorsResultSchema.parse({ errors: result.errors, partial: result.partial }); },
    async getControlState() { const result = await read({ type: 'getControlState' }); return ControlStateSchema.parse(result.state); },
    async getJobEvents(key, jobId) { const result = await request({ type: 'getJobEvents', ...key, jobId }); if (result.type !== 'getJobEvents') throw new Error(result.type === 'error' ? result.message : 'Unexpected job events response'); return result.events; },
    async searchMessages(query) { const result = await request({ type: 'searchMessages', query }); if (result.type !== 'searchMessages') throw new Error(result.type === 'error' ? result.message : 'Unexpected search response'); return MessageSearchResultSchema.array().parse(result.messages); },
    async searchAgentJobs(query) { const result = await request({ type: 'searchAgentJobs', query }); if (result.type !== 'searchAgentJobs') throw new Error(result.type === 'error' ? result.message : 'Unexpected task search response'); return { jobs: result.jobs, nextCursor: result.nextCursor }; },
    sendText: (key, text, mentions) => request({ type: 'sendText', ...key, text, ...(mentions?.length ? { mentions: [...mentions] } : {}) }),
    replyText: (key, replyToMessageId, text, mentions) => request({ type: 'replyText', ...key, replyToMessageId, text, ...(mentions?.length ? { mentions: [...mentions] } : {}) }),
    reactMessage: (key, messageId, reaction) => request({ type: 'reactMessage', ...key, messageId, reaction }),
    addFriendFromChat: (key, targetMid) => request({ type: 'addFriendFromChat', ...key, targetMid }),
    readChatMemberCard: (key, targetMid) => request({ type: 'readChatMemberCard', ...key, targetMid }),
    setLineAddFriendBasis: (enabled) => request({ type: 'setLineAddFriendBasis', enabled }),
    sendManualMedia: (key, files) => request({ type: 'sendManualMedia', ...key, files }),
    unsendMessage: (key, messageId) => request({ type: 'unsendMessage', ...key, messageId }),
    async getManualUnsendWindow() { const result = await request({ type: 'getManualUnsendWindow' }); if (result.type !== 'getManualUnsendWindow') throwIpcErrorOrUnexpected(result, 'Unexpected unsend setting response'); return result.window; },
    async getLineLegyEncrypted() { const result = await request({ type: 'getLineLegyEncrypted' }); if (result.type !== 'getLineLegyEncrypted') throwIpcErrorOrUnexpected(result, 'Unexpected transport setting response'); return result.enabled; },
    async setLineLegyEncrypted(enabled) { const result = await request({ type: 'setLineLegyEncrypted', enabled }); if (result.type !== 'setLineLegyEncrypted') throwIpcErrorOrUnexpected(result, 'Unexpected transport setting response'); return result.enabled; },
    async getLineSquareReceive() { const result = await request({ type: 'getLineSquareReceive' }); if (result.type !== 'getLineSquareReceive') throwIpcErrorOrUnexpected(result, 'Unexpected community receive setting response'); return result.enabled; },
    async setLineSquareReceive(enabled) { const result = await request({ type: 'setLineSquareReceive', enabled }); if (result.type !== 'setLineSquareReceive') throwIpcErrorOrUnexpected(result, 'Unexpected community receive setting response'); return result.enabled; },
    async getAgentResidentLimits() { const result = await request({ type: 'getAgentResidentLimits' }); if (result.type !== 'getAgentResidentLimits') throwIpcErrorOrUnexpected(result, 'Unexpected resident limits response'); return result.limits; },
    async setAgentResidentLimits(limits) { const result = await request({ type: 'setAgentResidentLimits', limits }); if (result.type !== 'setAgentResidentLimits') throwIpcErrorOrUnexpected(result, 'Unexpected resident limits response'); return result.limits; },
    async setManualUnsendWindow(window) { const result = await request({ type: 'setManualUnsendWindow', window }); if (result.type !== 'setManualUnsendWindow') throwIpcErrorOrUnexpected(result, 'Unexpected unsend setting response'); return result.window; },
    async getAgentPersona() { const result = await request({ type: 'getAgentPersona' }); if (result.type !== 'getAgentPersona') throwIpcErrorOrUnexpected(result, 'Unexpected persona response'); return result.persona; },
    async setAgentPersona(persona) { const result = await request({ type: 'setAgentPersona', persona }); if (result.type !== 'setAgentPersona') throwIpcErrorOrUnexpected(result, 'Unexpected persona response'); return result.persona; },
    submitAgentRoomPrompt: (input) => request({ type: 'submitAgentRoomPrompt', provider: input.provider, prompt: input.prompt,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}) }),
    async getAgentRoomJobEvents(jobId) { const result = await request({ type: 'getAgentRoomJobEvents', jobId }); if (result.type !== 'getAgentRoomJobEvents') throw new Error(result.type === 'error' ? result.message : 'Unexpected job events response'); return result.events; },
    stopAgentRoomJob: (jobId) => request({ type: 'stopAgentRoomJob', jobId }),
    retryAgentRoomJob: (jobId) => request({ type: 'retryAgentRoomJob', jobId }),
    async openAttachment(attachmentId) { if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(attachmentId)) throw new Error('Invalid attachment ID'); const result = await request({ type: 'openAttachment', attachmentId }); return result.type === 'openAttachment' && result.opened; },
    openExternalUrl: (url) => request({ type: 'openExternalUrl', url }),
    async openStoredAttachmentsFolder(route) { const result = await request({ type: 'openStoredAttachmentsFolder', accountId: route.accountId, chatType: route.chatType, chatId: route.chatId }); return result.type === 'openStoredAttachmentsFolder' && result.opened; },
    async listChatExtraFolders(key) { const result = await request({ type: 'listChatExtraFolders', accountId: key.accountId, chatType: key.chatType, chatId: key.chatId }); if (result.type !== 'listChatExtraFolders') throwIpcErrorOrUnexpected(result, 'Unexpected extra folder response'); return result.status; },
    async addChatExtraFolder(key, name, description = '') { const result = await request({ type: 'addChatExtraFolder', accountId: key.accountId, chatType: key.chatType, chatId: key.chatId, name, description }); if (result.type !== 'addChatExtraFolder') throwIpcErrorOrUnexpected(result, 'Unexpected extra folder response'); return result.result; },
    async removeChatExtraFolder(key, folderId) { const result = await request({ type: 'removeChatExtraFolder', accountId: key.accountId, chatType: key.chatType, chatId: key.chatId, folderId }); if (result.type !== 'removeChatExtraFolder') throwIpcErrorOrUnexpected(result, 'Unexpected extra folder response'); return result.result; },
    async setChatExtraFolderDescription(key, folderId, description) { const result = await request({ type: 'setChatExtraFolderDescription', accountId: key.accountId, chatType: key.chatType, chatId: key.chatId, folderId, description }); if (result.type !== 'setChatExtraFolderDescription') throwIpcErrorOrUnexpected(result, 'Unexpected extra folder response'); return result.result; },
    async retryChatExtraFolders(key) { const result = await request({ type: 'retryChatExtraFolders', accountId: key.accountId, chatType: key.chatType, chatId: key.chatId }); if (result.type !== 'retryChatExtraFolders') throwIpcErrorOrUnexpected(result, 'Unexpected extra folder response'); return result.count; },
    async openChatExtraFolder(key, folderId) { const result = await request({ type: 'openChatExtraFolder', accountId: key.accountId, chatType: key.chatType, chatId: key.chatId, folderId }); return result.type === 'openChatExtraFolder' && result.opened; },
    async downloadAttachment(key, attachmentId) { if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(attachmentId)) throw new Error('Invalid attachment ID'); return await request({ type: 'downloadAttachment', ...key, attachmentId }); },
    async resolveFileTypeIcon(extension) { if (!/^[a-z0-9]{1,12}$/.test(extension)) return null; const result = await request({ type: 'resolveFileTypeIcon', extension }); return result.type === 'resolveFileTypeIcon' ? result.dataUrl : null; },
    lineAddAccountQr: (lineTransport) => request({ type: 'lineAddAccountQr', ...(lineTransport ? { lineTransport } : {}) }),
    lineLoginQr: (accountId, lineTransport) => request({ type: 'lineLoginQr', accountId, ...(lineTransport ? { lineTransport } : {}) }),
    lineReplaceAgentQr: (accountId, lineTransport) => request({ type: 'lineReplaceAgentQr', accountId, ...(lineTransport ? { lineTransport } : {}) }),
    getChromeLoginAvailability: () => request({ type: 'getChromeLoginAvailability' }),
    detectChromeLtsm: () => request({ type: 'detectChromeLtsm' }),
    chooseChromeLtsmFolder: () => request({ type: 'chooseChromeLtsmFolder' }),
    openChromeExtensionStore: () => request({ type: 'openChromeExtensionStore' }),
    lineLogout: (accountId) => request({ type: 'lineLogout', accountId }),
    refreshLineAvatar: (accountId) => request({ type: 'refreshLineAvatar', accountId }),
    refreshLineCatalog: (accountId) => request({ type: 'refreshLineCatalog', accountId }),
    lineSetAutoLogin: (accountId, enabled) => request({ type: 'lineSetAutoLogin', accountId, enabled }),
    async lineBeginAdminPairing(accountId) { const result = await request({ type: 'lineBeginAdminPairing', accountId }); if (result.type !== 'lineAdminPairing') throw new Error(result.type === 'error' ? result.message : 'Unexpected pairing response'); return { token: result.token, expiresAt: result.expiresAt }; },
    async lineBeginAdminChange(accountId) { const result = await request({ type: 'lineBeginAdminChange', accountId }); if (result.type !== 'lineBeginAdminChange') throw new Error(result.type === 'error' ? result.message : 'Unexpected administrator change response'); return { token: result.token, expiresAt: result.expiresAt, stage: result.stage }; },
    lineCancelAdminChange: (accountId) => request({ type: 'lineCancelAdminChange', accountId }),
    adminDownloadBridgeStart: (accountId, installExtension) => request({ type: 'adminDownloadBridgeStart', accountId, ...(installExtension === undefined ? {} : { installExtension }) }),
    adminDownloadBridgeRefreshQr: (accountId) => request({ type: 'adminDownloadBridgeRefreshQr', accountId }),
    adminDownloadBridgeClear: (accountId) => request({ type: 'adminDownloadBridgeClear', accountId }),
    adminDownloadBridgeSetAutoDownload: (accountId, enabled) => request({ type: 'adminDownloadBridgeSetAutoDownload', accountId, enabled }),
    adminDownloadBridgeSetIntervals: (accountId, intervals) => request({ type: 'adminDownloadBridgeSetIntervals', accountId, intervals }),
    adminDownloadBridgeSetDownloadEnabled: (accountId, enabled) => request({ type: 'adminDownloadBridgeSetDownloadEnabled', accountId, enabled }),
    lineStart: (accountId) => request({ type: 'lineStart', accountId }),
    externalImportStart: (accountId) => request({ type: 'externalImportStart', accountId }),
    externalImportStop: (accountId) => request({ type: 'externalImportStop', accountId }),
    previewExternalAdminBinding: () => request({ type: 'previewExternalAdminBinding' }),
    externalImportCancel: (accountId) => request({ type: 'externalImportCancel', accountId }),
    startExternalMonitorAsAdmin: (mid, importHistory = true) => request({ type: 'startExternalMonitorAsAdmin', mid, importHistory }),
    officialLineApproveSigner: () => request({ type: 'officialLineApproveSigner' }),
    lineSyncHistory: (key, cursor, limit = 50) => request({ type: 'lineSyncHistory', ...key, cursor, limit }),
    agentLogin: (provider) => request({ type: 'agentLogin', provider }),
    agentLogout: (provider) => request({ type: 'agentLogout', provider }),
    agentRefreshStatus: (provider) => request({ type: 'agentRefreshStatus', provider }),
    agentSourceAdd: (provider, label) => request({ type: 'agentSourceAdd', provider, label }),
    agentSourceRename: (id, label) => request({ type: 'agentSourceRename', id, label }),
    agentSourceRemove: (id) => request({ type: 'agentSourceRemove', id }),
    agentSourceSetDefault: (provider, id) => request({ type: 'agentSourceSetDefault', provider, id }),
    agentSourceMove: (id, direction) => request({ type: 'agentSourceMove', id, direction }),
    agentSourceSetFallback: (id, enabled) => request({ type: 'agentSourceSetFallback', id, enabled }),
    agentSourceSetAutoFailover: (enabled) => request({ type: 'agentSourceSetAutoFailover', enabled }),
    agentSourceLogin: (id) => request({ type: 'agentSourceLogin', id }),
    agentSourceLogout: (id) => request({ type: 'agentSourceLogout', id }),
    agentSourceRefresh: (id) => request({ type: 'agentSourceRefresh', id }),
    agentSourceUsage: (id, force) => request({ type: 'agentSourceUsage', id, force }),
    stopJob: (key, jobId) => request({ type: 'stopJob', ...key, jobId }),
    retryJob: (key, jobId) => request({ type: 'retryJob', ...key, jobId }),
    setWorkspace: (workspacePath) => request({ type: 'setWorkspace', workspacePath }),
    setDefaultAgent: (provider) => request({ type: 'setDefaultAgent', provider }),
    async getConversationSettings() { const result = await request({ type: 'getConversationSettings' }); if (result.type !== 'getConversationSettings') throw new Error(result.type === 'error' ? result.message : 'Unexpected conversation settings response'); return result.settings; },
    async setConversationSettings(settings) { const result = await request({ type: 'setConversationSettings', settings }); if (result.type !== 'setConversationSettings') throw new Error(result.type === 'error' ? result.message : 'Unexpected conversation settings response'); return result.settings; },
    async getAutoResponderSettings() {
      const result = await request({ type: 'getAutoResponderSettings' });
      if (result.type !== 'getAutoResponderSettings') throw new Error(result.type === 'error' ? result.message : 'Unexpected autoresponder settings response');
      return AutoResponderSettingsSchema.parse(result.settings);
    },
    setAutoResponderSettings(expectedVersion, settings) {
      return request({ type: 'setAutoResponderSettings', expectedVersion,
        displayName: settings.displayName, fallback: settings.fallback, rules: settings.rules as AutoResponderRule[] });
    },
    async mcpGetStatus() {
      const result = await request({ type: 'mcpGetStatus' });
      if (result.type !== 'mcpGetStatus') throw new Error(result.type === 'error' ? result.message : 'Unexpected MCP status response');
      return McpServerStatusSchema.parse(result.status);
    },
    async mcpLocalClientStatus() {
      const result = await request({ type: 'mcpLocalClientStatus' });
      if (result.type !== 'mcpLocalClientStatus') throwIpcErrorOrUnexpected(result, 'Unexpected local MCP status response');
      return McpLocalClientStatusSchema.array().parse(result.clients);
    },
    async mcpLocalClientConnect(client) {
      const result = await request({ type: 'mcpLocalClientConnect', client: McpLocalClientKindSchema.parse(client) });
      if (result.type !== 'mcpLocalClientConnect') throwIpcErrorOrUnexpected(result, 'Unexpected local MCP connect response');
      return McpLocalClientStatusSchema.parse(result.status);
    },
    async mcpLocalClientDisconnect(client) {
      const result = await request({ type: 'mcpLocalClientDisconnect', client: McpLocalClientKindSchema.parse(client) });
      if (result.type !== 'mcpLocalClientDisconnect') throwIpcErrorOrUnexpected(result, 'Unexpected local MCP disconnect response');
    },
    async mcpCallInternalTool(tool) {
      const result = await request({ type: 'mcpCallInternalTool', tool });
      if (result.type !== 'mcpCallInternalTool') throw new Error(result.type === 'error' ? result.message : 'Unexpected MCP internal tool response');
      return McpToolOutputUnionSchema.parse(result.result);
    },
    async getAgentPermissions(accountId) {
      const result = await request({ type: 'getAgentPermissions', accountId });
      if (result.type !== 'getAgentPermissions') throw new Error(result.type === 'error' ? result.message : 'Unexpected permissions response');
      return AgentPermissionsViewSchema.parse(result.view);
    },
    async getAgentPermissionDefaults() {
      const result = await request({ type: 'getAgentPermissionDefaults' });
      if (result.type !== 'getAgentPermissionDefaults') throw new Error(result.type === 'error' ? result.message : 'Unexpected global permission defaults response');
      return AgentPermissionDefaultsViewSchema.parse(result.defaults);
    },
    setAgentPermissionDefault: (input) => request({ type: 'setAgentPermissionDefault', ...input }),
    setAgentPermission: (input) => request({ type: 'setAgentPermission', ...input }),
    async setAgentGroupAdmin(input) {
      const result = await request({ type: 'setAgentGroupAdmin', ...input });
      if (result.type !== 'setAgentGroupAdmin') throwIpcErrorOrUnexpected(result, 'Unexpected group admin response');
      return result.version;
    },
    revokeAgentWhitelistUser: (accountId, targetMid) => request({ type: 'revokeAgentWhitelistUser', accountId, targetMid }),
    async getAgentExecutionPolicy() {
      const result = await request({ type: 'getAgentExecutionPolicy' });
      if (result.type !== 'getAgentExecutionPolicy') throw new Error(result.type === 'error' ? result.message : 'Unexpected execution policy response');
      return result.policy;
    },
    setAgentExecutionPolicy: (input) => request({ type: 'setAgentExecutionPolicy', ...input }),
    async listAgentToolAllowlist() {
      const result = await request({ type: 'listAgentToolAllowlist' });
      if (result.type !== 'listAgentToolAllowlist') throw new Error(result.type === 'error' ? result.message : 'Unexpected allowlist response');
      return result.entries;
    },
    removeAgentToolAllowlistEntry: (id) => request({ type: 'removeAgentToolAllowlistEntry', id }),
    clearAgentToolAllowlist: () => request({ type: 'clearAgentToolAllowlist' }),
    decideAgentApproval: async (approvalId, decision) =>
      request({ type: 'decideAgentApproval', approvalId, decision: AgentApprovalDecisionSchema.parse(decision) }),
    async listPendingAgentApprovals() {
      const result = await request({ type: 'listPendingAgentApprovals' });
      if (result.type !== 'listPendingAgentApprovals') throw new Error(result.type === 'error' ? result.message : 'Unexpected pending approvals response');
      return PendingAgentApprovalSchema.array().parse(result.approvals);
    },
    setAgentFolderLink: (input) => request({ type: 'setAgentFolderLink', ...input }),
    createChatFolder: (input) => request({ type: 'createChatFolder', ...input }),
    openChatFolder: (folderId) => request({ type: 'openChatFolder', folderId }),
    getChatWorkNotes: (input) => request({ type: 'getChatWorkNotes', ...input }),
    getChatWorkNoteVersion: (input) => request({ type: 'getChatWorkNoteVersion', ...input }),
    saveChatWorkNote: (input) => request({ type: 'saveChatWorkNote', ...input }),
    async listAgentTasks(filter) { const result = await request({ type: 'listAgentTasks', ...filter }); if (result.type !== 'listAgentTasks') throwIpcErrorOrUnexpected(result, 'Unexpected task response'); return result.result; },
    async getAgentTask(taskNumber) { const result = await request({ type: 'getAgentTask', taskNumber }); if (result.type !== 'getAgentTask') throwIpcErrorOrUnexpected(result, 'Unexpected task response'); return result.detail; },
    async listTodos(filter) { const result = await request({ type: 'listTodos', ...(filter ?? {}) }); if (result.type !== 'listTodos') throwIpcErrorOrUnexpected(result, 'Unexpected todo response'); return result.page; },
    async addTodo(input) { const result = await request({ type: 'addTodo', ...input }); if (result.type !== 'addTodo') throwIpcErrorOrUnexpected(result, 'Unexpected todo response'); return { created: result.created, todo: result.todo }; },
    async updateTodo(todoId, status) { const result = await request({ type: 'updateTodo', todoId, status }); if (result.type !== 'updateTodo') throwIpcErrorOrUnexpected(result, 'Unexpected todo response'); return result.todo; },
    async setTodoPinned(todoId, pinned) { const result = await request({ type: 'setTodoPinned', todoId, pinned }); if (result.type !== 'setTodoPinned') throwIpcErrorOrUnexpected(result, 'Unexpected todo response'); return result.todo; },
    async getTodoOpenCount() { const result = await request({ type: 'getTodoOpenCount' }); if (result.type !== 'getTodoOpenCount') throwIpcErrorOrUnexpected(result, 'Unexpected todo response'); return result.count; },
    async getTodoAutoCapture() { const result = await request({ type: 'getTodoAutoCapture' }); if (result.type !== 'getTodoAutoCapture') throwIpcErrorOrUnexpected(result, 'Unexpected todo response'); return result.enabled; },
    async setTodoAutoCapture(enabled) { const result = await request({ type: 'setTodoAutoCapture', enabled }); if (result.type !== 'setTodoAutoCapture') throwIpcErrorOrUnexpected(result, 'Unexpected todo response'); return result.enabled; },
    async getTodoJudgeSettings() { const result = await request({ type: 'getTodoJudgeSettings' }); if (result.type !== 'getTodoJudgeSettings') throwIpcErrorOrUnexpected(result, 'Unexpected todo response'); return result.settings; },
    async setTodoJudgeSettings(settings) { const result = await request({ type: 'setTodoJudgeSettings', settings }); if (result.type !== 'setTodoJudgeSettings') throwIpcErrorOrUnexpected(result, 'Unexpected todo response'); return result.settings; },
    async getJevSettings() { const result = await request({ type: 'getJevSettings' }); if (result.type !== 'getJevSettings') throwIpcErrorOrUnexpected(result, 'Unexpected Jev settings response'); return { enabled: result.enabled, hasKey: result.hasKey, dailyLimit: result.dailyLimit, usage: result.usage }; },
    async setJevApiKey(apiKey) { const result = await request({ type: 'setJevApiKey', apiKey }); if (result.type !== 'setJevApiKey') throwIpcErrorOrUnexpected(result, 'Unexpected Jev settings response'); return { enabled: result.enabled, hasKey: result.hasKey, dailyLimit: result.dailyLimit, usage: result.usage }; },
    async disableJev() { const result = await request({ type: 'disableJev' }); if (result.type !== 'disableJev') throwIpcErrorOrUnexpected(result, 'Unexpected Jev settings response'); return { enabled: result.enabled, hasKey: result.hasKey, dailyLimit: result.dailyLimit, usage: result.usage }; },
    async setJevDailyLimit(dailyLimit) { const result = await request({ type: 'setJevDailyLimit', dailyLimit }); if (result.type !== 'setJevDailyLimit') throwIpcErrorOrUnexpected(result, 'Unexpected Jev settings response'); return { enabled: result.enabled, hasKey: result.hasKey, dailyLimit: result.dailyLimit, usage: result.usage }; },
    listProjectFolders: (input) => request({ type: 'listProjectFolders', ...input }),
    chooseProjectFolder: () => request({ type: 'chooseProjectFolder' }),
    bindProjectFolder: (input) => request({ type: 'bindProjectFolder', ...input }),
    unbindProjectFolder: (input) => request({ type: 'unbindProjectFolder', ...input }),
    async getAgentExtensions() {
      const result = await request({ type: 'getAgentExtensions' });
      if (result.type !== 'getAgentExtensions') throw new Error(result.type === 'error' ? result.message : 'Unexpected extensions response');
      return result.extensions;
    },
    saveAgentMcpServer: (server) => request({ type: 'saveAgentMcpServer', server }),
    deleteAgentMcpServer: (serverId) => request({ type: 'deleteAgentMcpServer', serverId }),
    setAgentMcpServerEnabled: (serverId, enabled) => request({ type: 'setAgentMcpServerEnabled', serverId, enabled }),
    confirmAgentMcpServer: (serverId) => request({ type: 'confirmAgentMcpServer', serverId }),
    setAgentExtensionTools: (tools) => request({ type: 'setAgentExtensionTools', tools }),
    async listAgentMcpImportCandidates() {
      const result = await request({ type: 'listAgentMcpImportCandidates' });
      if (result.type !== 'listAgentMcpImportCandidates') throw new Error(result.type === 'error' ? result.message : 'Unexpected import response');
      return result.listing;
    },
    importAgentMcpServers: (items) => request({ type: 'importAgentMcpServers', items }),
    listAgentMcpServerChats: (serverId) => request({ type: 'listAgentMcpServerChats', serverId }),
    setAgentMcpServerChats: (serverId, chats) => request({ type: 'setAgentMcpServerChats', serverId, chats }),
    loginAgentMcpServer: (serverId) => request({ type: 'loginAgentMcpServer', serverId }),
    acpBotList: () => request({ type: 'acpBotList' }),
    acpBotSave: (bot) => request({ type: 'acpBotSave', bot }),
    acpBotDelete: (botId) => request({ type: 'acpBotDelete', botId }),
    acpBotTest: (input) => request({ type: 'acpBotTest', command: input.command, args: input.args, cwd: input.cwd }),
    acpBotStop: (botId) => request({ type: 'acpBotStop', botId }),
    acpBotApprove: (botId) => request({ type: 'acpBotApprove', botId }),
    acpBotReject: (botId) => request({ type: 'acpBotReject', botId }),
    listCommunityMembers: (accountId, chatId) => request({ type: 'listCommunityMembers', accountId, chatId }),
    setCommunityMemberGrant: (input) => request({ type: 'setCommunityMemberGrant', accountId: input.accountId, chatId: input.chatId,
      memberMid: input.memberMid, role: input.role, level: input.level, status: input.status }),
    async listAgentSchedules() {
      const result = await request({ type: 'listAgentSchedules' });
      if (result.type !== 'listAgentSchedules') throw new Error(result.type === 'error' ? result.message : 'Unexpected schedules response');
      return result.schedules;
    },
    createAgentSchedule: (schedule) => request({ type: 'createAgentSchedule', schedule }),
    updateAgentSchedule: (scheduleId, patch) => request({ type: 'updateAgentSchedule', scheduleId, patch }),
    deleteAgentSchedule: (scheduleId) => request({ type: 'deleteAgentSchedule', scheduleId }),
    async listAgentScheduleTargets(query, limit = 20, purpose = 'read') {
      const result = await request({ type: 'listAgentScheduleTargets', ...(query ? { query } : {}), limit, purpose });
      if (result.type !== 'listAgentScheduleTargets') throw new Error(result.type === 'error' ? result.message : 'Unexpected schedule targets response');
      return result.targets;
    },
    async previewAgentScheduleNewMessages(input) {
      const result = await request({ type: 'previewAgentScheduleNewMessages', preview: AgentSchedulePreviewNewMessagesInputSchema.parse(input) });
      if (result.type !== 'previewAgentScheduleNewMessages') throw new Error(result.type === 'error' ? result.message : 'Unexpected schedule preview response');
      return result.preview;
    },
    async listAgentScheduleRuns(scheduleId, limit = 20) {
      const result = await request({ type: 'listAgentScheduleRuns', scheduleId, limit });
      if (result.type !== 'listAgentScheduleRuns') throw new Error(result.type === 'error' ? result.message : 'Unexpected schedule runs response');
      return result.runs;
    },
    async getDatabaseSetupStatus() { const result = await setup({ type: 'getDatabaseSetupStatus' }); if (result.type !== 'getDatabaseSetupStatus') throw new Error('Unexpected setup response'); return result.status; },
    async listDatabases(connection) { const result = await setup({ type: 'listDatabases', connection }); if (result.type !== 'listDatabases') throw new Error('Unexpected setup response'); return result.databases; },
    async createDatabase(connection, database) { const result = await setup({ type: 'createDatabase', connection, database }); if (result.type !== 'createDatabase') throw new Error('Unexpected setup response'); return result.databases; },
    async chooseAttachmentRoot() { const result = await setup({ type: 'chooseAttachmentRoot' }); if (result.type !== 'chooseAttachmentRoot') throw new Error('Unexpected setup response'); return result.path; },
    async prepareAttachmentRootChange() { const result = await setup({ type: 'prepareAttachmentRootChange' }); if (result.type !== 'prepareAttachmentRootChange') throw new Error('Unexpected setup response'); return result.selection; },
    async moveAttachmentRoot(selectionId) { const result = await setup({ type: 'moveAttachmentRoot', selectionId }); if (result.type !== 'moveAttachmentRoot') throw new Error('Unexpected setup response'); return { saved: result.saved, restartRequired: result.restartRequired, path: result.path, sourceRetained: result.sourceRetained }; },
    async openAttachmentRoot() { const result = await setup({ type: 'openAttachmentRoot' }); if (result.type !== 'openAttachmentRoot') throw new Error('Unexpected setup response'); },
    async chooseAgentWorkspace() { const result = await setup({ type: 'chooseAgentWorkspace' }); if (result.type !== 'chooseAgentWorkspace') throw new Error('Unexpected setup response'); return result.path; },
    async saveDatabaseSetup(connection, database, attachmentRoot, agentWorkspace) { const result = await setup({ type: 'saveDatabaseSetup', connection, database, attachmentRoot, agentWorkspace }); if (result.type !== 'saveDatabaseSetup') throw new Error('Unexpected setup response'); return { saved: result.saved, restartRequired: result.restartRequired }; },
    async restartApplication() { const result = await setup({ type: 'restartApplication' }); if (result.type !== 'restartApplication') throw new Error('Unexpected setup response'); },
    async startEmbeddedProvision() { const result = await setup({ type: 'startEmbeddedProvision' }); if (result.type !== 'startEmbeddedProvision') throw new Error('Unexpected setup response'); },
    async cancelEmbeddedProvision() { const result = await setup({ type: 'cancelEmbeddedProvision' }); if (result.type !== 'cancelEmbeddedProvision') throw new Error('Unexpected setup response'); },
    async getEmbeddedConnectionInfo() { const result = await setup({ type: 'getEmbeddedConnectionInfo' }); if (result.type !== 'getEmbeddedConnectionInfo') throw new Error('Unexpected setup response'); return result.info; },
    async changeEmbeddedPassword(password) { const result = await setup({ type: 'changeEmbeddedPassword', password }); if (result.type !== 'changeEmbeddedPassword') throw new Error('Unexpected setup response'); },
    async saveEmbeddedSetup(attachmentRoot, agentWorkspace) { const result = await setup({ type: 'saveEmbeddedSetup', attachmentRoot, agentWorkspace }); if (result.type !== 'saveEmbeddedSetup') throw new Error('Unexpected setup response'); return { saved: result.saved, restartRequired: result.restartRequired }; },
    onSetupProgress(callback) {
      const listener = (_event: unknown, payload: unknown) => { const parsed = SetupProgressEventSchema.safeParse(payload); if (parsed.success) callback(parsed.data); };
      transport.on(SETUP_PROGRESS_CHANNEL, listener);
      return () => transport.removeListener(SETUP_PROGRESS_CHANNEL, listener);
    },
    onSnapshot(callback) {
      const listener = (_event: unknown, payload: unknown) => { const parsed = AppSnapshotSchema.safeParse(payload); if (parsed.success) callback(parsed.data); };
      transport.on('line-agent:snapshot', listener);
      return () => transport.removeListener('line-agent:snapshot', listener);
    },
    onEvent(callback) {
      const listener = (_event: unknown, payload: unknown) => { const parsed = IpcEventSchema.safeParse(payload); if (parsed.success) callback(parsed.data); };
      transport.on('line-agent:event', listener);
      return () => transport.removeListener('line-agent:event', listener);
    },
  });
}
