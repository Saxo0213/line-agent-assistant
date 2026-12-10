import { z } from 'zod';
import { CHAT_EXTRA_FOLDER_DESCRIPTION_MAX, ChatExtraFolderResultSchema, ChatExtraFolderStatusSchema } from './attachment-storage.js';
import { isLineServerErrorCode } from './line-server-error.js';
import { CONTACT_RELATIONS } from './worker-v2.js';
import { ATTACHMENT_BLOCK_REASONS } from './attachment-block.js';
import { AgentAttachmentSummarySchema, AgentAttachmentUploadsSchema, AgentCliProviderSchema, AgentEventSchema, AgentProviderSchema } from './agent.js';
import { AgentStatusIconsSchema } from './agent-status-icons.js';
import { AgentPersonaSchema } from './agent-persona.js';
import { AccountSourceIdSchema, AccountSourceLabelSchema, AgentAccountSourceSchema, AgentAccountSourceUsageSchema } from './agent-account-sources.js';
import { AGENT_MCP_MAX_CHATS_PER_SERVER, AgentExtensionToolsSchema, AgentExtensionsStateSchema, AgentMcpImportListingSchema, AgentMcpImportResultSchema, AgentMcpImportSelectionSchema, AgentMcpLoginResultSchema, AgentMcpServerChatSchema, AgentMcpServerInputSchema, AgentMcpServerSummarySchema } from './agent-extensions.js';
import { AgentScheduleCreateInputSchema, AgentScheduleListRunsInputSchema, AgentScheduleListTargetsInputSchema, AgentSchedulePreviewNewMessagesInputSchema, AgentSchedulePreviewNewMessagesOutputSchema, AgentScheduleRunSchema, AgentScheduleSchema, AgentScheduleTargetOptionSchema, AgentScheduleUpdatePatchSchema } from './agent-schedule.js';
import { AGENT_STATUS_ROTATION_INTERVAL_SECONDS_MAX, AGENT_STATUS_ROTATION_INTERVAL_SECONDS_MIN } from './agent-status-rotation.js';
import { DownloadBridgeIntervalsSchema } from './download-bridge-intervals.js';
import { AgentResidentLimitsSchema } from './agent-resident-limits.js';
import { AutoResponderRuleSchema, AutoResponderSettingsSchema, validateAutoresponderConfig } from './autoresponder.js';
import { AccountModeSchema, ChatTypeSchema, ConversationKeySchema, LineTransportKindSchema, TalkConversationKeySchema, WritableConversationKeySchema } from './account.js';
import { ChromeLtsmInstallResultSchema, ChromeLtsmStatusSchema, ChromeLtsmUnavailableStatusSchema } from './chrome-login.js';
import { MentionRangeSchema, MessageContentSchema, MessageKindSchema, OutgoingMentionSchema, OUTGOING_MENTIONS_MAX, outgoingMentionIdsIssue, outgoingMentionsIssue, SticonRangeSchema } from './line.js';
import {
  AgentPermissionsViewSchema,
  ChatFolderChatTypeSchema,
  ChatFolderSummarySchema,
  SetAgentFolderLinkInputSchema,
  SetAgentPermissionInputSchema,
  SetAgentGroupAdminInputSchema,
  AgentPermissionDefaultsViewSchema,
  SetAgentPermissionDefaultInputSchema,
  SetAgentExecutionPolicyInputSchema,
  AgentExecutionPolicySchema,
  AgentToolAllowlistEntrySchema,
} from './agent-permissions.js';
import { ChatNotesChatSchema, ChatNotesSaveResultSchema, ChatNotesVersionTextSchema, ChatNotesViewSchema } from './chat-work-notes.js';
import { AgentTaskDetailSchema, AgentTaskGetInputSchema, AgentTaskListFilterSchema, AgentTaskListResultSchema } from './agent-task-view.js';
import { TodoAddFromAdminInputSchema, TodoJudgeSettingsSchema, TodoListFilterSchema, TodoPageSchema, TodoSchema, TodoSettableStatusSchema } from './todos.js';
import {
  AcpBotApproveRequestSchema, AcpBotApproveResultSchema, AcpBotDeleteRequestSchema, AcpBotDeleteResultSchema, AcpBotListRequestSchema,
  AcpBotListResultSchema, AcpBotRejectRequestSchema, AcpBotRejectResultSchema, AcpBotSaveRequestSchema, AcpBotSaveResultSchema,
  AcpBotStopRequestSchema, AcpBotStopResultSchema, AcpBotTestRequestSchema, AcpBotTestResultSchema,
} from './acp-bot.js';
import { ListCommunityMembersRequestSchema, ListCommunityMembersResultSchema, SetCommunityMemberGrantRequestSchema, SetCommunityMemberGrantResultSchema } from './community-grants.js';
import { ProjectFolderBindInputSchema, ProjectFolderBindStatusSchema, ProjectFolderChatInputSchema, ProjectFolderEntrySchema, ProjectFolderUnbindInputSchema } from './project-folders.js';
import {
  McpServerStatusSchema,
  McpToolInputUnionSchema,
  McpToolNameSchema,
  McpToolOutputUnionSchema,
  McpLocalClientKindSchema,
  McpLocalClientStatusSchema,
} from './mcp.js';

const IdSchema = z.string().min(1);
export const MessageSearchScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('agent') }),
  z.strictObject({ kind: z.literal('account'), accountId: IdSchema }),
  z.strictObject({ kind: z.literal('all') }),
]);
export type MessageSearchScope = z.infer<typeof MessageSearchScopeSchema>;

const TimestampSchema = z.iso.datetime({ offset: true });
const RequestIdSchema = z.strictObject({ requestId: IdSchema });
/** Daily call limit of the Jev judge: a whole number from 1 to 1,000,000, or null for no limit. */
const JevDailyLimitSchema = z.number().int().min(1).max(1_000_000).nullable();
/** The status of the Jev settings card. The API key is never in it. */
const JevStatusFields = {
  enabled: z.boolean(),
  hasKey: z.boolean(),
  dailyLimit: JevDailyLimitSchema,
  usage: z.strictObject({
    dayCalls: z.number().int().min(0), dayInputTokens: z.number().int().min(0),
    monthCalls: z.number().int().min(0), monthInputTokens: z.number().int().min(0),
    lastCode: z.string().min(1).max(128).nullable(), lastAt: z.string().min(1).max(64).nullable(),
  }),
};
export type JevSettingsStatus = z.infer<z.ZodObject<typeof JevStatusFields>>;
const PageSchema = z.strictObject({ before: IdSchema.nullable(), limit: z.number().int().min(1).max(100) });
const ChatResourceCursorSchema = z.string().max(2048).nullable();
export const ChatResourceNoteSchema = z.strictObject({ postId: IdSchema.max(256), createdTime: z.number().nullable(), text: z.string().max(262144).nullable(),
  content: z.record(z.string(), z.unknown()).optional() });
export const ChatResourceAlbumSchema = z.strictObject({ albumId: IdSchema.max(256), chatId: IdSchema.max(256), title: z.string().max(20000).nullable(),
  photoCount: z.number().int().min(0).max(100000).nullable(), createTime: z.number().nullable(), updateTime: z.number().nullable(),
  coverPhotoIds: z.array(IdSchema.max(256)).max(3).optional() });
export const ChatResourcePhotoSchema = z.strictObject({ photoId: IdSchema.max(256), oid: IdSchema.max(256), prefix: z.string().max(512),
  shotTime: z.number().nullable(), width: z.number().int().min(0).nullable(), height: z.number().int().min(0).nullable() });
export const AlbumFailureContextSchema = z.strictObject({
  action: z.enum(['album_list', 'album_photos', 'photo_download']),
  stage: z.enum(['resource_read', 'pagination', 'archive_contains', 'archive_write', 'archive_scan']),
  code: z.enum(['ALBUM_RECONCILIATION_FAILED', 'ALBUM_ARCHIVE_INCOMPLETE', 'ALBUM_PHOTO_CURSOR_LOOP']),
});
export type AlbumFailureContextDto = z.infer<typeof AlbumFailureContextSchema>;
export type ChatResourceNote = z.infer<typeof ChatResourceNoteSchema>;
export type ChatResourceAlbum = z.infer<typeof ChatResourceAlbumSchema>;
export type ChatResourcePhoto = z.infer<typeof ChatResourcePhotoSchema>;
export const AgentJobSearchCursorSchema = z.strictObject({ createdAt: TimestampSchema, jobId: IdSchema });
export const AgentJobSearchQuerySchema = z.strictObject({
  keyword: z.string().max(500).optional(), searchPrompt: z.boolean(), searchReply: z.boolean(),
  provider: AgentProviderSchema.optional(), status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted']).optional(),
  createdFrom: TimestampSchema.optional(), createdToExclusive: TimestampSchema.optional(),
  limit: z.number().int().min(1).max(100), cursor: AgentJobSearchCursorSchema.optional(),
}).superRefine((query, context) => {
  if (query.keyword?.trim() && !query.searchPrompt && !query.searchReply) {
    context.addIssue({ code: 'custom', message: 'Select prompt or reply search', path: ['searchPrompt'] });
  }
  if (query.createdFrom && query.createdToExclusive && Date.parse(query.createdFrom) >= Date.parse(query.createdToExclusive)) {
    context.addIssue({ code: 'custom', message: 'Invalid creation date range', path: ['createdToExclusive'] });
  }
});
export type AgentJobSearchQuery = z.infer<typeof AgentJobSearchQuerySchema>;

export const LineMediaTargetSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('account'), accountId: IdSchema }),
  /** A LINE profile picture by its path (contact lookup). Main serves it only from a LINE picture origin, through the avatar disk cache. */
  z.strictObject({ type: z.literal('profilePicture'), picturePath: z.string().min(1).max(2048) }),
  z.strictObject({ type: z.literal('conversation') }).merge(ConversationKeySchema),
  z.strictObject({ type: z.literal('member'), memberId: IdSchema }).merge(ConversationKeySchema),
  z.strictObject({ type: z.literal('sticker'), accountId: IdSchema, chatType: ChatTypeSchema, chatId: IdSchema, messageId: IdSchema }),
  z.strictObject({ type: z.literal('sticon'), accountId: IdSchema, chatType: ChatTypeSchema, chatId: IdSchema, messageId: IdSchema,
    index: z.number().int().nonnegative().max(63) }),
  z.strictObject({ type: z.literal('attachment'), accountId: IdSchema, chatType: ChatTypeSchema, chatId: IdSchema, attachmentId: IdSchema }),
  z.strictObject({ type: z.literal('albumPhoto'), accountId: IdSchema, chatType: ChatTypeSchema, chatId: IdSchema, albumId: IdSchema, photoId: IdSchema }),
  /** Paid-reaction icon: served only when the message really carries that reaction; same sticon source and disk cache. */
  z.strictObject({ type: z.literal('reaction'), accountId: IdSchema, chatType: ChatTypeSchema, chatId: IdSchema, messageId: IdSchema,
    productId: z.string().regex(/^[0-9a-f]{24}$/), emojiId: z.string().regex(/^[0-9]{1,6}$/) }),
]);
export type LineMediaTarget = z.infer<typeof LineMediaTargetSchema>;

/** Operator answer to a pending Agent tool approval card. What gets remembered is derived by Main, never by the renderer. */
export const AgentApprovalDecisionSchema = z.enum(['once', 'session', 'always', 'deny']);
export type AgentApprovalDecision = z.infer<typeof AgentApprovalDecisionSchema>;
export const AgentApprovalOutcomeSchema = z.enum(['allowed', 'denied', 'timeout', 'cancelled']);
export type AgentApprovalOutcome = z.infer<typeof AgentApprovalOutcomeSchema>;
/** Error-result codes of decideAgentApproval. */
export const AgentApprovalErrorCodeSchema = z.enum(['APPROVAL_NOT_PENDING', 'APPROVAL_REMEMBER_UNAVAILABLE']);
/** Global pending bound held by the Main approval broker. */
export const MAX_PENDING_AGENT_APPROVALS = 32;
/**
 * A Bash summary is the whole command and is never truncated (the operator approves exactly what runs); commands
 * longer than the remember limit (2000) are still shown but cannot be remembered. An event beyond this bound is
 * dropped by the preload validator, so the request fails closed by timing out to deny.
 */
export const PendingAgentApprovalSchema = z.strictObject({
  approvalId: IdSchema,
  jobId: IdSchema,
  tool: z.string().min(1).max(128),
  summary: z.string().max(100_000),
  deadline: TimestampSchema,
  canRemember: z.boolean(),
});
export type PendingAgentApproval = z.infer<typeof PendingAgentApprovalSchema>;

export const IpcRequestSchema = z.discriminatedUnion('type', [
  RequestIdSchema.extend({ type: z.literal('getSnapshot') }),
  RequestIdSchema.extend({ type: z.literal('reportRendererFailure') }),
  RequestIdSchema.extend({ type: z.literal('searchAgentJobs'), query: AgentJobSearchQuerySchema }),
  /** `lineTransport` selects the login method of the slot that this login reserves. If absent, the slot keeps its method (DESKTOPWIN for a new slot). */
  RequestIdSchema.extend({ type: z.literal('lineAddAccountQr'), lineTransport: LineTransportKindSchema.optional() }),
  RequestIdSchema.extend({ type: z.literal('lineLoginQr'), accountId: IdSchema, lineTransport: LineTransportKindSchema.optional() }),
  RequestIdSchema.extend({ type: z.literal('lineReplaceAgentQr'), accountId: IdSchema, lineTransport: LineTransportKindSchema.optional() }),
  RequestIdSchema.extend({ type: z.literal('lineLogout'), accountId: IdSchema }),
  RequestIdSchema.extend({ type: z.literal('refreshLineAvatar'), accountId: IdSchema }),
  RequestIdSchema.extend({ type: z.literal('lineSetAutoLogin'), accountId: IdSchema, enabled: z.boolean() }),
  RequestIdSchema.extend({ type: z.literal('lineBeginAdminPairing'), accountId: IdSchema }),
  /** Starts the two-stage administrator change. `accountId` is the Agent account. */
  RequestIdSchema.extend({ type: z.literal('lineBeginAdminChange'), accountId: IdSchema }),
  RequestIdSchema.extend({ type: z.literal('lineCancelAdminChange'), accountId: IdSchema }),
  /** Primary Admin download bridge. `accountId` is the Primary Admin account. */
  RequestIdSchema.extend({ type: z.literal('adminDownloadBridgeStart'), accountId: IdSchema,
    /** True: open a visible Chrome on the download profile to install the extension from the Web Store (no login start). */
    installExtension: z.boolean().optional() }),
  RequestIdSchema.extend({ type: z.literal('adminDownloadBridgeRefreshQr'), accountId: IdSchema }),
  RequestIdSchema.extend({ type: z.literal('adminDownloadBridgeClear'), accountId: IdSchema }),
  /** Turns the automatic download of new External Monitor attachments on or off. */
  RequestIdSchema.extend({ type: z.literal('adminDownloadBridgeSetAutoDownload'), accountId: IdSchema, enabled: z.boolean() }),
  /** Sets the intervals between two non-live bridge downloads, for each kind. A live new-message download never waits. */
  RequestIdSchema.extend({ type: z.literal('adminDownloadBridgeSetIntervals'), accountId: IdSchema, intervals: DownloadBridgeIntervalsSchema }),
  /** Allows or blocks every Chrome extension download of the bridge. Off by default. */
  RequestIdSchema.extend({ type: z.literal('adminDownloadBridgeSetDownloadEnabled'), accountId: IdSchema, enabled: z.boolean() }),
  RequestIdSchema.extend({ type: z.literal('lineStart'), accountId: IdSchema }),
  RequestIdSchema.extend({ type: z.literal('getChromeLoginAvailability') }),
  RequestIdSchema.extend({ type: z.literal('detectChromeLtsm') }),
  /** Main opens the native folder picker. The renderer does not give a path. */
  RequestIdSchema.extend({ type: z.literal('chooseChromeLtsmFolder') }),
  RequestIdSchema.extend({ type: z.literal('openChromeExtensionStore') }),
  RequestIdSchema.extend({ type: z.literal('externalImportStart'), accountId: IdSchema }),
  RequestIdSchema.extend({ type: z.literal('externalImportStop'), accountId: IdSchema }),
  /** Cancels an unfinished first import and deletes the data that this import wrote. */
  RequestIdSchema.extend({ type: z.literal('externalImportCancel'), accountId: IdSchema }),
  RequestIdSchema.extend({ type: z.literal('previewExternalAdminBinding') }),
  /** `importHistory` false binds the administrator and does not start the first import. Absent means true. */
  RequestIdSchema.extend({ type: z.literal('startExternalMonitorAsAdmin'), mid: z.string().regex(/^u[0-9a-f]{32}$/), importHistory: z.boolean().optional() }),
  RequestIdSchema.extend({ type: z.literal('officialLineApproveSigner') }),
  RequestIdSchema.merge(TalkConversationKeySchema).extend({ type: z.literal('lineSyncHistory'), cursor: IdSchema.nullable(),
    limit: z.number().int().min(1).max(100).default(50) }),
  // The shared Agent room belongs to the operator, not to a LINE account: none of these calls carries an account.
  // The prompt may be empty only when files are attached (Main then stores the default attachment prompt).
  RequestIdSchema.extend({ type: z.literal('submitAgentRoomPrompt'), provider: AgentProviderSchema, prompt: z.string(),
    attachments: AgentAttachmentUploadsSchema.optional() })
    .refine((request) => request.prompt.trim().length > 0 || (request.attachments?.length ?? 0) > 0, { message: 'Prompt or attachment required', path: ['prompt'] }),
  RequestIdSchema.extend({ type: z.literal('stopAgentRoomJob'), jobId: IdSchema }),
  RequestIdSchema.extend({ type: z.literal('retryAgentRoomJob'), jobId: IdSchema }),
  RequestIdSchema.extend({ type: z.literal('getAgentRoomJobEvents'), jobId: IdSchema }),
  RequestIdSchema.merge(ConversationKeySchema).merge(PageSchema).extend({ type: z.literal('listMessages') }),
  RequestIdSchema.merge(ConversationKeySchema).merge(PageSchema).extend({ type: z.literal('listAttachments') }),
  RequestIdSchema.merge(ConversationKeySchema).extend({ type: z.literal('listChatNotes'), cursor: ChatResourceCursorSchema }),
  RequestIdSchema.merge(ConversationKeySchema).extend({ type: z.literal('getChatNote'), postId: IdSchema.max(256) }),
  RequestIdSchema.merge(ConversationKeySchema).extend({ type: z.literal('listChatAlbums'), cursor: ChatResourceCursorSchema, refresh: z.boolean().optional() }),
  RequestIdSchema.merge(ConversationKeySchema).extend({ type: z.literal('listChatAlbumPhotos'), albumId: IdSchema.max(256), cursor: ChatResourceCursorSchema, refresh: z.boolean().optional() }),
  RequestIdSchema.merge(ConversationKeySchema).extend({ type: z.literal('downloadChatAlbumPhoto'), albumId: IdSchema.max(256), photoId: IdSchema.max(256),
    oid: IdSchema.max(256), prefix: z.enum(['album/a', 'album/v']) }),
  RequestIdSchema.merge(ConversationKeySchema).extend({ type: z.literal('openChatAlbum'), albumId: IdSchema.max(256) }),
  RequestIdSchema.merge(ConversationKeySchema).extend({ type: z.literal('openReadableChatAlbumFolder'), albumId: IdSchema.max(256) }),
  RequestIdSchema.extend({ type: z.literal('cancelChatResourceRequest'), targetRequestId: IdSchema }),
  RequestIdSchema.merge(WritableConversationKeySchema).extend({ type: z.literal('sendText'), text: z.string().min(1),
    mentions: z.array(OutgoingMentionSchema).max(OUTGOING_MENTIONS_MAX).optional() }),
  RequestIdSchema.merge(WritableConversationKeySchema).extend({ type: z.literal('replyText'), replyToMessageId: IdSchema, text: z.string().min(1),
    mentions: z.array(OutgoingMentionSchema).max(OUTGOING_MENTIONS_MAX).optional() }),
  RequestIdSchema.merge(WritableConversationKeySchema).extend({ type: z.literal('sendManualMedia'),
    files: AgentAttachmentUploadsSchema.min(1) }),
  RequestIdSchema.merge(ConversationKeySchema).extend({ type: z.literal('unsendMessage'), messageId: z.string().regex(/^(?:0|[1-9][0-9]*)$/) }),
  /** A manual reaction on one message. UNDO removes the own reaction. Main applies the same checks as a manual send. */
  RequestIdSchema.merge(TalkConversationKeySchema).extend({ type: z.literal('reactMessage'), messageId: z.string().regex(/^(?:0|[1-9][0-9]*)$/),
    reaction: z.enum(['NICE', 'AMAZING', 'FUN', 'LOVE', 'SAD', 'OMG', 'UNDO']) }),
  /** Add the sender of a chat as a LINE friend. Main chooses the basis from the chat; the renderer never sends a basis or a ticket. */
  RequestIdSchema.merge(ConversationKeySchema).extend({ type: z.literal('addFriendFromChat'), targetMid: z.string().regex(/^u[0-9a-f]{32}$/) }),
  /** Read what the member card of a group or room chat needs: the contact relation of the target and whether the add-friend button shows. */
  RequestIdSchema.merge(ConversationKeySchema).extend({ type: z.literal('readChatMemberCard'), targetMid: z.string().regex(/^u[0-9a-f]{32}$/) }),
  RequestIdSchema.extend({ type: z.literal('setLineAddFriendBasis'), enabled: z.boolean() }),
  RequestIdSchema.extend({ type: z.literal('getManualUnsendWindow') }),
  RequestIdSchema.extend({ type: z.literal('setManualUnsendWindow'), window: z.enum(['1h', '7d']) }),
  RequestIdSchema.extend({ type: z.literal('getLineLegyEncrypted') }),
  RequestIdSchema.extend({ type: z.literal('setLineLegyEncrypted'), enabled: z.boolean() }),
  RequestIdSchema.extend({ type: z.literal('getLineSquareReceive') }),
  RequestIdSchema.extend({ type: z.literal('setLineSquareReceive'), enabled: z.boolean() }),
  RequestIdSchema.extend({ type: z.literal('getAgentResidentLimits') }),
  RequestIdSchema.extend({ type: z.literal('setAgentResidentLimits'), limits: AgentResidentLimitsSchema }),
  /** Friends tab opened: one conversation catalog refresh from LINE. Main allows one for each account in 60 seconds. */
  RequestIdSchema.extend({ type: z.literal('refreshLineCatalog'), accountId: IdSchema }),
  RequestIdSchema.extend({ type: z.literal('getAgentPersona') }),
  RequestIdSchema.extend({ type: z.literal('setAgentPersona'), persona: AgentPersonaSchema }),
  RequestIdSchema.merge(WritableConversationKeySchema).extend({ type: z.literal('stopJob'), jobId: IdSchema }),
  RequestIdSchema.merge(WritableConversationKeySchema).extend({ type: z.literal('retryJob'), jobId: IdSchema }),
  RequestIdSchema.merge(WritableConversationKeySchema).extend({ type: z.literal('newSession'), provider: AgentProviderSchema }),
  RequestIdSchema.merge(WritableConversationKeySchema).extend({ type: z.literal('getJobEvents'), jobId: IdSchema }),
  RequestIdSchema.extend({ type: z.literal('searchMessages'), query: z.strictObject({ key: ConversationKeySchema.optional(), accountId: IdSchema.optional(), scope: MessageSearchScopeSchema.optional(), senderId: IdSchema.optional(), text: z.string().optional(), from: TimestampSchema.optional(), to: TimestampSchema.optional(), hasAttachment: z.boolean().optional(), attachmentKind: z.enum(['image', 'video', 'audio', 'file']).optional(), limit: z.number().int().positive().max(500) }) }),
  RequestIdSchema.extend({ type: z.literal('openExternalUrl'), url: z.string().min(1).max(8192) }),
  RequestIdSchema.extend({ type: z.literal('openAttachment'), attachmentId: IdSchema }),
  RequestIdSchema.merge(ConversationKeySchema).extend({ type: z.literal('openStoredAttachmentsFolder') }),
  RequestIdSchema.merge(WritableConversationKeySchema).extend({ type: z.literal('listChatExtraFolders') }),
  RequestIdSchema.merge(WritableConversationKeySchema).extend({ type: z.literal('addChatExtraFolder'), name: z.string().trim().min(1).max(1024),
    description: z.string().max(CHAT_EXTRA_FOLDER_DESCRIPTION_MAX) }),
  RequestIdSchema.merge(WritableConversationKeySchema).extend({ type: z.literal('removeChatExtraFolder'), folderId: z.uuid() }),
  RequestIdSchema.merge(WritableConversationKeySchema).extend({ type: z.literal('setChatExtraFolderDescription'), folderId: z.uuid(),
    description: z.string().max(CHAT_EXTRA_FOLDER_DESCRIPTION_MAX) }),
  RequestIdSchema.merge(WritableConversationKeySchema).extend({ type: z.literal('retryChatExtraFolders') }),
  RequestIdSchema.merge(WritableConversationKeySchema).extend({ type: z.literal('openChatExtraFolder'), folderId: z.uuid() }),
  // C5: a community row downloads like a Talk row, so this request takes a writable key (community, no thread).
  RequestIdSchema.merge(WritableConversationKeySchema).extend({ type: z.literal('downloadAttachment'), attachmentId: IdSchema }),
  RequestIdSchema.extend({ type: z.literal('revealAttachment'), attachmentId: IdSchema }),
  RequestIdSchema.extend({ type: z.literal('resolveFileTypeIcon'), extension: z.string().regex(/^[a-z0-9]{1,12}$/) }),
  RequestIdSchema.extend({ type: z.literal('subscribeEvents'), topics: z.array(z.enum(['snapshot', 'agentEvent', 'message', 'attachment', 'control', 'health'])).min(1) }),
  RequestIdSchema.merge(WritableConversationKeySchema).extend({ type: z.literal('setConversationAgent'), enabled: z.boolean(), provider: AgentProviderSchema }),
  RequestIdSchema.extend({ type: z.literal('switchControl'), accountId: IdSchema, expectedEpoch: z.number().int().nonnegative() }),
  RequestIdSchema.extend({ type: z.literal('setDefaultAgent'), provider: AgentProviderSchema }),
  RequestIdSchema.extend({ type: z.literal('setWorkspace'), workspacePath: z.string().min(1) }),
  RequestIdSchema.extend({ type: z.literal('getConversationSettings') }),
  RequestIdSchema.extend({ type: z.literal('setConversationSettings'), settings: z.strictObject({
    attachmentAutoAttemptLimit: z.number().int().min(3).max(10), showAgentStatusMarkers: z.boolean(), agentStatusIcons: AgentStatusIconsSchema,
    agentStatusRotationIntervalSeconds: z.number().int().min(AGENT_STATUS_ROTATION_INTERVAL_SECONDS_MIN).max(AGENT_STATUS_ROTATION_INTERVAL_SECONDS_MAX),
  }) }),
  RequestIdSchema.extend({ type: z.literal('getAutoResponderSettings') }),
  z.strictObject({ type: z.literal('setAutoResponderSettings'), requestId: IdSchema,
    expectedVersion: z.number().int().nonnegative(), displayName: z.string().min(1).max(80), fallback: z.string().min(1).max(2000),
    rules: z.array(AutoResponderRuleSchema).max(50) }).superRefine((value, context) => {
      const error = validateAutoresponderConfig(value);
      if (error) context.addIssue({ code: 'custom', message: error });
    }),
  RequestIdSchema.extend({ type: z.literal('agentLogin'), provider: AgentCliProviderSchema }),
  RequestIdSchema.extend({ type: z.literal('agentLogout'), provider: AgentCliProviderSchema }),
  RequestIdSchema.extend({ type: z.literal('agentRefreshStatus'), provider: AgentProviderSchema }),
  RequestIdSchema.extend({ type: z.literal('agentSourceAdd'), provider: AgentCliProviderSchema, label: AccountSourceLabelSchema }),
  RequestIdSchema.extend({ type: z.literal('agentSourceRename'), id: AccountSourceIdSchema, label: AccountSourceLabelSchema }),
  RequestIdSchema.extend({ type: z.literal('agentSourceRemove'), id: AccountSourceIdSchema }),
  RequestIdSchema.extend({ type: z.literal('agentSourceSetDefault'), provider: AgentCliProviderSchema, id: AccountSourceIdSchema }),
  RequestIdSchema.extend({ type: z.literal('agentSourceMove'), id: AccountSourceIdSchema, direction: z.enum(['up', 'down']) }),
  RequestIdSchema.extend({ type: z.literal('agentSourceSetFallback'), id: AccountSourceIdSchema, enabled: z.boolean() }),
  RequestIdSchema.extend({ type: z.literal('agentSourceSetAutoFailover'), enabled: z.boolean() }),
  RequestIdSchema.extend({ type: z.literal('agentSourceLogin'), id: AccountSourceIdSchema }),
  RequestIdSchema.extend({ type: z.literal('agentSourceLogout'), id: AccountSourceIdSchema }),
  RequestIdSchema.extend({ type: z.literal('agentSourceRefresh'), id: AccountSourceIdSchema }),
  RequestIdSchema.extend({ type: z.literal('agentSourceUsage'), id: AccountSourceIdSchema, force: z.boolean() }),
  RequestIdSchema.extend({ type: z.literal('mcpGetStatus') }),
  RequestIdSchema.extend({ type: z.literal('mcpLocalClientStatus') }),
  RequestIdSchema.extend({ type: z.literal('mcpLocalClientConnect'), client: McpLocalClientKindSchema }),
  RequestIdSchema.extend({ type: z.literal('mcpLocalClientDisconnect'), client: McpLocalClientKindSchema }),
  RequestIdSchema.extend({ type: z.literal('mcpCallInternalTool'), tool: McpToolInputUnionSchema }),
  RequestIdSchema.extend({ type: z.literal('getAgentPermissions'), accountId: IdSchema }),
  RequestIdSchema.extend({ type: z.literal('getAgentPermissionDefaults') }),
  RequestIdSchema.merge(SetAgentPermissionDefaultInputSchema).extend({ type: z.literal('setAgentPermissionDefault') }),
  RequestIdSchema.extend({ type: z.literal('revokeAgentWhitelistUser'), accountId: IdSchema, targetMid: IdSchema.max(512) }),
  RequestIdSchema.merge(SetAgentPermissionInputSchema).extend({ type: z.literal('setAgentPermission') }),
  RequestIdSchema.merge(SetAgentGroupAdminInputSchema).extend({ type: z.literal('setAgentGroupAdmin') }),
  RequestIdSchema.extend({ type: z.literal('getAgentExecutionPolicy') }),
  RequestIdSchema.merge(SetAgentExecutionPolicyInputSchema).extend({ type: z.literal('setAgentExecutionPolicy') }),
  RequestIdSchema.extend({ type: z.literal('listAgentToolAllowlist') }),
  RequestIdSchema.extend({ type: z.literal('removeAgentToolAllowlistEntry'), id: z.uuid() }),
  RequestIdSchema.extend({ type: z.literal('clearAgentToolAllowlist') }),
  RequestIdSchema.extend({ type: z.literal('decideAgentApproval'), approvalId: IdSchema, decision: AgentApprovalDecisionSchema }),
  RequestIdSchema.extend({ type: z.literal('listPendingAgentApprovals') }),
  RequestIdSchema.merge(SetAgentFolderLinkInputSchema).extend({ type: z.literal('setAgentFolderLink') }),
  RequestIdSchema.extend({ type: z.literal('createChatFolder'), accountId: IdSchema, chatType: ChatFolderChatTypeSchema, chatId: IdSchema }),
  RequestIdSchema.extend({ type: z.literal('openChatFolder'), folderId: z.uuid() }),
  RequestIdSchema.merge(ProjectFolderChatInputSchema).extend({ type: z.literal('listProjectFolders') }),
  RequestIdSchema.extend({ type: z.literal('chooseProjectFolder') }),
  RequestIdSchema.merge(ProjectFolderBindInputSchema).extend({ type: z.literal('bindProjectFolder') }),
  RequestIdSchema.merge(ProjectFolderUnbindInputSchema).extend({ type: z.literal('unbindProjectFolder') }),
  RequestIdSchema.extend({ type: z.literal('listAgentSchedules') }),
  RequestIdSchema.extend({ type: z.literal('createAgentSchedule'), schedule: AgentScheduleCreateInputSchema }),
  RequestIdSchema.extend({ type: z.literal('updateAgentSchedule'), scheduleId: z.uuid(), patch: AgentScheduleUpdatePatchSchema }),
  RequestIdSchema.extend({ type: z.literal('deleteAgentSchedule'), scheduleId: z.uuid() }),
  RequestIdSchema.merge(AgentScheduleListRunsInputSchema).extend({ type: z.literal('listAgentScheduleRuns') }),
  RequestIdSchema.merge(AgentScheduleListTargetsInputSchema).extend({ type: z.literal('listAgentScheduleTargets') }),
  RequestIdSchema.extend({ type: z.literal('previewAgentScheduleNewMessages'), preview: AgentSchedulePreviewNewMessagesInputSchema }),
  RequestIdSchema.extend({ type: z.literal('getAgentExtensions') }),
  RequestIdSchema.extend({ type: z.literal('saveAgentMcpServer'), server: AgentMcpServerInputSchema }),
  RequestIdSchema.extend({ type: z.literal('deleteAgentMcpServer'), serverId: z.uuid() }),
  RequestIdSchema.extend({ type: z.literal('setAgentMcpServerEnabled'), serverId: z.uuid(), enabled: z.boolean() }),
  RequestIdSchema.extend({ type: z.literal('confirmAgentMcpServer'), serverId: z.uuid() }),
  RequestIdSchema.extend({ type: z.literal('setAgentExtensionTools'), tools: AgentExtensionToolsSchema }),
  RequestIdSchema.extend({ type: z.literal('listAgentMcpImportCandidates') }),
  RequestIdSchema.extend({ type: z.literal('importAgentMcpServers'), items: z.array(AgentMcpImportSelectionSchema).min(1).max(64) }),
  RequestIdSchema.extend({ type: z.literal('listAgentMcpServerChats'), serverId: z.uuid() }),
  RequestIdSchema.extend({ type: z.literal('setAgentMcpServerChats'), serverId: z.uuid(), chats: z.array(AgentMcpServerChatSchema).max(AGENT_MCP_MAX_CHATS_PER_SERVER) }),
  RequestIdSchema.extend({ type: z.literal('loginAgentMcpServer'), serverId: z.uuid() }),
  // Chat work notes (the 筆記 window of the chat header). A save writes a new version with the author `admin`; a restore saves an old text.
  RequestIdSchema.merge(ChatNotesChatSchema).extend({ type: z.literal('getChatWorkNotes') }),
  RequestIdSchema.merge(ChatNotesChatSchema).extend({ type: z.literal('getChatWorkNoteVersion'), version: z.number().int().positive() }),
  RequestIdSchema.merge(ChatNotesChatSchema).extend({ type: z.literal('saveChatWorkNote'), text: z.string(), baseVersion: z.number().int().min(0) }),
  // Agent tasks (the 委派任務 page). Read only; local data; none of these requests reaches LINE.
  RequestIdSchema.merge(AgentTaskListFilterSchema).extend({ type: z.literal('listAgentTasks') }),
  RequestIdSchema.merge(AgentTaskGetInputSchema).extend({ type: z.literal('getAgentTask') }),
  // Group todo list (the 待辦 page). Local data only; none of these requests reaches LINE.
  RequestIdSchema.merge(TodoListFilterSchema).extend({ type: z.literal('listTodos') }),
  RequestIdSchema.merge(TodoAddFromAdminInputSchema).extend({ type: z.literal('addTodo') }),
  RequestIdSchema.extend({ type: z.literal('updateTodo'), todoId: z.uuid(), status: TodoSettableStatusSchema }),
  RequestIdSchema.extend({ type: z.literal('setTodoPinned'), todoId: z.uuid(), pinned: z.boolean() }),
  RequestIdSchema.extend({ type: z.literal('getTodoOpenCount') }),
  RequestIdSchema.extend({ type: z.literal('getTodoAutoCapture') }),
  RequestIdSchema.extend({ type: z.literal('setTodoAutoCapture'), enabled: z.boolean() }),
  RequestIdSchema.extend({ type: z.literal('getTodoJudgeSettings') }),
  RequestIdSchema.extend({ type: z.literal('setTodoJudgeSettings'), settings: TodoJudgeSettingsSchema }),
  // Jev task-message judge (Settings > 助理). The API key is stored in the main process only and is never returned.
  RequestIdSchema.extend({ type: z.literal('getJevSettings') }),
  RequestIdSchema.extend({ type: z.literal('setJevApiKey'), apiKey: z.string().trim().min(1).max(512) }),
  RequestIdSchema.extend({ type: z.literal('disableJev') }),
  RequestIdSchema.extend({ type: z.literal('setJevDailyLimit'), dailyLimit: JevDailyLimitSchema }),
  // ACP external bots (Settings > Agent > ACP Bot). Approval is possible here only, never by a LINE message or an MCP call.
  RequestIdSchema.extend({ type: z.literal('acpBotList'), ...AcpBotListRequestSchema.shape }),
  RequestIdSchema.extend({ type: z.literal('acpBotSave'), ...AcpBotSaveRequestSchema.shape }),
  RequestIdSchema.extend({ type: z.literal('acpBotDelete'), ...AcpBotDeleteRequestSchema.shape }),
  RequestIdSchema.extend({ type: z.literal('acpBotTest'), ...AcpBotTestRequestSchema.shape }),
  RequestIdSchema.extend({ type: z.literal('acpBotStop'), ...AcpBotStopRequestSchema.shape }),
  RequestIdSchema.extend({ type: z.literal('acpBotApprove'), ...AcpBotApproveRequestSchema.shape }),
  RequestIdSchema.extend({ type: z.literal('acpBotReject'), ...AcpBotRejectRequestSchema.shape }),
  // Community (Square) member grants. They are set in the App only (docs/architecture/agent-community-receive.md, C2).
  RequestIdSchema.extend({ type: z.literal('listCommunityMembers'), ...ListCommunityMembersRequestSchema.shape }),
  RequestIdSchema.extend({ type: z.literal('setCommunityMemberGrant'), ...SetCommunityMemberGrantRequestSchema.shape }),
]).superRefine((request, context) => {
  if (request.type === 'switchControl') context.addIssue({ code: 'custom', message: 'Account control is managed internally.' });
  if ((request.type === 'sendText' || request.type === 'replyText') && request.mentions && request.mentions.length > 0) {
    const issue = outgoingMentionsIssue(request.text, request.mentions) ?? outgoingMentionIdsIssue(request.chatType, request.mentions);
    if (issue) context.addIssue({ code: 'custom', path: ['mentions'], message: issue });
  }
});
export type IpcRequest = z.infer<typeof IpcRequestSchema>;

export const ComponentHealthSchema = z.strictObject({
  name: z.enum(['database', 'lineWorker', 'codex', 'claude', 'agy']),
  status: z.enum(['ready', 'degraded', 'stopped']),
  message: z.string().nullable(),
  lastSuccessAt: TimestampSchema.nullable(),
  restartCount: z.number().int().nonnegative(),
});
export type ComponentHealth = z.infer<typeof ComponentHealthSchema>;

/** Counts of the latest verification result of each attachment of one kind. `open` is the old-message gate. */
export const DownloadBridgeVerificationKindSchema = z.strictObject({
  match: z.number().int().nonnegative(), mismatch: z.number().int().nonnegative(),
  notInStore: z.number().int().nonnegative(), nativeIncomplete: z.number().int().nonnegative(),
  storeIncomplete: z.number().int().nonnegative(),
  threshold: z.number().int().positive(), open: z.boolean(),
});
export const DownloadBridgeStateSchema = z.enum(['not_configured', 'starting', 'waiting_qr', 'waiting_pin', 'logged_in', 'error']);
export type DownloadBridgeState = z.infer<typeof DownloadBridgeStateSchema>;

export const LineAccountSummarySchema = z.strictObject({
  accountId: IdSchema,
  displayName: z.string(),
  status: z.enum(['connected', 'disconnected', 'degraded', 'reauth_required']),
  lastSyncedAt: TimestampSchema.nullable(),
  mode: AccountModeSchema,
  productRole: z.enum(['AGENT', 'PRIMARY_ADMIN']).nullable().optional(),
  /** Agent lineage membership: the current Agent account or a former Agent account; absent for every other account. */
  agentLineage: z.enum(['current', 'former']).optional(),
  /** Archived former Primary Administrator account (role removed by an administrator change); absent for every other account. */
  adminLineage: z.literal('former').optional(),
  /** How this account is connected: system login, external monitoring, or not connected. */
  connectionMode: z.enum(['SYSTEM_LOGIN', 'EXTERNAL_MONITOR', 'OFFLINE']).optional(),
  hasPrimaryAdmin: z.boolean().optional(),
  autoLoginOnStartup: z.boolean().optional(),
  /** Login method of this account. If absent (older payloads), it means DESKTOPWIN. */
  lineTransport: LineTransportKindSchema.optional(),
  hasVerifiedLineIdentity: z.boolean().optional(),
  /** LINE phone registration of the signed-in account (one read after login). False: no phone number. Absent or null: not known. */
  phoneRegistered: z.boolean().nullable().optional(),
  avatarAvailable: z.boolean().optional(),
  canSendManually: z.boolean().optional(),
  canStartExternalImport: z.boolean().optional(),
  /** Primary Admin only: set when the selected source is an active EXTERNAL_MONITOR source. True when its first import is complete, false when it is not. Absent in every other case. */
  firstImportComplete: z.boolean().optional(),
  /** Primary Admin only: the official LINE build seen by the last reader session. Never carries paths, hashes or keys. */
  officialLineBuild: z.strictObject({
    version: z.string().regex(/^\d{1,5}(\.\d{1,5}){3}$/).nullable(),
    status: z.enum(['accepted', 'candidate', 'key_scan_failed', 'schema_changed', 'rotation', 'untrusted']),
  }).nullable().optional(),
  /** Primary Admin only: state of the download bridge. `code` is the real error code when the state is error. */
  downloadBridge: z.strictObject({ state: DownloadBridgeStateSchema, code: z.string().max(64).optional(),
    detail: z.string().max(200).regex(/^[A-Za-z0-9_.:/|=,-]*$/).optional(), autoDownload: z.boolean().optional(),
    downloadEnabled: z.boolean().optional(), intervals: DownloadBridgeIntervalsSchema.optional(), qrExpiresAt: z.number().int().positive().optional(),
    identity: z.enum(['pending', 'verified']).optional(),
    verification: z.strictObject({ image: DownloadBridgeVerificationKindSchema, file: DownloadBridgeVerificationKindSchema, video: DownloadBridgeVerificationKindSchema }).optional() }).optional(),
  externalImportProgress: z.strictObject({
    stage: z.enum(['checking_source', 'closing_line_window', 'copying_snapshot', 'counting_rows', 'importing_history', 'purging', 'syncing', 'monitoring', 'complete', 'failed']),
    copiedBytes: z.string().regex(/^\d+$/).nullable(),
    totalBytes: z.string().regex(/^\d+$/).nullable(),
    committedRows: z.string().regex(/^\d+$/),
    eligibleRows: z.string().regex(/^\d+$/).nullable(),
    message: z.string().max(500).nullable(),
  }).nullable().optional(),
});
export type LineAccountSummary = z.infer<typeof LineAccountSummarySchema>;

/** Display-only metadata. Original preview text and persisted messages remain unchanged. */
export const GeneratedPreviewSchema = z.strictObject({
  kind: z.enum(['deleted', 'unsent', 'image', 'video', 'audio', 'file', 'sticker', 'contact', 'location', 'rich', 'unsupported', 'call', 'gift', 'post', 'post_note', 'post_album', 'chat_event', 'system', 'message']),
  name: z.string().optional(),
  status: z.enum(['queued', 'downloading', 'ready', 'failed', 'expired']).optional(),
  /** Why a queued attachment cannot download now. The renderer shows it in place of the plain queued text. */
  blockReason: z.enum(ATTACHMENT_BLOCK_REASONS).optional(),
  /** Call event facts. The renderer builds the localized call text from them, as the chat timeline does. */
  call: z.strictObject({ media: z.enum(['audio', 'video']).nullable(), result: z.string().nullable(),
    durationMs: z.number().int().nonnegative().nullable(), direction: z.enum(['inbound', 'outbound']) }).optional(),
});
export type GeneratedPreview = z.infer<typeof GeneratedPreviewSchema>;
export const ConversationSummarySchema = z.strictObject({
  accountId: IdSchema,
  chatId: IdSchema,
  chatType: ChatTypeSchema,
  title: z.string(),
  agentEnabled: z.boolean(),
  defaultProvider: AgentProviderSchema,
  unreadCount: z.number().int().nonnegative(),
  localOnly: z.boolean().optional(),
  latestMessagePreview: z.string().nullable().optional(),
  latestMessageDisplay: GeneratedPreviewSchema.optional(),
  latestMessageAt: TimestampSchema.nullable().optional(),
  /** Message id of the latest row; the target of `latestSticonRanges` sticon media. */
  latestMessageId: IdSchema.nullable().optional(),
  /** Sticon ranges over `latestMessagePreview` (one U+FFFC placeholder each); range i is sticon i of that message. */
  latestSticonRanges: z.array(SticonRangeSchema).max(16).optional(),
  latestAttachmentStatus: z.enum(['queued', 'downloading', 'ready', 'failed', 'expired']).nullable().optional(),
  avatarAvailable: z.boolean().optional(),
});
export type ConversationSummary = z.infer<typeof ConversationSummarySchema>;

export const AgentJobSummarySchema = z.strictObject({
  jobId: IdSchema,
  /** null for the shared Agent room's jobs (they belong to no LINE account); LINE jobs always carry all three. */
  accountId: IdSchema.nullable(),
  chatType: ChatTypeSchema.nullable(),
  chatId: IdSchema.nullable(),
  provider: AgentProviderSchema,
  prompt: z.string(),
  status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted']),
  createdAt: TimestampSchema,
  /** When the job last began running; null or absent while it waits in the queue. */
  startedAt: TimestampSchema.nullable().optional(),
  /** When the job reached a final status; null or absent before that. */
  completedAt: TimestampSchema.nullable().optional(),
  /** At most 240 Unicode code points from a stored completed reply, projected by Main for the Tasks list. */
  replyPreview: z.string().max(480).refine((value) => Array.from(value).length <= 240).optional(),
  /**
   * Stamped by Main for jobs the Agent room shows (its own, or the admin's direct LINE chat while that chat is shared), and
   * 'schedule' for scheduled runs, which the Jobs page lists but the Agent room never shows.
   */
  origin: z.enum(['agent_room', 'line_admin_direct', 'schedule', 'worker']).optional(),
  /** The main Agent job that started this job (only a worker job has it). */
  parentJobId: IdSchema.optional(),
  /** Files attached in the Agent room, for display only (no paths). Absent when there are none. */
  attachments: z.array(AgentAttachmentSummarySchema).max(10).optional(),
});
export type AgentJobSummary = z.infer<typeof AgentJobSummarySchema>;

export const ProviderStatusSchema = z.strictObject({
  provider: AgentProviderSchema,
  status: z.enum(['unknown', 'logged_in', 'logged_out', 'not_installed', 'error']),
  detail: z.string().nullable(),
});
export type ProviderStatus = z.infer<typeof ProviderStatusSchema>;

export const ControlSnapshotSchema = z.strictObject({
  epoch: z.number().int().nonnegative(),
  activeAccountId: IdSchema.nullable(),
  phase: z.enum(['idle', 'revoking', 'granting', 'failed']),
  targetAccountId: IdSchema.nullable(),
});
export type ControlSnapshot = z.infer<typeof ControlSnapshotSchema>;

export const AppSnapshotSchema = z.strictObject({
  control: ControlSnapshotSchema,
  defaultProvider: AgentProviderSchema,
  components: z.array(ComponentHealthSchema),
  queueDepth: z.number().int().nonnegative(),
  accounts: z.array(LineAccountSummarySchema),
  conversations: z.array(ConversationSummarySchema),
  jobs: z.array(AgentJobSummarySchema),
  providers: z.array(ProviderStatusSchema),
  /** The CLI account sources of each provider, in rotation order. Absent when the source service is not available. */
  agentAccountSources: z.array(AgentAccountSourceSchema).optional(),
  /** Automatic source failover switch (default on). Absent when the source service is not available. */
  agentAutoFailoverEnabled: z.boolean().optional(),
  /** Switch of the add friend from a chat (default off). */
  addFriendBasisEnabled: z.boolean().optional(),
});
export type AppSnapshot = z.infer<typeof AppSnapshotSchema>;

export const IpcEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('snapshotChanged'), snapshot: AppSnapshotSchema }),
  z.strictObject({ type: z.literal('agentEvent'), jobId: IdSchema, event: AgentEventSchema }),
  z.strictObject({ type: z.literal('agentJobStatusChanged'), accountId: IdSchema, chatType: ChatTypeSchema, chatId: IdSchema, sourceMessageId: IdSchema, jobId: IdSchema, status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted']), revision: z.string().regex(/^\d{1,20}$/) }),
  z.strictObject({ type: z.literal('messageStored'), key: ConversationKeySchema, messageId: IdSchema,
    conversation: ConversationSummarySchema }),
  z.strictObject({ type: z.literal('externalMonitorRoundComplete'), accountId: IdSchema }),
  /** The todo judge decided a todo: the todo count and the 待辦 page reload. */
  z.strictObject({ type: z.literal('todosChanged') }),
  z.strictObject({ type: z.literal('lineAvatarRefreshed'), accountId: IdSchema, ownMid: IdSchema }),
  /** Reading phase of the official-LINE identity read behind the external-monitor dialog. */
  z.strictObject({ type: z.literal('externalAdminBindingProgress'), phase: z.enum(['locating', 'reading_identity']) }),
  /** Stage of the administrator change flow. `token` is the code for the stage; the renderer shows it and the Agent sends no LINE message. */
  z.strictObject({ type: z.literal('adminChangeProgress'), accountId: IdSchema,
    stage: z.enum(['confirm_current', 'await_new', 'completed', 'expired', 'failed']),
    token: z.string().regex(/^\d{6}$/).optional(), expiresAt: TimestampSchema.optional(),
    newAdminName: z.string().max(256).optional(), code: z.string().max(64).optional() }),
  /** State of the Primary Admin download bridge. The QR image and the PIN exist only in the matching state. */
  z.strictObject({ type: z.literal('adminDownloadBridgeStatus'), accountId: IdSchema, state: DownloadBridgeStateSchema,
    code: z.string().max(64).optional(),
    detail: z.string().max(200).regex(/^[A-Za-z0-9_.:/|=,-]*$/).optional(),
    qrImageDataUrl: z.string().max(256_000).regex(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/).optional(),
    pin: IdSchema.optional(), qrExpiresAt: z.number().int().positive().optional(),
    identity: z.enum(['pending', 'verified']).optional() }),
  z.strictObject({ type: z.literal('attachmentChanged'), attachmentId: IdSchema }),
  z.strictObject({ type: z.literal('controlChanged'), control: ControlSnapshotSchema }),
  z.strictObject({ type: z.literal('healthChanged'), component: ComponentHealthSchema }),
  z.strictObject({ type: z.literal('lineQr'), accountId: IdSchema, loginAttemptId: IdSchema,
    imageDataUrl: z.string().max(256_000).regex(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/) }),
  z.strictObject({ type: z.literal('linePin'), accountId: IdSchema, loginAttemptId: IdSchema, pin: IdSchema }),
  z.strictObject({ type: z.literal('lineLoginState'), accountId: IdSchema, loginAttemptId: IdSchema.nullable(),
    state: z.enum(['connecting', 'connected', 'disconnected', 'degraded', 'reauth_required']), message: z.string().nullable() }),
  z.strictObject({ type: z.literal('agentIdentityMismatch'), accountId: IdSchema, loginAttemptId: IdSchema,
    oldDisplayName: z.string().max(256), scannedDisplayName: z.string().max(256).nullable() }),
  ConversationKeySchema.extend({ type: z.literal('lineHistorySynced'), requestId: IdSchema,
    nextCursor: IdSchema.nullable() }),
  z.strictObject({ type: z.literal('agentApprovalRequested'), approval: PendingAgentApprovalSchema }),
  z.strictObject({ type: z.literal('agentApprovalResolved'), approvalId: IdSchema, jobId: IdSchema, outcome: AgentApprovalOutcomeSchema }),
  /** The execution policy changed (operator UI or LINE /權限); subscribers re-read it. Carries no policy data. */
  z.strictObject({ type: z.literal('agentExecutionPolicyChanged') }),
  z.strictObject({ type: z.literal('agentExtensionsChanged') }),
  /** The allowlist capability rules changed from LINE /權限; subscribers re-read them. Carries no rule data. */
  z.strictObject({ type: z.literal('agentPermissionsChanged') }),
  /** A schedule or a schedule run changed (UI, Agent tool or the trigger tick); subscribers re-read. Carries no schedule data. */
  z.strictObject({ type: z.literal('agentSchedulesChanged') }),
  /** The user clicked a desktop notification: the renderer opens this chat when it is in its list. */
  z.strictObject({ type: z.literal('openConversation'), accountId: IdSchema, chatType: ChatTypeSchema, chatId: IdSchema }),
]);
export type IpcEvent = z.infer<typeof IpcEventSchema>;

export const MessageSearchResultSchema = z.strictObject({
  accountId: IdSchema,
  chatType: ChatTypeSchema,
  chatId: IdSchema,
  messageId: IdSchema,
  senderId: z.string(),
  senderName: z.string().nullable().optional(),
  /** Read-only ownership projection; absent only in older payloads. */
  isOwn: z.boolean().optional(),
  conversationTitle: z.string().nullable().optional(),
  text: z.string().nullable(),
  occurredAt: TimestampSchema,
  /** 'agent' when the source account belongs to the Agent lineage (current or former Agent account). */
  lineage: z.literal('agent').nullable().optional(),
});
export type MessageSearchResult = z.infer<typeof MessageSearchResultSchema>;

export const StickerDescriptorSchema = z.strictObject({
  stickerId: z.string().regex(/^\d{1,20}$/),
  animated: z.boolean(),
  altText: z.string().max(200).nullable(),
});
export type StickerDescriptor = z.infer<typeof StickerDescriptorSchema>;

export const MessageListResultSchema = MessageSearchResultSchema.extend({
  kind: MessageKindSchema,
  content: MessageContentSchema.nullable().optional(),
  postNotificationType: z.enum(['note', 'album']).nullable().optional(),
  sticker: StickerDescriptorSchema.nullable(),
  mentionRanges: z.array(MentionRangeSchema).optional(),
  agentJobStatus: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted']).nullable().optional(),
});
export type MessageListResult = z.infer<typeof MessageListResultSchema>;

export const AttachmentSummarySchema = z.strictObject({
  attachmentId: IdSchema, accountId: IdSchema, chatType: ChatTypeSchema, chatId: IdSchema,
  messageId: IdSchema, kind: z.enum(['image', 'video', 'audio', 'file']), name: z.string().nullable(),
  mimeType: z.string().nullable(), status: z.enum(['queued', 'downloading', 'ready', 'failed', 'expired']),
  sizeBytes: z.number().int().nonnegative().nullable(),
});

export const IpcResultSchema = z.union([
  z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('getSnapshot'), requestId: IdSchema, ok: z.literal(true), snapshot: AppSnapshotSchema }),
    z.strictObject({ type: z.literal('searchAgentJobs'), requestId: IdSchema, ok: z.literal(true), jobs: z.array(AgentJobSummarySchema).max(100), nextCursor: AgentJobSearchCursorSchema.nullable() }),
    z.strictObject({ type: z.literal('getAutoResponderSettings'), requestId: IdSchema, ok: z.literal(true), settings: AutoResponderSettingsSchema }),
    z.strictObject({ type: z.literal('getConversationSettings'), requestId: IdSchema, ok: z.literal(true), settings: z.strictObject({
      attachmentAutoAttemptLimit: z.number().int().min(3).max(10), showAgentStatusMarkers: z.boolean(), agentStatusIcons: AgentStatusIconsSchema,
      agentStatusRotationIntervalSeconds: z.number().int().min(AGENT_STATUS_ROTATION_INTERVAL_SECONDS_MIN).max(AGENT_STATUS_ROTATION_INTERVAL_SECONDS_MAX),
    }) }),
    z.strictObject({ type: z.literal('setConversationSettings'), requestId: IdSchema, ok: z.literal(true), settings: z.strictObject({
      attachmentAutoAttemptLimit: z.number().int().min(3).max(10), showAgentStatusMarkers: z.boolean(), agentStatusIcons: AgentStatusIconsSchema,
      agentStatusRotationIntervalSeconds: z.number().int().min(AGENT_STATUS_ROTATION_INTERVAL_SECONDS_MIN).max(AGENT_STATUS_ROTATION_INTERVAL_SECONDS_MAX),
    }) }),
    /** `relation` is the contact relation read after an `added` result. It is absent when that read did not give one. */
    z.strictObject({ type: z.literal('addFriendFromChat'), requestId: IdSchema, ok: z.literal(true),
      status: z.enum(['added', 'failed', 'unknown']), error: z.string().nullable(), relation: z.enum(CONTACT_RELATIONS).optional() }),
    z.strictObject({ type: z.literal('readChatMemberCard'), requestId: IdSchema, ok: z.literal(true),
      relation: z.enum(CONTACT_RELATIONS), addable: z.boolean() }),
    z.strictObject({ type: z.literal('getManualUnsendWindow'), requestId: IdSchema, ok: z.literal(true), window: z.enum(['1h', '7d']) }),
    z.strictObject({ type: z.literal('setManualUnsendWindow'), requestId: IdSchema, ok: z.literal(true), window: z.enum(['1h', '7d']) }),
    z.strictObject({ type: z.literal('getLineLegyEncrypted'), requestId: IdSchema, ok: z.literal(true), enabled: z.boolean() }),
    z.strictObject({ type: z.literal('setLineLegyEncrypted'), requestId: IdSchema, ok: z.literal(true), enabled: z.boolean() }),
    z.strictObject({ type: z.literal('getLineSquareReceive'), requestId: IdSchema, ok: z.literal(true), enabled: z.boolean() }),
    z.strictObject({ type: z.literal('setLineSquareReceive'), requestId: IdSchema, ok: z.literal(true), enabled: z.boolean() }),
    z.strictObject({ type: z.literal('getAgentResidentLimits'), requestId: IdSchema, ok: z.literal(true), limits: AgentResidentLimitsSchema }),
    z.strictObject({ type: z.literal('setAgentResidentLimits'), requestId: IdSchema, ok: z.literal(true), limits: AgentResidentLimitsSchema }),
    z.strictObject({ type: z.literal('getAgentPersona'), requestId: IdSchema, ok: z.literal(true), persona: AgentPersonaSchema }),
    z.strictObject({ type: z.literal('setAgentPersona'), requestId: IdSchema, ok: z.literal(true), persona: AgentPersonaSchema }),
    z.strictObject({ type: z.literal('setAutoResponderSettings'), requestId: IdSchema, ok: z.literal(true), version: z.number().int().positive() }),
    ...(['agentSourceAdd', 'agentSourceRename', 'agentSourceRemove', 'agentSourceSetDefault', 'agentSourceMove', 'agentSourceSetFallback',
      'agentSourceLogin', 'agentSourceLogout', 'agentSourceRefresh'] as const).map((type) =>
      z.strictObject({ type: z.literal(type), requestId: IdSchema, ok: z.literal(true), sources: z.array(AgentAccountSourceSchema) })),
    z.strictObject({ type: z.literal('agentSourceUsage'), requestId: IdSchema, ok: z.literal(true), sources: z.array(AgentAccountSourceSchema), usage: AgentAccountSourceUsageSchema }),
    z.strictObject({ type: z.literal('agentSourceSetAutoFailover'), requestId: IdSchema, ok: z.literal(true), enabled: z.boolean() }),
    z.strictObject({ type: z.literal('accepted'), requestId: IdSchema, ok: z.literal(true), ownMid: z.string().regex(/^u[0-9a-fA-F]{32}$/).optional() }),
    z.strictObject({ type: z.literal('lineAdminPairing'), requestId: IdSchema, ok: z.literal(true), token: z.string().regex(/^\d{6}$/), expiresAt: TimestampSchema }),
    z.strictObject({ type: z.literal('lineBeginAdminChange'), requestId: IdSchema, ok: z.literal(true), token: z.string().regex(/^\d{6}$/), expiresAt: TimestampSchema,
      stage: z.literal('confirm_current') }),
    z.strictObject({ type: z.literal('submitAgentRoomPrompt'), requestId: IdSchema, ok: z.literal(true), jobId: IdSchema }),
    z.strictObject({ type: z.literal('getAgentRoomJobEvents'), requestId: IdSchema, ok: z.literal(true), events: z.array(AgentEventSchema) }),
    z.strictObject({ type: z.literal('previewExternalAdminBinding'), requestId: IdSchema, ok: z.literal(true),
      identity: z.strictObject({ mid: z.string().regex(/^u[0-9a-f]{32}$/), displayName: z.string().min(1).max(256).nullable(), picturePath: z.string().max(2048).nullable().optional() }),
      otherCandidates: z.number().int().min(0).max(7) }),
    z.strictObject({ type: z.literal('startExternalMonitorAsAdmin'), requestId: IdSchema, ok: z.literal(true),
      bound: z.literal(true), started: z.boolean(), importSkipped: z.boolean(), message: z.string().nullable() }),
    z.strictObject({ type: z.literal('searchMessages'), requestId: IdSchema, ok: z.literal(true), messages: z.array(MessageSearchResultSchema) }),
    z.strictObject({ type: z.literal('listMessages'), requestId: IdSchema, ok: z.literal(true), messages: z.array(MessageListResultSchema), nextCursor: IdSchema.nullable() }),
    z.strictObject({ type: z.literal('listAttachments'), requestId: IdSchema, ok: z.literal(true), attachments: z.array(AttachmentSummarySchema), nextCursor: IdSchema.nullable() }),
    z.strictObject({ type: z.literal('listChatNotes'), requestId: IdSchema, ok: z.literal(true), notes: z.array(ChatResourceNoteSchema).max(50), nextCursor: ChatResourceCursorSchema }),
    z.strictObject({ type: z.literal('getChatNote'), requestId: IdSchema, ok: z.literal(true), note: ChatResourceNoteSchema }),
    z.strictObject({ type: z.literal('listChatAlbums'), requestId: IdSchema, ok: z.literal(true), albums: z.array(ChatResourceAlbumSchema).max(50), nextCursor: ChatResourceCursorSchema }),
    z.strictObject({ type: z.literal('listChatAlbumPhotos'), requestId: IdSchema, ok: z.literal(true), photos: z.array(ChatResourcePhotoSchema).max(50), nextCursor: ChatResourceCursorSchema }),
    z.strictObject({ type: z.literal('downloadChatAlbumPhoto'), requestId: IdSchema, albumId: IdSchema.max(256), photoId: IdSchema.max(256), ok: z.literal(true), sizeBytes: z.number().int().min(1).max(20971520) }),
    z.strictObject({ type: z.literal('openChatAlbum'), requestId: IdSchema, ok: z.literal(true), albumId: IdSchema.max(256),
      savedCount: z.number().int().min(0).max(500), failedCount: z.number().int().min(0).max(500), totalCount: z.number().int().min(0).max(500),
      byteCount: z.number().int().min(0).max(268435456), complete: z.boolean(), failureCodes: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{1,47}$/)).max(500),
      errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{1,47}$/).nullable(), failureContext: AlbumFailureContextSchema.optional() }),
      z.strictObject({ type: z.literal('openReadableChatAlbumFolder'), requestId: IdSchema, ok: z.literal(true), albumId: IdSchema.max(256),
        exportedCount: z.number().int().min(0).max(500), failedCount: z.number().int().min(0).max(500), totalCount: z.number().int().min(0).max(500),
        complete: z.boolean(), failureCodes: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{1,47}$/)).max(500), folderName: IdSchema.max(96), opened: z.boolean() }),
    z.strictObject({ type: z.literal('cancelChatResourceRequest'), requestId: IdSchema, ok: z.literal(true), cancelled: z.boolean() }),
    z.strictObject({ type: z.literal('getJobEvents'), requestId: IdSchema, ok: z.literal(true), events: z.array(AgentEventSchema) }),
    z.strictObject({ type: z.literal('openAttachment'), requestId: IdSchema, ok: z.literal(true), opened: z.boolean() }),
    z.strictObject({ type: z.literal('openStoredAttachmentsFolder'), requestId: IdSchema, ok: z.literal(true), opened: z.boolean() }),
    z.strictObject({ type: z.literal('listChatExtraFolders'), requestId: IdSchema, ok: z.literal(true), status: ChatExtraFolderStatusSchema }),
    z.strictObject({ type: z.literal('addChatExtraFolder'), requestId: IdSchema, ok: z.literal(true), result: ChatExtraFolderResultSchema }),
    z.strictObject({ type: z.literal('removeChatExtraFolder'), requestId: IdSchema, ok: z.literal(true), result: ChatExtraFolderResultSchema }),
    z.strictObject({ type: z.literal('setChatExtraFolderDescription'), requestId: IdSchema, ok: z.literal(true), result: ChatExtraFolderResultSchema }),
    z.strictObject({ type: z.literal('retryChatExtraFolders'), requestId: IdSchema, ok: z.literal(true), count: z.number().int().nonnegative() }),
    z.strictObject({ type: z.literal('openChatExtraFolder'), requestId: IdSchema, ok: z.literal(true), opened: z.boolean() }),
    z.strictObject({ type: z.literal('openExternalUrl'), requestId: IdSchema, ok: z.literal(true) }),
    z.strictObject({ type: z.literal('getChromeLoginAvailability'), requestId: IdSchema, ok: z.literal(true), status: ChromeLtsmStatusSchema }),
    z.strictObject({ type: z.literal('detectChromeLtsm'), requestId: IdSchema, ok: z.literal(true), result: ChromeLtsmInstallResultSchema }),
    z.strictObject({ type: z.literal('chooseChromeLtsmFolder'), requestId: IdSchema, ok: z.literal(true),
      result: z.union([ChromeLtsmInstallResultSchema, z.strictObject({ kind: z.literal('cancelled') })]) }),
    z.strictObject({ type: z.literal('openChromeExtensionStore'), requestId: IdSchema, ok: z.literal(true) }),
    z.strictObject({ type: z.literal('revealAttachment'), requestId: IdSchema, ok: z.literal(true), revealed: z.boolean() }),
    z.strictObject({ type: z.literal('resolveFileTypeIcon'), requestId: IdSchema, ok: z.literal(true), dataUrl: z.string().nullable() }),
    z.strictObject({ type: z.literal('mcpGetStatus'), requestId: IdSchema, ok: z.literal(true), status: McpServerStatusSchema }),
    z.strictObject({ type: z.literal('mcpLocalClientStatus'), requestId: IdSchema, ok: z.literal(true), clients: z.array(McpLocalClientStatusSchema) }),
    z.strictObject({ type: z.literal('mcpLocalClientConnect'), requestId: IdSchema, ok: z.literal(true), status: McpLocalClientStatusSchema }),
    z.strictObject({ type: z.literal('mcpLocalClientDisconnect'), requestId: IdSchema, ok: z.literal(true) }),
    z.strictObject({ type: z.literal('mcpCallInternalTool'), requestId: IdSchema, ok: z.literal(true), result: McpToolOutputUnionSchema }),
    z.strictObject({ type: z.literal('getAgentPermissions'), requestId: IdSchema, ok: z.literal(true), view: AgentPermissionsViewSchema }),
    z.strictObject({ type: z.literal('getAgentPermissionDefaults'), requestId: IdSchema, ok: z.literal(true), defaults: AgentPermissionDefaultsViewSchema }),
    z.strictObject({ type: z.literal('setAgentPermissionDefault'), requestId: IdSchema, ok: z.literal(true), version: z.number().int().nonnegative() }),
    z.strictObject({ type: z.literal('revokeAgentWhitelistUser'), requestId: IdSchema, ok: z.literal(true), revoked: z.number().int().nonnegative() }),
    z.strictObject({ type: z.literal('setAgentPermission'), requestId: IdSchema, ok: z.literal(true), version: z.number().int().nonnegative() }),
    z.strictObject({ type: z.literal('setAgentGroupAdmin'), requestId: IdSchema, ok: z.literal(true), version: z.number().int().nonnegative() }),
    z.strictObject({ type: z.literal('getAgentExecutionPolicy'), requestId: IdSchema, ok: z.literal(true), policy: AgentExecutionPolicySchema }),
    z.strictObject({ type: z.literal('setAgentExecutionPolicy'), requestId: IdSchema, ok: z.literal(true), version: z.number().int().positive() }),
    z.strictObject({ type: z.literal('listAgentToolAllowlist'), requestId: IdSchema, ok: z.literal(true), entries: z.array(AgentToolAllowlistEntrySchema) }),
    z.strictObject({ type: z.literal('removeAgentToolAllowlistEntry'), requestId: IdSchema, ok: z.literal(true) }),
    z.strictObject({ type: z.literal('clearAgentToolAllowlist'), requestId: IdSchema, ok: z.literal(true) }),
    z.strictObject({ type: z.literal('decideAgentApproval'), requestId: IdSchema, ok: z.literal(true) }),
    z.strictObject({ type: z.literal('listPendingAgentApprovals'), requestId: IdSchema, ok: z.literal(true),
      approvals: z.array(PendingAgentApprovalSchema).max(MAX_PENDING_AGENT_APPROVALS) }),
    z.strictObject({ type: z.literal('setAgentFolderLink'), requestId: IdSchema, ok: z.literal(true), version: z.number().int().nonnegative() }),
    z.strictObject({ type: z.literal('createChatFolder'), requestId: IdSchema, ok: z.literal(true), folder: ChatFolderSummarySchema }),
    z.strictObject({ type: z.literal('openChatFolder'), requestId: IdSchema, ok: z.literal(true), opened: z.boolean() }),
    z.strictObject({ type: z.literal('listProjectFolders'), requestId: IdSchema, ok: z.literal(true), folders: z.array(ProjectFolderEntrySchema) }),
    z.strictObject({ type: z.literal('chooseProjectFolder'), requestId: IdSchema, ok: z.literal(true), path: z.string().min(1).max(1024).nullable() }),
    z.strictObject({ type: z.literal('bindProjectFolder'), requestId: IdSchema, ok: z.literal(true), status: ProjectFolderBindStatusSchema, folder: ProjectFolderEntrySchema }),
    z.strictObject({ type: z.literal('unbindProjectFolder'), requestId: IdSchema, ok: z.literal(true), removed: z.boolean() }),
    z.strictObject({ type: z.literal('listAgentSchedules'), requestId: IdSchema, ok: z.literal(true), schedules: z.array(AgentScheduleSchema).max(200) }),
    z.strictObject({ type: z.literal('createAgentSchedule'), requestId: IdSchema, ok: z.literal(true), schedule: AgentScheduleSchema }),
    z.strictObject({ type: z.literal('updateAgentSchedule'), requestId: IdSchema, ok: z.literal(true), schedule: AgentScheduleSchema }),
    z.strictObject({ type: z.literal('deleteAgentSchedule'), requestId: IdSchema, ok: z.literal(true) }),
    z.strictObject({ type: z.literal('listAgentScheduleRuns'), requestId: IdSchema, ok: z.literal(true), runs: z.array(AgentScheduleRunSchema).max(50) }),
    z.strictObject({ type: z.literal('listAgentScheduleTargets'), requestId: IdSchema, ok: z.literal(true), targets: z.array(AgentScheduleTargetOptionSchema).max(50) }),
    z.strictObject({ type: z.literal('previewAgentScheduleNewMessages'), requestId: IdSchema, ok: z.literal(true), preview: AgentSchedulePreviewNewMessagesOutputSchema }),
    z.strictObject({ type: z.literal('getAgentExtensions'), requestId: IdSchema, ok: z.literal(true), extensions: AgentExtensionsStateSchema }),
    z.strictObject({ type: z.literal('saveAgentMcpServer'), requestId: IdSchema, ok: z.literal(true), server: AgentMcpServerSummarySchema }),
    z.strictObject({ type: z.literal('deleteAgentMcpServer'), requestId: IdSchema, ok: z.literal(true) }),
    z.strictObject({ type: z.literal('setAgentMcpServerEnabled'), requestId: IdSchema, ok: z.literal(true), server: AgentMcpServerSummarySchema }),
    z.strictObject({ type: z.literal('confirmAgentMcpServer'), requestId: IdSchema, ok: z.literal(true), server: AgentMcpServerSummarySchema }),
    z.strictObject({ type: z.literal('setAgentExtensionTools'), requestId: IdSchema, ok: z.literal(true), tools: AgentExtensionToolsSchema }),
    z.strictObject({ type: z.literal('listAgentMcpImportCandidates'), requestId: IdSchema, ok: z.literal(true), listing: AgentMcpImportListingSchema }),
    z.strictObject({ type: z.literal('importAgentMcpServers'), requestId: IdSchema, ok: z.literal(true), result: AgentMcpImportResultSchema }),
    z.strictObject({ type: z.literal('listAgentMcpServerChats'), requestId: IdSchema, ok: z.literal(true), chats: z.array(AgentMcpServerChatSchema).max(AGENT_MCP_MAX_CHATS_PER_SERVER) }),
    z.strictObject({ type: z.literal('setAgentMcpServerChats'), requestId: IdSchema, ok: z.literal(true), chats: z.array(AgentMcpServerChatSchema).max(AGENT_MCP_MAX_CHATS_PER_SERVER) }),
    z.strictObject({ type: z.literal('loginAgentMcpServer'), requestId: IdSchema, ok: z.literal(true), login: AgentMcpLoginResultSchema }),
    z.strictObject({ type: z.literal('getChatWorkNotes'), requestId: IdSchema, ok: z.literal(true), view: ChatNotesViewSchema }),
    z.strictObject({ type: z.literal('getChatWorkNoteVersion'), requestId: IdSchema, ok: z.literal(true), version: ChatNotesVersionTextSchema }),
    z.strictObject({ type: z.literal('saveChatWorkNote'), requestId: IdSchema, ok: z.literal(true), result: ChatNotesSaveResultSchema }),
    z.strictObject({ type: z.literal('listAgentTasks'), requestId: IdSchema, ok: z.literal(true), result: AgentTaskListResultSchema }),
    z.strictObject({ type: z.literal('getAgentTask'), requestId: IdSchema, ok: z.literal(true), detail: AgentTaskDetailSchema.nullable() }),
    z.strictObject({ type: z.literal('listTodos'), requestId: IdSchema, ok: z.literal(true), page: TodoPageSchema }),
    z.strictObject({ type: z.literal('addTodo'), requestId: IdSchema, ok: z.literal(true), created: z.boolean(), todo: TodoSchema }),
    z.strictObject({ type: z.literal('updateTodo'), requestId: IdSchema, ok: z.literal(true), todo: TodoSchema }),
    z.strictObject({ type: z.literal('setTodoPinned'), requestId: IdSchema, ok: z.literal(true), todo: TodoSchema }),
    z.strictObject({ type: z.literal('getTodoOpenCount'), requestId: IdSchema, ok: z.literal(true), count: z.number().int().min(0) }),
    z.strictObject({ type: z.literal('getTodoAutoCapture'), requestId: IdSchema, ok: z.literal(true), enabled: z.boolean() }),
    z.strictObject({ type: z.literal('setTodoAutoCapture'), requestId: IdSchema, ok: z.literal(true), enabled: z.boolean() }),
    z.strictObject({ type: z.literal('getTodoJudgeSettings'), requestId: IdSchema, ok: z.literal(true), settings: TodoJudgeSettingsSchema }),
    z.strictObject({ type: z.literal('setTodoJudgeSettings'), requestId: IdSchema, ok: z.literal(true), settings: TodoJudgeSettingsSchema }),
    z.strictObject({ type: z.literal('getJevSettings'), requestId: IdSchema, ok: z.literal(true), ...JevStatusFields }),
    z.strictObject({ type: z.literal('setJevApiKey'), requestId: IdSchema, ok: z.literal(true), ...JevStatusFields }),
    z.strictObject({ type: z.literal('disableJev'), requestId: IdSchema, ok: z.literal(true), ...JevStatusFields }),
    z.strictObject({ type: z.literal('setJevDailyLimit'), requestId: IdSchema, ok: z.literal(true), ...JevStatusFields }),
    z.strictObject({ type: z.literal('acpBotList'), requestId: IdSchema, ok: z.literal(true), ...AcpBotListResultSchema.shape }),
    z.strictObject({ type: z.literal('acpBotSave'), requestId: IdSchema, ok: z.literal(true), ...AcpBotSaveResultSchema.shape }),
    z.strictObject({ type: z.literal('acpBotDelete'), requestId: IdSchema, ok: z.literal(true), ...AcpBotDeleteResultSchema.shape }),
    z.strictObject({ type: z.literal('acpBotTest'), requestId: IdSchema, ok: z.literal(true), ...AcpBotTestResultSchema.shape }),
    z.strictObject({ type: z.literal('acpBotStop'), requestId: IdSchema, ok: z.literal(true), ...AcpBotStopResultSchema.shape }),
    z.strictObject({ type: z.literal('acpBotApprove'), requestId: IdSchema, ok: z.literal(true), ...AcpBotApproveResultSchema.shape }),
    z.strictObject({ type: z.literal('acpBotReject'), requestId: IdSchema, ok: z.literal(true), ...AcpBotRejectResultSchema.shape }),
    z.strictObject({ type: z.literal('listCommunityMembers'), requestId: IdSchema, ok: z.literal(true), ...ListCommunityMembersResultSchema.shape }),
    z.strictObject({ type: z.literal('setCommunityMemberGrant'), requestId: IdSchema, ok: z.literal(true), ...SetCommunityMemberGrantResultSchema.shape }),
  ]),
  z.strictObject({ type: z.literal('error'), requestId: IdSchema, ok: z.literal(false), code: z.string().min(1),
    message: z.string().min(1), retryable: z.boolean(),
    serverErrorCode: z.string().max(80).refine(isLineServerErrorCode).optional(),
    /** Present with code CHROME_LTSM_UNAVAILABLE. It gives the reason why CHROMEOS login cannot start. */
    chromeLtsmStatus: ChromeLtsmUnavailableStatusSchema.optional() }),
]);
export type IpcResult = z.infer<typeof IpcResultSchema>;
