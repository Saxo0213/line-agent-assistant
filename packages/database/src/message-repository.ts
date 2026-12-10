import { createHash, randomUUID } from 'node:crypto';
import { currentRoleAccountSql } from './account-ref.js';
import { captureScheduleForward } from './schedule-forward-repository.js';
import { captureTaskTriggersSafely } from './agent-task-repository.js';
import { captureTodoSafely } from './todo-repository.js';
import { ArchiveInboundEnvelopeSchema, SQUARE_BATCH_MAX_ENVELOPES, type ArchiveInboundEnvelope, TalkInboundEnvelopeSchema, normalizeMentionRanges, ReadReceiptSchema, type ReadReceiptDto, UnsendSchema, type UnsendDto, TalkCursorV1Schema, type MessageContent, type AgentProvider, type ConversationKey, type InboundEnvelope, type JsonValue, type LineWorkerEvent, type McpActiveChat, type McpMessageRecord, type McpTargetSummary, type MessageSearchScope, type MentionRange, type TalkCursorV1Dto } from '@line-agent/contracts';
import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { parseLineStickerDescriptor, type StickerDescriptor } from './sticker-descriptor.js';
import { CONVERSATION_TITLE_SQL, MEMBER_NAME_SQL, NAME_RESOLUTION_GROUP_COLUMNS, nameFragments, ownMessageSql, PEER_CONTACT_JOIN, SENDER_CONTACT_JOIN, SENDER_NAME_SQL, upsertLineContacts, type LineContactInput } from './name-resolution.js';
import { NativeSourceEnvelopeSchema, type NativeSourceEnvelope, type ContactRelation } from '@line-agent/contracts';
import { contactRelationOfNativeStatus, nativeStatusOfContactRelation } from './contact-relation.js';
import { ATTACHMENT_BLOCK_REASONS, isAttachmentBlockReason, type AttachmentBlockReason } from '@line-agent/contracts';
import { bridgeLiveMessage, liveChatEventMids, messageEditMarkerFromRaw, postNotificationSubtypeFromRaw } from './content-bridge/index.js';
import { loadChatEventNames } from './content-bridge/chat-event-names.js';
import { nativeReactions, type MessageReaction } from './native-reactions.js';
import { lockAgentSession } from './agent-sessions.js';
import { expandAgentLineage, mergeLineageConversations, resolveAgentLineage } from './agent-lineage.js';
import { formatContactCardBlock, parseStoredContact, promptWithContactCards } from './agent-contact-cards.js';
import { stageSystemLoginObservation, upsertCommunityMemberNames, lockMonitorAgentReceipt, lockMonitorRouteReceipt, projectMonitorAgentReceipt, type ExternalMonitorAgentReceipt, type ExternalObservation } from './external-monitor-repository.js';

export type ReadPositionChange = Readonly<{ key: ConversationKey; messageId: string }>;
const ReadReceiptsSchema = ReadReceiptSchema.array().max(500);
const UnsendsSchema = UnsendSchema.array().max(500);

/** Upper bound for a stored pre-recall native envelope returned to the desktop timeline. */
const RECALL_ORIGINAL_MAX_BYTES = 262144;
/** Earlier versions of an edited message. `until` is when that text stopped being current. */
export type MessageEditedInfo = { editedAt: string | null; versions: Array<{ text: string; until: string }> };
export type TimelineMessageRecord = MessageListResult & { sourceDeleted: boolean; recallOriginal: NativeSourceEnvelope | null; edited: MessageEditedInfo | null };
const EDIT_VERSIONS_MAX = 20;
const EDIT_VERSION_TEXT_MAX = 4000;
function parseRecallOriginal(value: unknown): NativeSourceEnvelope | null {
  if (value === null || value === undefined) return null;
  const parsed = NativeSourceEnvelopeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}


import { lockAndCheckAgentAuthorization, lockAndCheckCommunityPrimaryAdmin, type AgentAdmissionAuthorization } from './agent-authorization.js';

/**
 * The part of a worker batch that admission, route recording and the route lookup read. A Talk batch fits it, and so does the
 * set of live community (Square) envelopes of one square batch, which has no Talk cursor.
 */
export type AdmissionBatch = Pick<Extract<LineWorkerEvent, { type: 'batch' }>, 'accountId' | 'workerInstanceId' | 'controlEpoch'>
  & { envelopes: readonly InboundEnvelope[] };
export type { AgentAdmissionAuthorization };

/** Layer 2 at insert time: content, rule version and reply id bridged from the live raw inside the insert transaction. */
function liveProjectionValues(envelope: InboundEnvelope): [string | null, number, string | null] {
  const bridged = bridgeLiveMessage({ raw: envelope.raw, contact: envelope.contact });
  return [bridged?.content ? JSON.stringify(bridged.content) : null, bridged?.version ?? 0,
    bridged?.replyToMessageId ?? envelope.replyToMessageId];
}

function systemLoginObservation(envelope: InboundEnvelope, receipt?: { controlEpoch: number;
  receiptMode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED'; sensitive: boolean }): ExternalObservation {
  return { observationId: envelope.messageId, canonicalMessageId: envelope.messageId,
    nativeConversationKind: envelope.chatType, nativeConversationId: envelope.chatId, nativeMessageId: envelope.messageId,
    chatType: envelope.chatType, chatId: envelope.chatId, senderId: envelope.senderId,
    livePayload: { raw: envelope.raw, eventId: envelope.eventId, ...(envelope.contact ? { contact: envelope.contact } : {}),
      ...(receipt && envelope.ingestion.source === 'live' ? { recovery: { envelope, ...receipt } } : {}) },
    mentionIds: envelope.mentionIds, mentionRanges: envelope.mentionRanges,
    attachments: envelope.attachments.map((item) => ({ ...item, expiresAt: null })),
    kind: envelope.kind, text: envelope.text, occurredAt: envelope.occurredAt };
}

export type SquareCursorState = Readonly<{ syncToken: string; lastBatchId: string | null; lastDigest: string | null }>;
export type SquareBatchInput = Readonly<{
  accountId: string; batchId: string; tokenBefore: string | null; tokenAfter: string;
  envelopes: readonly ArchiveInboundEnvelope[];
  /** `squareMid` (the community, s...) and `ownMemberMid` (this account's member in it, p...) come from the same getSquareChat read as the title. */
  titles?: readonly { chatId: string; title?: string | undefined; squareMid?: string | undefined; ownMemberMid?: string | undefined }[];
  /** When given, the worker lease must match the account binding, as for a Talk batch. */
  lease?: Readonly<{ workerInstanceId: string; controlEpoch: number }>;
}>;
export type SquareBatchResult =
  | { status: 'stored'; inserted: number }
  | { status: 'replay' }
  | { status: 'digest_conflict' }
  | { status: 'token_conflict' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** JSON with sorted object keys, so equal batches always give equal digests. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

/**
 * `communityIds` maps a community chat (m...) to its community id (s...). A thread conversation row gets
 * native_metadata { parentChatId, communityId }: the community id is copied from the community chat, so the grant queries that join by
 * conversations.native_metadata->>'communityId' give a thread the grants of its community.
 */
function squareObservation(envelope: ArchiveInboundEnvelope, communityIds: ReadonlyMap<string, string> = new Map()): ExternalObservation {
  return { observationId: envelope.messageId, canonicalMessageId: envelope.messageId,
    ...(envelope.chatType === 'thread' && envelope.parentChatId !== undefined
      ? { nativeMetadata: { midType: null, parentChatId: envelope.parentChatId, communityId: communityIds.get(envelope.parentChatId) ?? null } } : {}),
    nativeConversationKind: envelope.chatType, nativeConversationId: envelope.chatId, nativeMessageId: envelope.messageId,
    chatType: envelope.chatType, chatId: envelope.chatId, senderId: envelope.senderId,
    ...(envelope.senderName === undefined ? {} : { senderName: envelope.senderName }),
    livePayload: { raw: envelope.raw, eventId: envelope.eventId, ...(envelope.contact ? { contact: envelope.contact } : {}) },
    mentionIds: envelope.mentionIds, mentionRanges: envelope.mentionRanges,
    attachments: envelope.attachments.map((item) => ({ ...item, expiresAt: null })),
    kind: envelope.kind, text: envelope.text, occurredAt: envelope.occurredAt };
}

export type RoutingDecision =
  /** `session`: the message enters the conversation Session of a direct chat; the admission creates no job for it. */
  /** `unrouted`: a check of the message failed (an ownership lookup). It gets no route and no job, so the heal of the unrouted live messages asks again. */
  | { eligible: false; action?: 'ignore' | 'stop' | 'new' | 'status' | 'session' | 'unrouted'; primaryAdminSenderId?: string }
  | { eligible: false; workspaceFailure: { provider: AgentProvider; prompt: string; workspacePath: string | null;
      code: 'INVALID_WORKSPACE'; reason: string }; authorization?: AgentAdmissionAuthorization; primaryAdminSenderId?: string;
      /** The provider came from a one-off `/agent <provider> <text>` prefix (agent_jobs.provider_pinned). */
      providerPinned?: true }
  | { eligible: true; provider: AgentProvider; prompt: string; workspacePath: string;
      authorization?: AgentAdmissionAuthorization; primaryAdminSenderId?: string;
      /** The provider came from a one-off `/agent <provider> <text>` prefix (agent_jobs.provider_pinned). */
      providerPinned?: true };

export type PendingRouteAction = 'stop' | 'new' | 'status';
export type PendingRoute = { key: ConversationKey; messageId: string };
export type UnroutedLiveSourceMessage = Readonly<{ observationId: string; envelope: InboundEnvelope | null; receiptMode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED'; receiptControlEpoch: number; sensitive: boolean;
  /** An applied `/stop` or `/new` of the same chat arrived after this message: it must not enter the Session at heal time (it gets an `ignore` route). */
  olderThanAppliedCommand: boolean }>;
export type PendingCommandRoute = { key: ConversationKey; messageId: string; action: 'stop' | 'new' };

export interface IngestResult {
  disposition: 'inserted' | 'duplicate';
  durableCursor: string | null;
  messageChanged?: boolean;
  jobId?: string;
  jobStatus?: { accountId: string; chatType: ConversationKey['chatType']; chatId: string; sourceMessageId: string; jobId: string; status: 'queued' | 'failed'; revision: string; freeMode?: boolean };
}

export interface MessageSearchQuery {
  key?: ConversationKey;
  accountId?: string;
  /** Takes precedence over accountId; 'agent' spans every account in the Agent lineage. */
  scope?: MessageSearchScope;
  senderId?: string;
  text?: string;
  from?: string;
  to?: string;
  hasAttachment?: boolean;
  attachmentKind?: Attachment['kind'];
  limit: number;
}

export interface MessageSearchResult {
  accountId: string;
  chatType: ConversationKey['chatType'];
  chatId: string;
  messageId: string;
  senderId: string;
  senderName?: string | null;
  isOwn?: boolean;
  conversationTitle?: string | null;
  text: string | null;
  occurredAt: string;
  /** 'agent' when the source account belongs to the Agent lineage (current or former). */
  lineage?: 'agent' | null;
}

export type MessageListResult = MessageSearchResult & {
  kind: InboundEnvelope['kind'];
  content: MessageContent | null;
  sticker: StickerDescriptor | null;
  mentionRanges: MentionRange[];
  /** Readers whose position covers this own message (direct/group/room); absent when not applicable or 0. */
  readCount?: number;
  /** Reactions derived from raw.native.row._reactionStatus; absent when the message has none. */
  reactions?: Array<MessageReaction & { reactorNames: string[]; /** The account's own reaction is in this group. */ own?: boolean }>;
};

export interface MessageReaderRecord { mid: string; name: string; readAt: string }

const NUMERIC_ID_SQL = (col: string): string => `(CASE WHEN ${col} ~ '^[0-9]{1,20}$' THEN ${col}::numeric END)`;

export interface Attachment {
  attachmentId: string;
  externalAttachmentId: string;
  accountId: string;
  chatType: ConversationKey['chatType'];
  chatId: string;
  messageId: string;
  /** Source message author read from the durable message row, never from a worker response. */
  senderId?: string;
  senderDisplayName?: string | null;
  kind: 'image' | 'video' | 'audio' | 'file';
  name: string | null;
  mimeType: string | null;
  status: 'queued' | 'downloading' | 'ready' | 'failed' | 'expired';
  relativePath: string | null;
  sha256: string | null;
  sizeBytes: number | null;
  error: string | null;
  occurredAt: string;
  retryCount: number;
  retryAfter: string | null;
  createdAt: string;
  expiresAt: string | null;
  updatedAt: string;
  lineMessage: JsonValue;
  /** Native extension row envelope (raw.native) of an External Monitor message. Null for any other source. */
  nativeEnvelope: JsonValue | null;
  externalSource: boolean;
}

/** Source row of one External Monitor attachment (table external_attachment_sources). */
export type ExternalAttachmentSourceKind = 'saved' | 'original' | 'original_preview' | 'thumbnail';
export type ExternalAttachmentSourceStatus = 'ready' | 'thumb_ready' | 'not_cached' | 'hmac_failed' | 'key_missing' | 'format_invalid';
export interface ExternalAttachmentSource {
  attachmentId: string;
  accountId: string;
  /** Path of the official cache file, relative to the official cache root, with `/` separators. */
  originalCachePath: string | null;
  sourceKind: ExternalAttachmentSourceKind | null;
  sourceStatus: ExternalAttachmentSourceStatus;
  /** Managed path of the preview file (reduced original or thumbnail), or null. */
  thumbnailRelativePath: string | null;
  thumbnailSha256: string | null;
  checkedAt: string;
}

/** Splits the stored `raw` of an attachment message into the worker message and the native envelope. */
export function attachmentRawFields(raw: Record<string, JsonValue>): { lineMessage: JsonValue; nativeEnvelope: JsonValue | null } {
  return { lineMessage: raw.message ?? raw, nativeEnvelope: raw.native ?? null };
}

/** Display-only attachment name fallback; provider and database IDs are never labels. */
export const ATTACHMENT_DISPLAY_NAME_SQL = `COALESCE(NULLIF(BTRIM(a.name), ''), CASE a.kind
  WHEN 'image' THEN '圖片' WHEN 'video' THEN '影片' WHEN 'audio' THEN '語音' ELSE '檔案' END)`;

export type AttachmentPriorState = Pick<Attachment, 'status' | 'retryCount' | 'retryAfter' | 'expiresAt' | 'error'>;

export type AttachmentMutation = ConversationKey & {
  attachmentId: string;
  workerInstanceId: string;
  controlEpoch: number;
};

export type AttachmentAttemptMutation = Omit<AttachmentMutation, 'controlEpoch'> & { attemptToken: string; ownerId: string };

/** Fixed execution owner of the Primary Admin download bridge. The bridge has no worker binding. */
export const OFFICIAL_BRIDGE_OWNER_ID = '5f0e9a52-8c1d-4b6e-9a47-0d1b7c3a2f10';
/** Fixed value of `download_worker_instance_id` for a row that the download bridge holds. */
export const OFFICIAL_BRIDGE_WORKER_ID = 'official-download-bridge';
/** Count of attachments of one kind by the latest bridge verification result. */
export interface BridgeVerificationKindCounts { match: number; mismatch: number; notInStore: number; nativeIncomplete: number; storeIncomplete: number }
export interface BridgeVerificationCounts { image: BridgeVerificationKindCounts; file: BridgeVerificationKindCounts; video: BridgeVerificationKindCounts; audio: BridgeVerificationKindCounts }
/** Lease of a bridge claim. A large file read over the debugging pipe can last several minutes. */
const OFFICIAL_BRIDGE_LEASE_INTERVAL = '15 minutes';
export type ExternalBridgeAttempt = { attachmentId: string; accountId: string; attemptToken: string };

export type AttachmentActivityRecord = {
  accountId: string; chatType: ConversationKey['chatType']; chatId: string;
  kind: Attachment['kind']; status: Attachment['status']; retryCount: number; updatedAt: string;
};
/** One `attachments` row of the `/log` export. `retryAfter` is the database text of the time, or `infinity`. */
export type LogAttachmentRow = {
  attachmentId: string; kind: Attachment['kind']; status: Attachment['status']; retryCount: number;
  error: string | null; retryAfter: string | null; createdAt: string; updatedAt: string;
};
export type AttachmentStateRecord = {
  attachmentId: string; messageId: string; kind: Attachment['kind']; name: string; mimeType: string;
  sizeBytes: number; status: Attachment['status']; canRetryManually: boolean;
  /** Why a queued attachment cannot download now. It is absent when the row has no block reason. */
  blockReason?: AttachmentBlockReason;
  /** Set for a not-ready image that has a preview file. It never holds a path or hash. */
  previewKind?: 'original_preview' | 'thumbnail';
};
export type TerminalAttachmentErrorRecord = Pick<AttachmentActivityRecord, 'accountId' | 'chatType' | 'chatId' | 'kind' | 'status' | 'retryCount' | 'updatedAt'>;

export type ConversationCatalogEntry = Readonly<{
  chatType: ConversationKey['chatType'];
  chatId: string;
  title: string;
  picturePath?: string | null;
  /** Group only: false when GroupExtra.addFriendDisabled is true. Absent changes nothing. */
  canAddMemberAsFriend?: boolean;
  /** `friend`: true is on the friend list (native_status 1); false is a blocked friend (2, FRIEND_BLOCKED); absent changes nothing. */
  members: readonly Readonly<{ memberId: string; displayName: string | null; nickname?: string | null; picturePath?: string | null;
    friend?: boolean }>[];
}>;

/** Recalled and source-deleted messages: MCP reads return their stored content with recalled: true; send and forward sources are masked with these predicates. */
const AGENT_MASKED_SQL = "(m.content->>'type' = 'unsent' OR m.raw ? 'sourceDeleted')";
/** The text an Agent read shows: text_content, or for an event row with no text_content the system line in content->>'text'. */
const AGENT_TEXT_SQL = `CASE WHEN m.kind = 'event' AND coalesce(m.text_content, '') = '' THEN coalesce(m.content->>'text', m.text_content) ELSE m.text_content END`;
/** Send and forward sources only. MCP reads use AGENT_TEXT_SQL without the mask. */
const AGENT_VISIBLE_TEXT_SQL = `CASE WHEN ${AGENT_MASKED_SQL} THEN NULL ELSE ${AGENT_TEXT_SQL} END`;
/** Member system events only: type 0 (community join and removal lines) and type 18 (group chat events). Notes and other event rows are excluded. */
const MEMBER_EVENT_SQL = `(m.kind = 'event' AND m.content->>'nativeContentType' IN ('0', '18'))`;
/** A member system event names a member in its event data (raw). Only an input with the shape of a LINE id matches. The text cast runs for member events only. */
const eventRawHasIdSql = (placeholder: string): string =>
  `CASE WHEN ${MEMBER_EVENT_SQL} AND ${placeholder} ~ '^[a-z][0-9a-f]{32}$' THEN position(${placeholder} in m.raw::text) > 0 ELSE false END`;
/** A member system event names a member in its event line. */
const eventLineHasNameSql = (placeholder: string): string =>
  `(${MEMBER_EVENT_SQL} AND position(lower(${placeholder}) in lower(coalesce(m.content->>'text', ''))) > 0)`;

/** The direction of a stored message as an MCP record reports it; the direction filter compares against this same expression. */
const MESSAGE_DIRECTION_SQL = `CASE WHEN ${ownMessageSql('m', 'la')} THEN 'outbound' ELSE 'inbound' END`;

/** SQL placeholders (such as '$1') for the visibility rules that every MCP message read shares. */
interface MessageScopePlaceholders {
  accountIds: string;
  scopeAccountIds: string;
  scopeChatType: string;
  scopeChatId: string;
  extraScopes: string;
  lineageOrder: string;
}

/**
 * Which stored messages an MCP principal may see (alias m): authorized accounts, local Agent room excluded, conversation scope
 * with linked chats, and one copy of each message across the Agent lineage. queryTargetMessageRows and listActiveChats both embed
 * this fragment so that their row sets cannot differ.
 */
function messageScopeWhereSql(p: MessageScopePlaceholders): string {
  return `m.account_id = ANY(${p.accountIds}::text[])
         AND (m.kind <> 'event' OR m.content IS NOT NULL)
         AND m.chat_id <> '__local_agent_room__'
         AND (${p.scopeAccountIds}::text[] IS NULL OR (m.account_id = ANY(${p.scopeAccountIds}::text[]) AND m.chat_type = ${p.scopeChatType} AND m.chat_id = ${p.scopeChatId})
           OR EXISTS (SELECT 1 FROM jsonb_to_recordset(${p.extraScopes}::jsonb) AS x(chat_type text, chat_id text)
                      WHERE m.account_id = ANY(${p.scopeAccountIds}::text[]) AND x.chat_type = m.chat_type AND x.chat_id = m.chat_id))
         AND (cardinality(${p.lineageOrder}::text[]) = 0 OR NOT EXISTS (
           SELECT 1 FROM messages m2 WHERE m2.account_id = ANY(${p.accountIds}::text[]) AND m2.chat_type = m.chat_type AND m2.chat_id = m.chat_id
             AND m2.message_id = m.message_id
             AND array_position(${p.lineageOrder}::text[], m2.account_id) < array_position(${p.lineageOrder}::text[], m.account_id)))`;
}

/** Values for MessageScopePlaceholders, in the order scopeAccountIds, scopeChatType, scopeChatId, extraScopes, lineageOrder. */
function messageScopeValues(
  lineage: { scopeAccountIds: string[] | null; order: string[] },
  input: { conversationScope?: ConversationKey; extraConversationScopes?: readonly Pick<ConversationKey, 'chatType' | 'chatId'>[] },
): [string[] | null, string | null, string | null, string, string[]] {
  return [
    lineage.scopeAccountIds,
    input.conversationScope?.chatType ?? null,
    input.conversationScope?.chatId ?? null,
    JSON.stringify((input.extraConversationScopes ?? []).map((scope) => ({ chat_type: scope.chatType, chat_id: scope.chatId }))),
    lineage.order,
  ];
}

interface MessageFilterPlaceholders {
  chatType: string;
  from: string;
  to: string;
  excludeChatIds: string;
  direction: string;
  kinds: string;
  excludeKinds: string;
}

/** Filters shared by query_target_messages_by_time and list_active_chats (aliases m, la). A null value turns a filter off. */
function messageFilterWhereSql(p: MessageFilterPlaceholders): string {
  return `(${p.chatType}::text IS NULL OR m.chat_type = ${p.chatType})
         AND (${p.from}::timestamptz IS NULL OR m.occurred_at >= ${p.from}::timestamptz)
         AND (${p.to}::timestamptz IS NULL OR m.occurred_at <= ${p.to}::timestamptz)
         AND (${p.excludeChatIds}::text[] IS NULL OR NOT (m.chat_id = ANY(${p.excludeChatIds}::text[])))
         AND (${p.direction}::text IS NULL OR ${MESSAGE_DIRECTION_SQL} = ${p.direction}::text)
         AND (${p.kinds}::text[] IS NULL OR m.kind = ANY(${p.kinds}::text[]))
         AND (${p.excludeKinds}::text[] IS NULL OR NOT (m.kind = ANY(${p.excludeKinds}::text[])))`;
}

/** Optional filters of the by-time read; arrays that are absent or empty are off. */
interface MessageFilterInput {
  excludeChatIds?: readonly string[];
  direction?: McpMessageRecord['direction'];
  kinds?: readonly McpMessageRecord['kind'][];
  excludeKinds?: readonly McpMessageRecord['kind'][];
}

/** Values for MessageFilterPlaceholders after chatType/from/to: excludeChatIds, direction, kinds, excludeKinds. */
function messageFilterValues(input: MessageFilterInput): [string[] | null, string | null, string[] | null, string[] | null] {
  const list = <T extends string>(values: readonly T[] | undefined): T[] | null => (values && values.length > 0 ? [...values] : null);
  return [list(input.excludeChatIds), input.direction ?? null, list(input.kinds), list(input.excludeKinds)];
}

/** Chat types the Agent may send to. A thread is never a send target. */
export const SEND_CHAT_TYPES = ['direct', 'group', 'room', 'community'] as const;
export type SendChatType = (typeof SEND_CHAT_TYPES)[number];
/** Attachment status that means the file is stored on disk (what markAttachmentReady writes). */
export const ATTACHMENT_STORED_STATUS = 'ready' as const;

export type RecentChatMessage = Readonly<{
  messageId: string; senderId: string; senderDisplayName: string; kind: string; text: string | null; occurredAt: string;
}>;

export type SendTargetRecord = Readonly<{
  no: number; chatType: SendChatType; chatId: string; title: string | null; members: string[]; memberCount: number;
}>;
export type SendAttachment = Readonly<{
  attachmentId: string; accountId: string; kind: Attachment['kind']; name: string | null; status: Attachment['status'];
  relativePath: string | null; sha256: string | null; sizeBytes: number | null;
}>;
export type SendSourceMessage = Readonly<{ kind: string; text: string | null; masked: boolean; attachments: SendAttachment[] }>;
export type LineSendAuditRow = Readonly<{
  jobId: string; accountId: string; principalId: string; chatType: SendChatType; chatId: string; itemIndex: number;
  itemKind: 'text' | 'message' | 'attachment' | 'file'; byteSize: number; status: 'sent' | 'failed' | 'unknown' | 'denied' | 'skipped'; errorCode?: string | null;
  /** Stable row id; a second insert with the same id makes no second row. */
  sendId?: string;
}>;
type SendAttachmentRow = {
  attachment_id: string; account_id: string; kind: Attachment['kind']; name: string | null; status: Attachment['status'];
  relative_path: string | null; sha256: string | null; size_bytes: string | null;
};
const toSendAttachment = (row: SendAttachmentRow): SendAttachment => ({
  attachmentId: row.attachment_id, accountId: row.account_id, kind: row.kind, name: row.name, status: row.status, relativePath: row.relative_path,
  sha256: row.sha256, sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
});

type LineJobRow = { job_id: string; status: 'queued' | 'failed'; revision: string; free_mode?: boolean };

/**
 * Admission authority of the worker of an account. Locks account_control and the account row (shared) in the caller's transaction.
 * `current` is false when the worker lease, the control epoch or the logged-in source no longer match. `mode` is the account mode.
 */
async function checkAdmissionAuthority(client: PoolClient, accountId: string, workerInstanceId: string, controlEpoch: number):
Promise<{ current: boolean; mode: string | null }> {
  const control = await client.query<{ control_epoch: string }>('SELECT control_epoch FROM account_control WHERE singleton=true FOR SHARE');
  const authority = await client.query<{ mode: string; worker_instance_id: string | null; worker_binding_epoch: string | null;
    connection_mode: string; own_mid: string | null; selected_source_id: string | null; selected_source_generation: string | null;
    source_type: string | null; source_state: string | null; verified_account_mid: string | null }>(
    `SELECT a.mode,a.worker_instance_id,a.worker_binding_epoch,a.connection_mode,a.own_mid,a.selected_source_id,
      a.selected_source_generation,s.source_type,s.state AS source_state,s.verified_account_mid
     FROM line_accounts a LEFT JOIN line_account_sources s ON s.account_id=a.account_id
       AND s.source_id=a.selected_source_id AND s.generation=a.selected_source_generation
     WHERE a.account_id=$1 FOR SHARE OF a`, [accountId]);
  const account = authority.rows[0];
  const stale = !account || account.worker_instance_id !== workerInstanceId
    || Number(account.worker_binding_epoch) !== controlEpoch || controlEpoch > Number(control.rows[0]?.control_epoch)
    || (account.mode === 'ACTIVE_CONTROL' && controlEpoch !== Number(control.rows[0]?.control_epoch))
    || account.connection_mode !== 'SYSTEM_LOGIN' || !account.selected_source_id || account.source_type !== 'SYSTEM_LOGIN'
    || account.source_state !== 'ACTIVE' || account.own_mid !== account.verified_account_mid;
  return { current: !stale, mode: account?.mode ?? null };
}

/** True when no Primary Admin sender is required, or when that sender is still bound as Primary Admin of the Agent role. */
async function isPrimaryAdminStillBound(client: PoolClient, accountId: string, primaryAdminSenderId: string | undefined,
  chatType: ConversationKey['chatType'], chatId: string): Promise<boolean> {
  if (primaryAdminSenderId === undefined) return true;
  // A community sender is a Square member: the mark PRIMARY_ADMIN of its ACTIVE grant is the binding.
  if (chatType === 'community' || chatType === 'thread') return lockAndCheckCommunityPrimaryAdmin(client, accountId, chatId, primaryAdminSenderId);
  return (await client.query(
    `SELECT 1 FROM account_administrators WHERE agent_role='AGENT' AND role='PRIMARY_ADMIN' AND user_id=$2
       AND ${currentRoleAccountSql('$1', 'AGENT')} FOR SHARE OF account_administrators`,
    [accountId, primaryAdminSenderId])).rowCount === 1;
}

const selectLineJob = (client: PoolClient, accountId: string, messageId: string): Promise<QueryResult<LineJobRow>> => client.query<LineJobRow>(
  `SELECT job_id,status,free_mode,((extract(epoch FROM updated_at)*1000000)::numeric(20,0))::text revision
   FROM agent_jobs WHERE account_id=$1 AND source_type='line' AND source_message_id=$2 AND retry_of_job_id IS NULL`, [accountId, messageId]);

/**
 * Finds the LINE job of a source message, or inserts it (status queued, or failed with a failed event for a workspace failure).
 * Runs in the caller's transaction. Returns null when the account holds no Agent session (the message gets no Agent job).
 * buildPrompt runs only when the job is new. turnId links the job to its Turn.
 */
async function findOrInsertLineJob(client: PoolClient, input: {
  accountId: string; chatType: ConversationKey['chatType']; chatId: string; senderId: string; messageId: string; controlEpoch: number;
  provider: AgentProvider; workspacePath: string; failure?: { code: string; reason: string }; authorization?: AgentAdmissionAuthorization;
  /** True when the provider came from a one-off `/agent <provider> <text>` prefix. */
  providerPinned?: boolean;
  turnId: string | null; buildPrompt: () => Promise<string>;
}): Promise<LineJobRow | null> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,2))', [`${input.accountId}:${input.messageId}`]);
  let job = (await selectLineJob(client, input.accountId, input.messageId)).rows[0];
  if (job) return job;
  const prompt = await input.buildPrompt();
  // The session belongs to the Agent role: an account that does not hold the AGENT role now has none and gets no Agent job.
  const sessionGeneration = await lockAgentSession(client, { accountId: input.accountId, chatType: input.chatType, chatId: input.chatId, provider: input.provider });
  if (sessionGeneration === null) return null;
  const jobId = randomUUID();
  const inserted = await client.query<LineJobRow>(
    `INSERT INTO agent_jobs(job_id,account_id,chat_type,chat_id,provider,source_type,source_message_id,source_sender_id,prompt,workspace_path,
       generation,creation_epoch,status,completed_at,direct_friend_grant_id,direct_friend_grant_version,turn_id,provider_pinned)
     VALUES($1,$2,$3,$4,$5,'line',$6,$7,$8,$9,$10,$11,$12,CASE WHEN $12='failed' THEN now() ELSE NULL END,$13,$14,$15,$16)
     ON CONFLICT(account_id,source_message_id) WHERE source_type='line' AND retry_of_job_id IS NULL DO NOTHING
     RETURNING job_id,status,free_mode,((extract(epoch FROM updated_at)*1000000)::numeric(20,0))::text revision`,
    [jobId,input.accountId,input.chatType,input.chatId,input.provider,input.messageId,input.senderId,prompt,input.workspacePath,sessionGeneration,
      input.controlEpoch,input.failure?'failed':'queued',input.authorization?.directGrantId??null,input.authorization?.directGrantVersion??null,input.turnId,input.providerPinned===true]);
  job = inserted.rows[0] ?? (await selectLineJob(client, input.accountId, input.messageId)).rows[0];
  if (!job) throw new Error('Agent job insert did not produce or find a job');
  if (input.failure && inserted.rowCount) await client.query('INSERT INTO agent_events(job_id,event) VALUES($1,$2::jsonb)',
    [job.job_id,JSON.stringify({type:'failed',code:input.failure.code,message:input.failure.reason,retryable:false})]);
  return job;
}

/** The decision for one Turn job: a prompt decision of RoutingDecision (eligible, or a workspace failure). */
export type TurnJobDecision = (Extract<RoutingDecision, { eligible: true }> | Extract<RoutingDecision, { workspaceFailure: unknown }>);

export interface AdmitTurnJobInput {
  accountId: string;
  chatType: 'direct';
  chatId: string;
  turnId: string;
  /** The first message of the Turn. The job is unique for (accountId, sourceMessageId). */
  sourceMessageId: string;
  senderId: string;
  workerInstanceId: string;
  controlEpoch: number;
  decision: TurnJobDecision;
}

/** One stored message of a conversation Turn (see MessageRepository.loadTurnMessageContents). */
export interface TurnMessageContents {
  messageId: string;
  chatId: string;
  senderId: string;
  kind: string;
  /** The text for the prompt. For a contact message it is the contact card line. */
  text: string | null;
  /** The stored visible text without the contact card line. The task match reads it. */
  storedText: string | null;
  replyToMessageId: string | null;
  mentionIds: string[];
  attachmentName: string | null;
}

export type AdmitTurnJobResult =
  | { kind: 'job'; jobId: string; status: 'queued' | 'failed'; revision: string }
  | { kind: 'no_binding' }
  | { kind: 'not_authorized' }
  | { kind: 'no_agent_session' };

export class MessageRepository {
  private pendingAttachmentConnections = 0;
  private readonly pendingReadFences = new Set<Promise<void>>();
  private static readonly MAX_PENDING_ATTACHMENT_CONNECTIONS = 4;
  /** Each attachment recovery transaction reads at most this number of rows. */
  private static readonly ATTACHMENT_RECOVERY_PAGE_SIZE = 500;
  /** Maximum number of candidate ids that one `recoverAttachments` call returns. */
  private static readonly ATTACHMENT_CANDIDATE_LIMIT = 256;
  constructor(private readonly pool: Pool) {}

  private async boundedRead<T extends QueryResultRow>(query: string, values: unknown[] = [], timeoutMs = 2000): Promise<QueryResult<T>> {
    let client: PoolClient | undefined;
    let timedOut = false;
    let acquired = false;
    let released = false;
    const release = (destroy = false) => {
      if (!client || released) return;
      released = true;
      client.release(destroy);
    };
    const acquisition = this.pool.connect().then((value) => {
      acquired = true;
      client = value;
      if (timedOut) { release(true); throw new Error('ATTACHMENT_READ_TIMEOUT'); }
      return value;
    });
    let read!: Promise<QueryResult<T>>;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        release(true);
        const fence = read.then(() => undefined, () => undefined);
        this.pendingReadFences.add(fence);
        void fence.then(() => this.pendingReadFences.delete(fence));
        reject(new Error('ATTACHMENT_READ_TIMEOUT'));
      }, timeoutMs);
    });
    read = (async () => {
      const connection = await acquisition;
      try {
        await connection.query('BEGIN READ ONLY');
        await connection.query(`SET LOCAL statement_timeout = '${Math.trunc(timeoutMs)}ms'`);
        const result = await connection.query<T>(query, values);
        if (timedOut) throw new Error('ATTACHMENT_READ_TIMEOUT');
        await connection.query('COMMIT');
        return result;
      } catch (error) {
        if (!timedOut) await connection.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally { release(timedOut); }
    })();
    try { return await Promise.race([read, deadline]); }
    finally {
      if (timer) clearTimeout(timer);
      if (!acquired) void acquisition.then(() => release(true), () => undefined);
    }
  }

  async waitForReadDrain(): Promise<void> { await Promise.all([...this.pendingReadFences]); }

  private async withAttachmentTransaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    if (this.pendingAttachmentConnections >= MessageRepository.MAX_PENDING_ATTACHMENT_CONNECTIONS) {
      throw Object.assign(new Error('Attachment database connection admission limit exceeded'), { code: 'ATTACHMENT_DB_ADMISSION_LIMIT' });
    }
    this.pendingAttachmentConnections += 1;
    let client: PoolClient | undefined;
    let released = false;
    let timedOut = false;
    const release = (destroy: boolean) => {
      if (!client || released) return;
      released = true;
      client.release(destroy);
    };
    const acquisition = this.pool.connect().then((acquired) => {
      this.pendingAttachmentConnections -= 1;
      client = acquired;
      if (timedOut) release(true);
      return acquired;
    }, (error: unknown) => {
      this.pendingAttachmentConnections -= 1;
      throw error;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectDeadline!: (error: Error) => void;
    // The code reaches the audit detail (`code:<CODE>`) through diagnosticFailure.
    const deadlineError = Object.assign(new Error('Attachment database transaction deadline exceeded'), { code: 'ATTACHMENT_DB_DEADLINE' });
    const deadline = new Promise<never>((_resolve, reject) => { rejectDeadline = reject; });
    timer = setTimeout(() => {
      timedOut = true;
      release(true);
      rejectDeadline(deadlineError);
    }, 500);
    const run = async (): Promise<T> => {
      const connection = await acquisition;
      const ensureActive = () => { if (timedOut) throw deadlineError; };
      ensureActive();
      try {
        await connection.query('BEGIN'); ensureActive();
        await connection.query("SET LOCAL statement_timeout = '500ms'"); ensureActive();
        await connection.query("SET LOCAL lock_timeout = '400ms'"); ensureActive();
        const result = await operation(connection); ensureActive();
        await connection.query('COMMIT'); ensureActive();
        return result;
      } catch (error) {
        if (!timedOut) await connection.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    };
    try { return await Promise.race([run(), deadline]); }
    finally {
      if (timer) clearTimeout(timer);
      release(timedOut);
    }
  }

  async upsertConversationCatalog(accountId: string, conversations: readonly ConversationCatalogEntry[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const contacts = new Map<string, LineContactInput>();
      for (const conversation of conversations) {
        await client.query(
          `INSERT INTO conversations(account_id,chat_type,chat_id,title,picture_path,can_add_member_as_friend) VALUES($1,$2,$3,$4,$6,$7)
           ON CONFLICT (account_id,chat_type,chat_id) DO UPDATE SET
             title=CASE WHEN EXCLUDED.title <> '' THEN EXCLUDED.title ELSE conversations.title END,
             picture_path=CASE WHEN $5::boolean THEN EXCLUDED.picture_path ELSE conversations.picture_path END,
             can_add_member_as_friend=COALESCE(EXCLUDED.can_add_member_as_friend, conversations.can_add_member_as_friend), updated_at=now()`,
          [accountId, conversation.chatType, conversation.chatId, conversation.title,
            conversation.picturePath !== undefined, conversation.picturePath ?? null, conversation.canAddMemberAsFriend ?? null],
        );
        for (const member of conversation.members) contacts.set(member.memberId, {
          mid: member.memberId, displayName: member.displayName, ...(member.nickname === undefined ? {} : { nickname: member.nickname }),
          ...(member.picturePath === undefined ? {} : { picturePath: member.picturePath }),
          ...(member.friend === undefined ? {} : { nativeStatus: member.friend ? 1 : 2 }) });
        for (const member of conversation.members) await client.query(
          `INSERT INTO conversation_members(account_id,chat_type,chat_id,member_id,display_name,picture_path) VALUES($1,$2,$3,$4,$5,$7)
           ON CONFLICT(account_id,chat_type,chat_id,member_id) DO UPDATE SET
             display_name=COALESCE(EXCLUDED.display_name,conversation_members.display_name),
             picture_path=CASE WHEN $6::boolean THEN EXCLUDED.picture_path ELSE conversation_members.picture_path END,updated_at=now()`,
          [accountId, conversation.chatType, conversation.chatId, member.memberId, member.displayName,
            member.picturePath !== undefined, member.picturePath ?? null],
        );
      }
      // The same per-account contact store the native directory pass writes (source neutrality).
      await upsertLineContacts(client, accountId, [...contacts.values()]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  async getLiveCursor(accountId: string, signal?: AbortSignal): Promise<TalkCursorV1Dto | null> {
    if (signal?.aborted) throw new Error('Live cursor lookup cancelled');
    const result = await this.pool.query<{ cursor: string }>(
      "SELECT cursor FROM sync_cursors WHERE account_id = $1 AND source = 'live'", [accountId]);
    if (signal?.aborted) throw new Error('Live cursor lookup cancelled');
    return result.rows[0]?.cursor ? TalkCursorV1Schema.parse(JSON.parse(result.rows[0].cursor)) : null;
  }

  async prepareBatchConversations(batch: Extract<LineWorkerEvent, { type: 'batch' }>): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const control = await client.query<{ control_epoch: string }>('SELECT control_epoch FROM account_control WHERE singleton=true FOR SHARE');
      const account = await client.query<{ mode: string; worker_instance_id: string | null; worker_binding_epoch: string | null;
        connection_mode: string; own_mid: string | null; selected_source_id: string | null; selected_source_generation: string | null;
        source_type: string | null; source_state: string | null; verified_account_mid: string | null }>(
        `SELECT a.mode,a.worker_instance_id,a.worker_binding_epoch,a.connection_mode,a.own_mid,a.selected_source_id,
          a.selected_source_generation,s.source_type,s.state AS source_state,s.verified_account_mid
         FROM line_accounts a LEFT JOIN line_account_sources s ON s.account_id=a.account_id
           AND s.source_id=a.selected_source_id AND s.generation=a.selected_source_generation
         WHERE a.account_id=$1 FOR SHARE OF a`, [batch.accountId]);
      const row = account.rows[0];
      if (row?.connection_mode === 'EXTERNAL_MONITOR') throw new Error('External monitor is read-only');
      if (!row || row.worker_instance_id !== batch.workerInstanceId || Number(row.worker_binding_epoch) !== batch.controlEpoch
        || batch.controlEpoch > Number(control.rows[0]?.control_epoch)
        || (row.mode === 'ACTIVE_CONTROL' && batch.controlEpoch !== Number(control.rows[0]?.control_epoch))) throw new Error('Stale batch control epoch');
      if (row.connection_mode !== 'SYSTEM_LOGIN' || !row.selected_source_id || row.source_type !== 'SYSTEM_LOGIN'
        || row.source_state !== 'ACTIVE' || row.own_mid !== row.verified_account_mid) throw new Error('Stale login batch authority');
      for (const envelope of batch.envelopes) {
        if (envelope.accountId !== batch.accountId) throw new Error('Batch envelope account mismatch');
        await client.query(`INSERT INTO conversations(account_id,chat_type,chat_id) VALUES($1,$2,$3)
          ON CONFLICT(account_id,chat_type,chat_id) DO NOTHING`, [batch.accountId,envelope.chatType,envelope.chatId]);
      }
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  /** Compatibility entry point for existing repository callers and test doubles. */
  async ingestBatchAndRoute(batch: Extract<LineWorkerEvent, { type: 'batch' }>, decisions: readonly RoutingDecision[]) {
    if (batch.envelopes.length !== decisions.length) throw new Error('One routing decision is required per envelope');
    await this.prepareBatchConversations(batch);
    const stored = await this.ingestBatchSource(batch);
    const admitted = await this.admitLiveBatch(batch, decisions);
    await this.recordBatchRoutes(batch, admitted.routeDecisions, new Set(admitted.jobStatuses.map((status) => status.sourceMessageId)));
    return { ...stored, ...admitted };
  }

  async ingestBatchSource(
    batch: Extract<LineWorkerEvent, { type: 'batch' }>,
    sensitiveMessageIds: ReadonlySet<string> = new Set(),
    freshForForwarding = false,
    forwardingText:ReadonlyMap<string,string|null> = new Map(),
    /** Messages whose rules wake of the Agent tasks the caller sends after the commit (a direct or an Agent-addressed message that a chat job may answer). */
    skipTaskCaptureIds:ReadonlySet<string> = new Set(),
  ): Promise<{ inserted: number; duplicate: number; insertedMessageIds: string[]; changedMessageIds: string[]; jobIds: string[]; jobMessageIds: string[]; primaryAdminActionMessageIds: string[]; jobStatuses: NonNullable<IngestResult['jobStatus']>[];
    readPositionsChanged: number; readPositionChanges: ReadPositionChange[] }> {
    const readReceipts = ReadReceiptsSchema.parse(batch.readReceipts ?? []);
    const unsends = UnsendsSchema.parse(batch.unsends ?? []);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const control = await client.query<{ control_epoch: string }>(
        'SELECT control_epoch FROM account_control WHERE singleton = true FOR SHARE',
      );
      const authority = await client.query<{ mode: string; worker_instance_id: string | null; worker_binding_epoch: string | null;
        connection_mode: string; own_mid: string | null; selected_source_id: string | null; selected_source_generation: string | null;
        source_type: string | null; source_state: string | null; verified_account_mid: string | null }>(
        `SELECT a.mode,a.worker_instance_id,a.worker_binding_epoch,a.connection_mode,a.own_mid,a.selected_source_id,
          a.selected_source_generation,s.source_type,s.state AS source_state,s.verified_account_mid
         FROM line_accounts a LEFT JOIN line_account_sources s ON s.account_id=a.account_id
           AND s.source_id=a.selected_source_id AND s.generation=a.selected_source_generation
         WHERE a.account_id=$1 FOR SHARE OF a`, [batch.accountId],
      );
      const account = authority.rows[0];
      if (!account || account.worker_instance_id !== batch.workerInstanceId
        || Number(account.worker_binding_epoch) !== batch.controlEpoch
        || batch.controlEpoch > Number(control.rows[0]?.control_epoch)
        || (account.mode === 'ACTIVE_CONTROL' && batch.controlEpoch !== Number(control.rows[0]?.control_epoch))) {
        throw new Error('Stale batch control epoch');
      }
      if (account.connection_mode === 'EXTERNAL_MONITOR') {
        throw new Error('External monitor is read-only');
      }
      if (account.connection_mode !== 'SYSTEM_LOGIN' || !account.selected_source_id
        || account.source_type !== 'SYSTEM_LOGIN' || account.source_state !== 'ACTIVE'
        || account.own_mid !== account.verified_account_mid || !account.selected_source_generation) {
        throw new Error('Logged-in source authority is stale');
      }
      const sourceId = account.selected_source_id;
      const sourceGeneration = Number(account.selected_source_generation);
      if (!['ACTIVE_CONTROL', 'MONITOR_ONLY', 'PAUSED'].includes(account.mode)) throw new Error('Invalid login receipt mode');
      const receiptMode = account.mode as 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED';
      const batchDigest = createHash('sha256').update(JSON.stringify({ cursorBefore: batch.cursorBefore,
        cursorAfter: batch.cursorAfter, envelopes: batch.envelopes, readReceipts,
        ...(unsends.length === 0 ? {} : { unsends }) }), 'utf8').digest('hex');
      const priorSourceBatch = await client.query<{ payload_digest: string }>(
        'SELECT payload_digest FROM external_source_batches WHERE source_id=$1 AND generation=$2 AND batch_id=$3 FOR UPDATE',
        [sourceId, sourceGeneration, batch.batchId]);
      if (priorSourceBatch.rows[0] && priorSourceBatch.rows[0].payload_digest !== batchDigest) {
        throw new Error('Login source batch replay digest mismatch');
      }
      const sourceBatchReplay = Boolean(priorSourceBatch.rows[0]);
      if (!sourceBatchReplay) {
        const checkpoint = await client.query<{ cursor: TalkCursorV1Dto }>(
          'SELECT cursor FROM external_source_checkpoints WHERE source_id=$1 AND account_id=$2 AND generation=$3 FOR UPDATE',
          [sourceId, batch.accountId, sourceGeneration]);
        const currentCursor = checkpoint.rows[0]?.cursor;
        if (!currentCursor || currentCursor.revision !== batch.cursorBefore.revision
          || currentCursor.globalRev !== batch.cursorBefore.globalRev || currentCursor.individualRev !== batch.cursorBefore.individualRev) {
          throw new Error('Login source predecessor checkpoint mismatch');
        }
        await client.query(`INSERT INTO external_source_batches(source_id,account_id,generation,batch_id,payload_digest,result)
          VALUES ($1,$2,$3,$4,$5,'{}'::jsonb)`,
        [sourceId, batch.accountId, sourceGeneration, batch.batchId, batchDigest]);
      }
      let inserted = 0;
      let duplicate = 0;
      const insertedMessageIds: string[] = [];
      const changedMessageIds: string[] = [];
      const jobIds: string[] = [];
      const jobMessageIds: string[] = [];
      for (const [index, envelope] of batch.envelopes.entries()) {
        if (envelope.accountId !== batch.accountId) throw new Error('Batch envelope account mismatch');
        const staged = sourceBatchReplay ? { changed: false, conflict: false } : await stageSystemLoginObservation(client, {
          accountId: batch.accountId, sourceId, generation: sourceGeneration, batchId: batch.batchId,
          origin: envelope.ingestion.source === 'live' ? 'SYSTEM_LOGIN_LIVE' : 'SYSTEM_LOGIN_HISTORY',
          captureCanonicalExistence: true,
          observation: systemLoginObservation(envelope, { controlEpoch: batch.controlEpoch, receiptMode,
            sensitive: sensitiveMessageIds.has(envelope.messageId) }),
        });
        if (staged.conflict) throw new Error('Login source observation ID was reused with changed identity');
        const existed = sourceBatchReplay || staged.canonicalExisted === true;
        if (existed) {
          duplicate++;
          if (staged.changed) changedMessageIds.push(envelope.messageId);
          continue;
        }
        inserted++;
        insertedMessageIds.push(envelope.messageId);
        if (freshForForwarding && receiptMode !== 'PAUSED' && envelope.ingestion.source === 'live' && !sensitiveMessageIds.has(envelope.messageId)) {
          await captureScheduleForward(client,{ accountId:envelope.accountId,chatType:envelope.chatType,chatId:envelope.chatId,messageId:envelope.messageId,attachmentOrder:envelope.attachments.map((item)=>item.id) },forwardingText.has(envelope.messageId)?forwardingText.get(envelope.messageId):envelope.text);
          // Message watch of the Agent tasks: under a SAVEPOINT, so a capture failure never aborts this ingress transaction.
          if (!skipTaskCaptureIds.has(envelope.messageId)) await captureTaskTriggersSafely(client,{ accountId:envelope.accountId,chatType:envelope.chatType,chatId:envelope.chatId,messageId:envelope.messageId });
          // Group todo list: a mention of the Primary Admin or a reply to the Primary Admin. Under a SAVEPOINT, like the task watch.
          await captureTodoSafely(client,{ accountId:envelope.accountId,chatType:envelope.chatType,chatId:envelope.chatId,messageId:envelope.messageId });
        }
        if (staged.changed) changedMessageIds.push(envelope.messageId);
        if (envelope.ingestion.source === 'live' && envelope.kind !== 'event') await client.query(
          `UPDATE conversations c SET unread_count=unread_count+1, updated_at=now()
           WHERE c.account_id=$1 AND c.chat_type=$2 AND c.chat_id=$3 AND EXISTS
             (SELECT 1 FROM line_accounts la WHERE la.account_id=$1 AND la.own_mid IS DISTINCT FROM $4)`,
          [envelope.accountId, envelope.chatType, envelope.chatId, envelope.senderId]);
      }
      // Unsends run after the envelopes of the batch are stored, so an unsend that arrives with its message still applies.
      // A replayed batch was already applied in full, so it is not applied again.
      if (!sourceBatchReplay) {
        for (const unsend of unsends) {
          const unsent = await this.applyObservedUnsend(client, { accountId: batch.accountId, sourceId, generation: sourceGeneration,
            batchId: batch.batchId, unsend });
          if (unsent === 'unsent') changedMessageIds.push(unsend.messageId);
        }
      }
      const { readPositionsChanged, readPositionChanges } = await this.upsertReadPositions(client, batch.accountId, readReceipts);
      const source = 'live';
      const previous = await client.query<{ cursor: string }>(
        'SELECT cursor FROM sync_cursors WHERE account_id = $1 AND source = $2 FOR UPDATE', [batch.accountId, source],
      );
      const prior = previous.rows[0]?.cursor ? JSON.parse(previous.rows[0].cursor) as typeof batch.cursorAfter : null;
      const maxDecimal = (left: string, right: string) => BigInt(left) > BigInt(right) ? left : right;
      const cursorAfter = prior ? {
        version: 1,
        revision: maxDecimal(prior.revision, batch.cursorAfter.revision),
        globalRev: maxDecimal(prior.globalRev, batch.cursorAfter.globalRev),
        individualRev: maxDecimal(prior.individualRev, batch.cursorAfter.individualRev),
      } : batch.cursorAfter;
      await client.query(
        `INSERT INTO sync_cursors (account_id, source, cursor) VALUES ($1,$2,$3)
         ON CONFLICT (account_id, source) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = now()`,
        [batch.accountId, source, JSON.stringify(cursorAfter)],
      );
      if (!sourceBatchReplay) {
        await client.query(`UPDATE external_source_checkpoints SET cursor=$4::jsonb,updated_at=now()
          WHERE source_id=$1 AND account_id=$2 AND generation=$3`,
        [sourceId, batch.accountId, sourceGeneration, JSON.stringify(cursorAfter)]);
        await client.query(`UPDATE external_source_batches SET result=$4::jsonb
          WHERE source_id=$1 AND generation=$2 AND batch_id=$3`,
        [sourceId, sourceGeneration, batch.batchId, JSON.stringify({ inserted, duplicate })]);
      }
      await client.query('COMMIT');
      return { inserted, duplicate, insertedMessageIds, changedMessageIds: [...new Set(changedMessageIds)], jobIds: [], jobMessageIds: [], primaryAdminActionMessageIds: [], jobStatuses: [],
        readPositionsChanged, readPositionChanges };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /** The community chat (m...) that holds a thread (conversations.native_metadata.parentChatId), or null when the thread is unknown. */
  async resolveThreadParent(accountId: string, threadChatId: string): Promise<string | null> {
    const result = await this.pool.query<{ parent_chat_id: string | null }>(
      `SELECT native_metadata->>'parentChatId' AS parent_chat_id FROM conversations
       WHERE account_id=$1 AND chat_type='thread' AND chat_id=$2`, [accountId, threadChatId]);
    return result.rows[0]?.parent_chat_id ?? null;
  }

  /** Stored community (Square) sync state of one account, or null when the account has no stored token. */
  async readSquareCursor(accountId: string): Promise<SquareCursorState | null> {
    const result = await this.pool.query<{ sync_token: string; last_batch_id: string | null; last_digest: string | null }>(
      'SELECT sync_token,last_batch_id,last_digest FROM line_square_cursors WHERE account_id=$1', [accountId]);
    const row = result.rows[0];
    return row ? { syncToken: row.sync_token, lastBatchId: row.last_batch_id, lastDigest: row.last_digest } : null;
  }

  /**
   * Stores one community (Square) batch for archive only, in one transaction, with a compare-and-set on the sync token.
   * It never touches the Talk cursor, routes, jobs or read receipts.
   */
  async ingestSquareBatch(input: SquareBatchInput): Promise<SquareBatchResult> {
    const envelopes = ArchiveInboundEnvelopeSchema.array().max(SQUARE_BATCH_MAX_ENVELOPES).parse(input.envelopes);
    const titles = input.titles ?? [];
    const digest = createHash('sha256').update(canonicalJson({ batchId: input.batchId, tokenBefore: input.tokenBefore,
      tokenAfter: input.tokenAfter, envelopes, titles }), 'utf8').digest('hex');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const control = await client.query<{ control_epoch: string }>('SELECT control_epoch FROM account_control WHERE singleton=true FOR SHARE');
      const authority = await client.query<{ mode: string; worker_instance_id: string | null; worker_binding_epoch: string | null;
        connection_mode: string; own_mid: string | null; selected_source_id: string | null; selected_source_generation: string | null;
        source_type: string | null; source_state: string | null; verified_account_mid: string | null }>(
        `SELECT a.mode,a.worker_instance_id,a.worker_binding_epoch,a.connection_mode,a.own_mid,a.selected_source_id,
          a.selected_source_generation,s.source_type,s.state AS source_state,s.verified_account_mid
         FROM line_accounts a LEFT JOIN line_account_sources s ON s.account_id=a.account_id
           AND s.source_id=a.selected_source_id AND s.generation=a.selected_source_generation
         WHERE a.account_id=$1 FOR SHARE OF a`, [input.accountId]);
      const account = authority.rows[0];
      if (!account) throw new Error('Square batch account is unknown');
      if (input.lease && (account.worker_instance_id !== input.lease.workerInstanceId
        || Number(account.worker_binding_epoch) !== input.lease.controlEpoch
        || input.lease.controlEpoch > Number(control.rows[0]?.control_epoch)
        || (account.mode === 'ACTIVE_CONTROL' && input.lease.controlEpoch !== Number(control.rows[0]?.control_epoch)))) {
        throw new Error('Stale square batch control epoch');
      }
      if (account.connection_mode !== 'SYSTEM_LOGIN' || !account.selected_source_id || account.source_type !== 'SYSTEM_LOGIN'
        || account.source_state !== 'ACTIVE' || account.own_mid !== account.verified_account_mid || !account.selected_source_generation) {
        throw new Error('Logged-in source authority is stale');
      }
      const sourceId = account.selected_source_id;
      const generation = Number(account.selected_source_generation);
      for (const envelope of envelopes) if (envelope.accountId !== input.accountId) throw new Error('Batch envelope account mismatch');
      // The cursor row is the compare-and-set point. Two batches for one account cannot pass this lock together.
      // The advisory lock covers the first run, when there is no row to lock yet.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,3))', [`square:${input.accountId}`]);
      const cursor = await client.query<{ sync_token: string; last_batch_id: string | null; last_digest: string | null }>(
        'SELECT sync_token,last_batch_id,last_digest FROM line_square_cursors WHERE account_id=$1 FOR UPDATE', [input.accountId]);
      const row = cursor.rows[0];
      if (row?.last_batch_id === input.batchId) {
        await client.query('ROLLBACK');
        return row.last_digest === digest ? { status: 'replay' } : { status: 'digest_conflict' };
      }
      if ((row?.sync_token ?? null) !== input.tokenBefore) {
        await client.query('ROLLBACK');
        return { status: 'token_conflict' };
      }
      // The stage tables key every observation by batch, so the Square batch gets its own batch row.
      const sourceBatchId = `square:${input.batchId}`;
      await client.query(`INSERT INTO external_source_batches(source_id,account_id,generation,batch_id,payload_digest,result)
        VALUES ($1,$2,$3,$4,$5,'{}'::jsonb) ON CONFLICT(source_id,generation,batch_id) DO NOTHING`,
      [sourceId, input.accountId, generation, sourceBatchId, digest]);
      for (const item of titles) {
        // The community id (s...) goes to native_metadata.communityId. A title or id that is absent keeps the stored value.
        await client.query(
          `INSERT INTO conversations(account_id,chat_type,chat_id,title,native_metadata)
           VALUES($1,'community',$2,COALESCE($3::text,''),jsonb_build_object('midType',NULL::text,'parentChatId',NULL::text,'communityId',$4::text))
           ON CONFLICT(account_id,chat_type,chat_id) DO UPDATE SET title=COALESCE($3::text,conversations.title),
             native_metadata=CASE WHEN $4::text IS NULL THEN conversations.native_metadata
               ELSE jsonb_set(conversations.native_metadata,'{communityId}',to_jsonb($4::text)) END,
             updated_at=CASE WHEN conversations.title IS DISTINCT FROM COALESCE($3::text,conversations.title) THEN now() ELSE conversations.updated_at END`,
          [input.accountId, item.chatId, item.title ?? null, item.squareMid ?? null]);
        // The own member needs both ids. The row is replaced when LINE gives another member id for the community.
        if (item.squareMid !== undefined && item.ownMemberMid !== undefined) await client.query(
          `INSERT INTO community_own_members(account_id,square_mid,own_member_mid) VALUES($1,$2,$3)
           ON CONFLICT(account_id,square_mid) DO UPDATE SET own_member_mid=EXCLUDED.own_member_mid,
             updated_at=CASE WHEN community_own_members.own_member_mid IS DISTINCT FROM EXCLUDED.own_member_mid THEN now() ELSE community_own_members.updated_at END`,
          [input.accountId, item.squareMid, item.ownMemberMid]);
      }
      let inserted = 0;
      const observations: ExternalObservation[] = [];
      // The community id of each community chat that holds a thread of this batch (read after the titles above were stored).
      const parentChatIds = [...new Set(envelopes.flatMap((envelope) => envelope.chatType === 'thread' && envelope.parentChatId !== undefined ? [envelope.parentChatId] : []))];
      const communityIds = new Map<string, string>();
      if (parentChatIds.length > 0) {
        const parents = await client.query<{ chat_id: string; community_id: string | null }>(
          `SELECT chat_id, native_metadata->>'communityId' AS community_id FROM conversations
           WHERE account_id=$1 AND chat_type='community' AND chat_id=ANY($2::text[])`, [input.accountId, parentChatIds]);
        for (const row of parents.rows) if (row.community_id !== null) communityIds.set(row.chat_id, row.community_id);
      }
      for (const envelope of envelopes) {
        const observation = squareObservation(envelope, communityIds);
        observations.push(observation);
        const staged = await stageSystemLoginObservation(client, {
          accountId: input.accountId, sourceId, generation, batchId: sourceBatchId,
          origin: envelope.ingestion.source === 'live' ? 'SYSTEM_LOGIN_LIVE' : 'SYSTEM_LOGIN_HISTORY',
          captureCanonicalExistence: true, observation });
        if (staged.conflict) throw new Error('Square observation ID was reused with changed identity');
        if (staged.canonicalExisted === true) continue;
        inserted++;
        const own = isRecord(envelope.raw) && isRecord(envelope.raw.square) && envelope.raw.square.own === true;
        if (envelope.ingestion.source === 'live' && envelope.kind !== 'event' && !own) await client.query(
          `UPDATE conversations SET unread_count=unread_count+1, updated_at=now()
           WHERE account_id=$1 AND chat_type=$3 AND chat_id=$2`, [input.accountId, envelope.chatId, envelope.chatType]);
      }
      await upsertCommunityMemberNames(client, input.accountId, observations);
      await client.query(`UPDATE external_source_batches SET result=$4::jsonb WHERE source_id=$1 AND generation=$2 AND batch_id=$3`,
        [sourceId, generation, sourceBatchId, JSON.stringify({ inserted })]);
      await client.query(
        `INSERT INTO line_square_cursors(account_id,sync_token,last_batch_id,last_digest) VALUES($1,$2,$3,$4)
         ON CONFLICT(account_id) DO UPDATE SET sync_token=EXCLUDED.sync_token,last_batch_id=EXCLUDED.last_batch_id,
           last_digest=EXCLUDED.last_digest,updated_at=now()`,
        [input.accountId, input.tokenAfter, input.batchId, digest]);
      await client.query('COMMIT');
      return { status: 'stored', inserted };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async admitLiveBatch(batch: AdmissionBatch, decisions: readonly RoutingDecision[], monitorReceipt?: ExternalMonitorAgentReceipt): Promise<{
    jobIds: string[]; jobMessageIds: string[]; jobStatuses: NonNullable<IngestResult['jobStatus']>[]; primaryAdminActionMessageIds: string[];
    routeDecisions: RoutingDecision[];
  }> {
    if (batch.envelopes.length !== decisions.length) throw new Error('One routing decision is required per envelope');
    const client = await this.pool.connect();
    const jobIds: string[] = [], jobMessageIds: string[] = [], jobStatuses: NonNullable<IngestResult['jobStatus']>[] = [], primaryAdminActionMessageIds: string[] = [];
    const routeDecisions = [...decisions];
    try {
      await client.query('BEGIN');
      if (monitorReceipt) {
        if (batch.accountId !== monitorReceipt.agentAccountId || batch.controlEpoch !== monitorReceipt.controlEpoch
          || batch.envelopes.length !== 1 || batch.envelopes[0]?.messageId !== monitorReceipt.messageId
          || batch.envelopes[0]?.chatId !== monitorReceipt.targetChatId || batch.envelopes[0]?.chatType !== monitorReceipt.chatType
          || batch.envelopes[0]?.senderId !== monitorReceipt.senderId || batch.envelopes[0]?.accountId !== monitorReceipt.agentAccountId) throw new Error('Invalid monitor ingress');
        await lockMonitorAgentReceipt(client, monitorReceipt);
        await projectMonitorAgentReceipt(client, monitorReceipt, batch.envelopes[0]!);
      }
      const authority = await checkAdmissionAuthority(client, batch.accountId, batch.workerInstanceId, batch.controlEpoch);
      if (!authority.current) throw new Error('Stale login admission authority');
      if (authority.mode !== 'ACTIVE_CONTROL') {
        routeDecisions.fill({ eligible: false, action: 'ignore' });
        await client.query('COMMIT');
        return { jobIds, jobMessageIds, jobStatuses, primaryAdminActionMessageIds, routeDecisions };
      }
      for (const [index, envelope] of batch.envelopes.entries()) {
        if (envelope.ingestion.source !== 'live' || envelope.accountId !== batch.accountId) continue;
        const priorRoute = await client.query<{ action: string }>(
          'SELECT action FROM message_routes WHERE account_id=$1 AND message_id=$2 FOR SHARE',
          [batch.accountId, envelope.messageId]);
        if (priorRoute.rows[0]?.action === 'prompt') {
          const existing = await client.query<{ job_id: string; status: 'queued' | 'failed'; revision: string; free_mode: boolean }>(
            `SELECT job_id,status,free_mode,((extract(epoch FROM updated_at)*1000000)::numeric(20,0))::text revision
             FROM agent_jobs WHERE account_id=$1 AND source_type='line' AND source_message_id=$2 AND retry_of_job_id IS NULL`,
            [batch.accountId, envelope.messageId]);
          const job = existing.rows[0];
          if (job) {
            jobIds.push(job.job_id);
            jobStatuses.push({ accountId: batch.accountId, chatType: envelope.chatType, chatId: envelope.chatId,
              sourceMessageId: envelope.messageId, jobId: job.job_id, status: job.status, revision: job.revision,
              ...(job.free_mode === true ? { freeMode: true } : {}) });
            if (job.status === 'queued') jobMessageIds.push(envelope.messageId);
          }
          continue;
        }
        if (priorRoute.rowCount) continue;
        const requested = decisions[index]!;
        const primaryAdminStillBound = await isPrimaryAdminStillBound(client, batch.accountId, requested.primaryAdminSenderId,
          envelope.chatType, envelope.chatId);
        const requestedAuthorization = requested.eligible || 'workspaceFailure' in requested ? requested.authorization : undefined;
        const grantAuthorized = requestedAuthorization ? await this.lockAndCheckAgentAuthorization(client, batch.accountId,
          envelope.chatType, envelope.chatId, envelope.senderId, requestedAuthorization) : true;
        const decision: RoutingDecision = !grantAuthorized || !primaryAdminStillBound ? { eligible: false, action: 'ignore' } : requested;
        routeDecisions[index] = decision;
        if ('primaryAdminSenderId' in decision && decision.primaryAdminSenderId
          && (decision.eligible || 'workspaceFailure' in decision || ('action' in decision && decision.action !== 'ignore'))) {
          primaryAdminActionMessageIds.push(envelope.messageId);
        }
        const failure = !decision.eligible && 'workspaceFailure' in decision ? decision.workspaceFailure : undefined;
        if (!decision.eligible && !failure) continue;
        const job = await findOrInsertLineJob(client, {
          accountId: batch.accountId, chatType: envelope.chatType, chatId: envelope.chatId, senderId: envelope.senderId, messageId: envelope.messageId,
          controlEpoch: batch.controlEpoch, provider: decision.eligible ? decision.provider : failure!.provider,
          workspacePath: decision.eligible ? decision.workspacePath : failure!.workspacePath ?? '',
          ...(failure ? { failure } : {}), ...(requestedAuthorization ? { authorization: requestedAuthorization } : {}), turnId: null,
          providerPinned: (decision.eligible || 'workspaceFailure' in decision) && decision.providerPinned === true,
          buildPrompt: async () => decision.eligible ? await promptWithContactCards(client, envelope, decision.prompt, batch.envelopes.slice(0, index)) : failure!.prompt,
        });
        if (!job) continue;
        jobIds.push(job.job_id);
        jobStatuses.push({ accountId:batch.accountId,chatType:envelope.chatType,chatId:envelope.chatId,
          sourceMessageId:envelope.messageId,jobId:job.job_id,status:job.status,revision:job.revision,
          ...(job.free_mode === true ? { freeMode: true } : {}) });
        if (job.status === 'queued') jobMessageIds.push(envelope.messageId);
      }
      if (monitorReceipt) {
        for (const [index,envelope] of batch.envelopes.entries()) {
          const decision = routeDecisions[index]!;
          const failure = !decision.eligible && 'workspaceFailure' in decision ? decision.workspaceFailure : undefined;
          if (!decision.eligible && !failure && 'action' in decision && decision.action === 'unrouted') continue;
          const action = decision.eligible || failure ? 'prompt' : ('action' in decision ? decision.action : 'ignore');
          await client.query(`INSERT INTO message_routes(account_id,message_id,action,provider,creation_epoch,
            monitor_source_id,monitor_generation,monitor_observation_id,monitor_origin)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,true) ON CONFLICT(account_id,message_id) DO NOTHING`,
          [batch.accountId,envelope.messageId,action,decision.eligible ? decision.provider : failure?.provider ?? null,
            action==='ignore' ? null : batch.controlEpoch,monitorReceipt.sourceId,monitorReceipt.generation,monitorReceipt.observationId]);
        }
      }
      await client.query('COMMIT');
      return { jobIds, jobMessageIds, jobStatuses, primaryAdminActionMessageIds, routeDecisions };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  /**
   * Admits the one job of a Turn of a direct chat. Runs in the caller's transaction (the caller holds the Session lock) and uses the same
   * checks as admitLiveBatch: account authority, Primary Admin binding, friend grant, Agent session. A refusal is a result, not an error.
   * A second call for the same source message returns the job that exists.
   */
  async admitTurnJob(client: PoolClient, input: AdmitTurnJobInput): Promise<AdmitTurnJobResult> {
    const authority = await checkAdmissionAuthority(client, input.accountId, input.workerInstanceId, input.controlEpoch);
    if (!authority.current || authority.mode !== 'ACTIVE_CONTROL') return { kind: 'no_binding' };
    const decision = input.decision;
    const authorization = decision.authorization;
    const primaryAdminBound = await isPrimaryAdminStillBound(client, input.accountId, decision.primaryAdminSenderId, input.chatType, input.chatId);
    const grantAuthorized = authorization ? await lockAndCheckAgentAuthorization(client, input.accountId, input.chatType, input.chatId, input.senderId, authorization) : true;
    if (!primaryAdminBound || !grantAuthorized) return { kind: 'not_authorized' };
    const failure = !decision.eligible && 'workspaceFailure' in decision ? decision.workspaceFailure : undefined;
    const job = await findOrInsertLineJob(client, {
      accountId: input.accountId, chatType: input.chatType, chatId: input.chatId, senderId: input.senderId, messageId: input.sourceMessageId,
      controlEpoch: input.controlEpoch, provider: decision.eligible ? decision.provider : failure!.provider,
      workspacePath: decision.eligible ? decision.workspacePath : failure!.workspacePath ?? '',
      ...(failure ? { failure } : {}), ...(authorization ? { authorization } : {}), turnId: input.turnId,
      providerPinned: decision.providerPinned === true,
      buildPrompt: async () => decision.eligible ? decision.prompt : failure!.prompt,
    });
    return job ? { kind: 'job', jobId: job.job_id, status: job.status, revision: job.revision } : { kind: 'no_agent_session' };
  }

  /** Changes the prompt of a job that is still queued. Returns true when it changed a row. */
  async updateQueuedJobPrompt(client: PoolClient, jobId: string, prompt: string): Promise<boolean> {
    const result = await client.query("UPDATE agent_jobs SET prompt=$2 WHERE job_id=$1 AND status='queued'", [jobId, prompt]);
    return (result.rowCount ?? 0) > 0;
  }

  /** Changes the prompt of a job that runs now (the steer echo of a running Turn job adds messages to its Turn). Returns true when it changed a row. */
  async updateRunningJobPrompt(client: PoolClient, jobId: string, prompt: string): Promise<boolean> {
    const result = await client.query("UPDATE agent_jobs SET prompt=$2 WHERE job_id=$1 AND status='running'", [jobId, prompt]);
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * The stored content of the given messages of one account, for the prompt of a conversation Turn. The order of the result is not defined and
   * a missing message gives no row. `text` is the visible text (null for a removed message). For a contact message `text` is the contact card line
   * (the same line format as the card block of a text job). `attachmentName` is the name of the first attachment row of the message, or null.
   */
  async loadTurnMessageContents(accountId: string, messageIds: readonly string[]): Promise<TurnMessageContents[]> {
    if (messageIds.length === 0) return [];
    const result = await this.pool.query<{ message_id: string; chat_id: string; sender_id: string; kind: string; text: string | null; content: unknown; raw: unknown;
      reply_to_message_id: string | null; mention_ids: string[] | null; attachment_name: string | null }>(
      `SELECT m.message_id, m.chat_id, m.sender_id, m.kind, ${AGENT_VISIBLE_TEXT_SQL} AS text, m.content, m.raw, m.reply_to_message_id, m.mention_ids,
         (SELECT NULLIF(BTRIM(a.name), '') FROM attachments a WHERE a.account_id = m.account_id AND a.chat_type = m.chat_type AND a.chat_id = m.chat_id
            AND a.message_id = m.message_id ORDER BY a.attachment_id LIMIT 1) AS attachment_name
       FROM messages m WHERE m.account_id = $1 AND m.message_id = ANY($2::text[])`,
      [accountId, [...messageIds]]);
    return result.rows.map((row) => {
      const contact = row.kind === 'contact' ? parseStoredContact(row.content, row.raw) : null;
      return { messageId: row.message_id, chatId: row.chat_id, senderId: row.sender_id, kind: row.kind,
        text: contact ? formatContactCardBlock([contact]) : row.text, storedText: row.text,
        replyToMessageId: row.reply_to_message_id, mentionIds: row.mention_ids ?? [], attachmentName: row.attachment_name };
    });
  }

  async recordBatchRoutes(batch: AdmissionBatch, decisions: readonly RoutingDecision[], completedPrompts: ReadonlySet<string>): Promise<void> {
    if (batch.envelopes.length !== decisions.length) throw new Error('One routing decision is required per envelope');
    for (const [index, envelope] of batch.envelopes.entries()) {
      if (envelope.ingestion.source !== 'live') continue;
      const decision = decisions[index]!;
      const failure = !decision.eligible && 'workspaceFailure' in decision ? decision.workspaceFailure : undefined;
      if ((decision.eligible || failure) && !completedPrompts.has(envelope.messageId)) continue;
      // An unrouted decision records nothing: the message stays unrouted and the heal retries it.
      if (!decision.eligible && !failure && 'action' in decision && decision.action === 'unrouted') continue;
      const action = decision.eligible || failure ? 'prompt' : ('action' in decision ? decision.action : undefined) ?? 'ignore';
      await this.pool.query(`INSERT INTO message_routes(account_id,message_id,action,provider,creation_epoch)
        SELECT $1,$2,$3,$4,$5 WHERE EXISTS(SELECT 1 FROM messages WHERE account_id=$1 AND message_id=$2)
        ON CONFLICT(account_id,message_id) DO NOTHING`, [envelope.accountId,envelope.messageId,action,
          action === 'prompt' ? decision.eligible ? decision.provider : failure?.provider ?? null : null,
          action === 'ignore' ? null : batch.controlEpoch]);
    }
  }

  async existingLiveRoutes(batch: AdmissionBatch): Promise<Set<string>> {
    const messageIds = batch.envelopes.filter((envelope) => envelope.ingestion.source === 'live'
      && envelope.accountId === batch.accountId).map((envelope) => envelope.messageId);
    if (!messageIds.length) return new Set();
    const result = await this.pool.query<{ message_id: string }>(
      'SELECT message_id FROM message_routes WHERE account_id=$1 AND message_id=ANY($2::text[])',
      [batch.accountId, messageIds]);
    return new Set(result.rows.map((row) => row.message_id));
  }

  async listUnroutedLiveSourceMessages(input: { accountId: string; workerInstanceId: string; controlEpoch: number;
    afterObservationId?: string; limit?: number }): Promise<UnroutedLiveSourceMessage[]> {
    const limit = Math.max(1, Math.min(100, Math.trunc(input.limit ?? 100)));
    const result = await this.pool.query<{ observation_id: string; recovery: Record<string, unknown> | null; older_than_command: boolean }>(
      // older_than_command: an APPLIED `/stop` or `/new` (command_scopes) of the same chat arrived after this message. The order key is the
      // observation id, the durable arrival position of a live message (the same key that orders this list). Such a message must not enter the
      // Session at heal time: it gets an `ignore` route.
      `SELECT o.observation_id,o.normalized_payload->'livePayload'->'recovery' AS recovery,
         EXISTS (SELECT 1 FROM command_scopes cs
           JOIN message_source_provenance cp ON cp.account_id=cs.account_id AND cp.message_id=cs.message_id AND cp.origin='SYSTEM_LOGIN_LIVE'
           JOIN external_source_observations co ON co.source_id=cp.source_id AND co.generation=cp.generation AND co.observation_id=cp.observation_id
           WHERE cs.account_id=p.account_id AND cs.chat_id=(o.normalized_payload->'livePayload'->'recovery'->'envelope'->>'chatId')
             AND co.observation_id > o.observation_id) AS older_than_command
       FROM line_accounts a
       JOIN line_account_sources s ON s.account_id=a.account_id AND s.source_id=a.selected_source_id
         AND s.generation=a.selected_source_generation AND s.source_type='SYSTEM_LOGIN' AND s.state='ACTIVE'
       JOIN message_source_provenance p ON p.account_id=a.account_id AND p.source_id=s.source_id
         AND p.generation=s.generation AND p.origin='SYSTEM_LOGIN_LIVE'
       JOIN external_source_observations o ON o.source_id=p.source_id AND o.generation=p.generation
         AND o.observation_id=p.observation_id AND o.canonical_message_id=p.message_id
       JOIN account_control ac ON ac.singleton=true
       LEFT JOIN message_routes r ON r.account_id=p.account_id AND r.message_id=p.message_id
       WHERE a.account_id=$1 AND a.connection_mode='SYSTEM_LOGIN' AND a.mode='ACTIVE_CONTROL'
         AND a.worker_instance_id=$2 AND a.worker_binding_epoch=$3 AND ac.control_epoch=$3
         AND a.own_mid=s.verified_account_mid AND r.message_id IS NULL
         AND COALESCE(o.normalized_payload->'livePayload'->'recovery'->>'startupSuppressed','false') <> 'true'
         AND o.normalized_payload->'livePayload'->'recovery'->'envelope' IS NOT NULL
         AND o.observation_id > $4
       ORDER BY o.observation_id ASC LIMIT $5`,
      [input.accountId, input.workerInstanceId, input.controlEpoch, input.afterObservationId ?? '', limit]);
    return result.rows.map((row) => {
      const recovery = row.recovery ?? {};
      const parsed = TalkInboundEnvelopeSchema.safeParse(recovery.envelope);
      const receiptMode = recovery.receiptMode === 'ACTIVE_CONTROL' || recovery.receiptMode === 'MONITOR_ONLY' || recovery.receiptMode === 'PAUSED'
        ? recovery.receiptMode : 'PAUSED';
      const receiptControlEpoch = Number.isSafeInteger(recovery.controlEpoch) && Number(recovery.controlEpoch) >= 0
        ? Number(recovery.controlEpoch) : -1;
      return { observationId: row.observation_id, envelope: parsed.success ? parsed.data : null,
        receiptMode, receiptControlEpoch, sensitive: recovery.sensitive === true, olderThanAppliedCommand: row.older_than_command === true };
    });
  }

  /** Records an `ignore` route for a stored message (a message that arrived before an applied command of its chat): the heal never routes it again. */
  async recordIgnoreRoute(accountId: string, messageId: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO message_routes(account_id,message_id,action,provider,creation_epoch)
       SELECT $1,$2,'ignore',NULL,NULL WHERE EXISTS(SELECT 1 FROM messages WHERE account_id=$1 AND message_id=$2)
       ON CONFLICT(account_id,message_id) DO NOTHING`, [accountId, messageId]);
  }

  /**
   * The pending (not yet applied) `/stop` and `/new` commands of every account, in arrival order (route_position). The restart gate applies them
   * before any judge, RESPOND or claim runs (LineService.applyPendingCommands). A command of an older control epoch, of an account that is not in
   * ACTIVE_CONTROL, or of a monitor receipt is not listed (the same conditions as listPendingRouteActions, without the worker binding).
   */
  async listPendingCommandRoutes(): Promise<PendingCommandRoute[]> {
    const result = await this.pool.query<{ chat_type: ConversationKey['chatType']; chat_id: string; account_id: string; message_id: string; action: 'stop' | 'new' }>(
      `SELECT m.chat_type, m.chat_id, r.account_id, r.message_id, r.action FROM message_routes r
       JOIN messages m ON m.account_id = r.account_id AND m.message_id = r.message_id
       JOIN line_accounts a ON a.account_id = r.account_id
       JOIN account_control c ON c.singleton = true
       WHERE a.mode = 'ACTIVE_CONTROL' AND r.creation_epoch = c.control_epoch AND NOT r.monitor_origin
         AND r.action IN ('stop', 'new') AND r.effect_applied_at IS NULL
       ORDER BY r.route_position`);
    return result.rows.map((row) => ({ key: { accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id }, messageId: row.message_id, action: row.action }));
  }

  /** Close pending inbound effects before startup catch-up; suppression leaves effect_applied_at untouched. */
  async suppressPendingRouteActions(input: { accountId: string; workerInstanceId: string; controlEpoch: number }): Promise<void> {
    await this.pool.query(
      `UPDATE message_routes r SET action='ignore', provider=NULL
       FROM line_accounts a JOIN account_control c ON c.singleton=true
       WHERE r.account_id=$1 AND a.account_id=r.account_id AND a.worker_instance_id=$2
         AND a.worker_binding_epoch=$3 AND a.mode='ACTIVE_CONTROL' AND c.control_epoch=$3
         AND r.action IN ('stop','new','status') AND r.effect_applied_at IS NULL AND r.creation_epoch=$3 AND NOT r.monitor_origin`,
      [input.accountId, input.workerInstanceId, input.controlEpoch],
    );
  }

  /** Mark unrouted live observations suppressed so later bind recovery cannot turn them into automation. */
  async suppressUnroutedLiveSourceMessages(input: { accountId: string; workerInstanceId: string; controlEpoch: number }): Promise<void> {
    await this.pool.query(
      `UPDATE external_source_observations o
       SET normalized_payload=jsonb_set(o.normalized_payload,
         '{livePayload,recovery,startupSuppressed}','true'::jsonb,true)
       FROM message_source_provenance p
       JOIN line_account_sources s ON s.account_id=p.account_id AND s.source_id=p.source_id
         AND s.generation=p.generation AND s.source_type='SYSTEM_LOGIN' AND s.state='ACTIVE'
       JOIN line_accounts a ON a.account_id=s.account_id AND a.selected_source_id=s.source_id
         AND a.selected_source_generation=s.generation
       JOIN account_control ac ON ac.singleton=true
       LEFT JOIN message_routes r ON r.account_id=p.account_id AND r.message_id=p.message_id
       WHERE o.source_id=p.source_id AND o.generation=p.generation AND o.observation_id=p.observation_id
         AND p.account_id=$1 AND p.origin='SYSTEM_LOGIN_LIVE' AND r.message_id IS NULL
         AND a.connection_mode='SYSTEM_LOGIN' AND a.mode='ACTIVE_CONTROL' AND a.worker_instance_id=$2
         AND a.worker_binding_epoch=$3 AND ac.control_epoch=$3 AND a.own_mid=s.verified_account_mid
         AND o.normalized_payload->'livePayload'->'recovery'->'envelope' IS NOT NULL
         AND COALESCE(o.normalized_payload->'livePayload'->'recovery'->>'startupSuppressed','false') <> 'true'`,
      [input.accountId, input.workerInstanceId, input.controlEpoch],
    );
  }

  /** Forward-only read-position upsert, one statement per batch. Receipts for unknown conversations are dropped. */
  private async upsertReadPositions(client: PoolClient, accountId: string,
    receipts: readonly ReadReceiptDto[]): Promise<{ readPositionsChanged: number; readPositionChanges: ReadPositionChange[] }> {
    if (receipts.length === 0) return { readPositionsChanged: 0, readPositionChanges: [] };
    const merged = new Map<string, ReadReceiptDto>();
    for (const receipt of receipts) {
      const id = JSON.stringify([receipt.chatId, receipt.readerMid]);
      const prior = merged.get(id);
      if (!prior || BigInt(receipt.messageId) > BigInt(prior.messageId)) merged.set(id, receipt);
    }
    const rows = [...merged.values()].map((receipt) => ({ chat_id: receipt.chatId, reader_mid: receipt.readerMid,
      message_id: receipt.messageId, read_at: receipt.readAt }));
    const result = await client.query<{ chat_type: ConversationKey['chatType']; chat_id: string; last_read_message_id: string }>(
      `WITH input AS (
         SELECT r.chat_id, r.reader_mid, r.message_id, r.read_at,
           CASE left(r.chat_id, 1) WHEN 'c' THEN 'group' WHEN 'r' THEN 'room' ELSE 'direct' END AS chat_type
         FROM jsonb_to_recordset($2::jsonb) AS r(chat_id text, reader_mid text, message_id text, read_at timestamptz)
       )
       INSERT INTO message_read_positions (account_id, chat_type, chat_id, reader_mid, last_read_message_id, last_read_at)
       SELECT $1, i.chat_type, i.chat_id, i.reader_mid, i.message_id, i.read_at
       FROM input i JOIN conversations c ON c.account_id = $1 AND c.chat_type = i.chat_type AND c.chat_id = i.chat_id
       ON CONFLICT (account_id, chat_type, chat_id, reader_mid) DO UPDATE
         SET last_read_message_id = EXCLUDED.last_read_message_id, last_read_at = EXCLUDED.last_read_at
         WHERE EXCLUDED.last_read_message_id::numeric > message_read_positions.last_read_message_id::numeric
       RETURNING chat_type, chat_id, last_read_message_id`,
      [accountId, JSON.stringify(rows)]);
    const changes = new Map<string, ReadPositionChange>();
    for (const row of result.rows) {
      const id = JSON.stringify([row.chat_type, row.chat_id]);
      const prior = changes.get(id);
      if (!prior || BigInt(row.last_read_message_id) > BigInt(prior.messageId)) {
        changes.set(id, { key: { accountId, chatType: row.chat_type, chatId: row.chat_id }, messageId: row.last_read_message_id });
      }
    }
    return { readPositionsChanged: result.rowCount ?? result.rows.length, readPositionChanges: [...changes.values()] };
  }

  /** Read positions for one conversation (one row per reader), for the timeline read-count query. */
  async readPositionsForConversation(key: ConversationKey, opts: { limit?: number } = {}):
    Promise<{ readerMid: string; lastReadMessageId: string; lastReadAt: string }[]> {
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 500), 1), 500);
    const result = await this.pool.query<{ reader_mid: string; last_read_message_id: string; last_read_at: Date }>(
      `SELECT reader_mid, last_read_message_id, last_read_at FROM message_read_positions
       WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3
       ORDER BY last_read_at DESC, reader_mid LIMIT $4`,
      [key.accountId, key.chatType, key.chatId, limit]);
    return result.rows.map((row) => ({ readerMid: row.reader_mid, lastReadMessageId: row.last_read_message_id,
      lastReadAt: row.last_read_at.toISOString() }));
  }

  private async lockAndCheckAgentAuthorization(
    client: PoolClient, accountId: string, chatType: ConversationKey['chatType'], chatId: string, senderId: string,
    authorization: AgentAdmissionAuthorization,
  ): Promise<boolean> {
    return lockAndCheckAgentAuthorization(client, accountId, chatType, chatId, senderId, authorization);
  }

  async pendingRouteAction(key: ConversationKey, messageId: string): Promise<PendingRouteAction | null> {
    const result = await this.pool.query<{ action: PendingRouteAction }>(
      `SELECT r.action FROM message_routes r JOIN messages m
         ON m.account_id = r.account_id AND m.message_id = r.message_id
       JOIN line_accounts a ON a.account_id = r.account_id
       JOIN account_control c ON c.singleton = true
       WHERE r.account_id = $1 AND r.message_id = $4 AND m.chat_type = $2 AND m.chat_id = $3
         AND r.action IN ('stop', 'new', 'status') AND r.effect_applied_at IS NULL
         AND a.mode = 'ACTIVE_CONTROL' AND r.creation_epoch = c.control_epoch`,
      [key.accountId, key.chatType, key.chatId, messageId],
    );
    return result.rows[0]?.action ?? null;
  }

  async listPendingRouteActions(accountId: string, workerInstanceId: string): Promise<PendingRoute[]> {
    const result = await this.pool.query<{
      chat_type: ConversationKey['chatType']; chat_id: string; message_id: string;
    }>(
      `SELECT m.chat_type, m.chat_id, r.message_id FROM message_routes r
       JOIN messages m ON m.account_id = r.account_id AND m.message_id = r.message_id
       JOIN line_accounts a ON a.account_id = r.account_id
       JOIN account_control c ON c.singleton = true
       WHERE r.account_id = $1 AND a.worker_instance_id = $2 AND a.mode = 'ACTIVE_CONTROL'
         AND a.worker_binding_epoch = c.control_epoch AND r.creation_epoch = c.control_epoch
         AND r.action IN ('stop', 'new', 'status') AND r.effect_applied_at IS NULL
       ORDER BY r.route_position`, [accountId, workerInstanceId],
    );
    return result.rows.map((row) => ({
      key: { accountId, chatType: row.chat_type, chatId: row.chat_id }, messageId: row.message_id,
    }));
  }

  async applyPendingRouteAction(key: ConversationKey, messageId: string, workerInstanceId: string,
    apply: (action: PendingRouteAction) => Promise<void>): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (!await lockMonitorRouteReceipt(client,key.accountId,messageId)) {
        await client.query("UPDATE message_routes SET action='ignore',provider=NULL WHERE account_id=$1 AND message_id=$2 AND effect_applied_at IS NULL",
          [key.accountId,messageId]);
        await client.query('COMMIT'); return false;
      }
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 2))', [`${key.accountId}:${messageId}`]);
      const pending = await client.query<{ action: PendingRouteAction }>(
        `SELECT r.action FROM message_routes r
         JOIN messages m ON m.account_id = r.account_id AND m.message_id = r.message_id
         JOIN line_accounts a ON a.account_id = r.account_id
         JOIN account_control c ON c.singleton = true
         WHERE r.account_id = $1 AND r.message_id = $4 AND m.chat_type = $2 AND m.chat_id = $3
           AND a.worker_instance_id = $5 AND a.mode = 'ACTIVE_CONTROL'
           AND a.worker_binding_epoch = c.control_epoch AND r.creation_epoch = c.control_epoch
           AND r.action IN ('stop', 'new', 'status') AND r.effect_applied_at IS NULL`,
        [key.accountId, key.chatType, key.chatId, messageId, workerInstanceId],
      );
      const action = pending.rows[0]?.action;
      if (!action) { await client.query('COMMIT'); return false; }
      await apply(action);
      await client.query(
        `UPDATE message_routes SET effect_applied_at = now()
         WHERE account_id = $1 AND message_id = $2 AND action = $3 AND effect_applied_at IS NULL`,
        [key.accountId, messageId, action],
      );
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  async markRouteApplied(key: ConversationKey, messageId: string, action: PendingRouteAction): Promise<void> {
    await this.pool.query(
      `UPDATE message_routes r SET effect_applied_at = now()
       FROM messages m WHERE r.account_id = $1 AND r.message_id = $4 AND r.action = $5
         AND r.effect_applied_at IS NULL AND m.account_id = r.account_id AND m.message_id = r.message_id
         AND m.chat_type = $2 AND m.chat_id = $3`,
      [key.accountId, key.chatType, key.chatId, messageId, action],
    );
  }

  /** Record a confirmed LINE unsend through the selected system-login source copy and its canonical projector. */
  /**
   * `ownMid` is the Talk MID of the account (the source authority check). `ownSenderMid` is the sender MID of an own message:
   * the same Talk MID, or the own Square member MID (p...) in a community.
   */
  async recordManualUnsend(key: ConversationKey, messageId: string, ownMid: string, ownSenderMid: string = ownMid): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const authority = await client.query<{ own_mid: string | null; connection_mode: string; source_id: string | null;
        generation: string | null; source_type: string | null; source_state: string | null; verified_account_mid: string | null }>(
        `SELECT a.own_mid,a.connection_mode,a.selected_source_id AS source_id,a.selected_source_generation AS generation,
          s.source_type,s.state AS source_state,s.verified_account_mid
         FROM line_accounts a LEFT JOIN line_account_sources s ON s.account_id=a.account_id
           AND s.source_id=a.selected_source_id AND s.generation=a.selected_source_generation
         WHERE a.account_id=$1 FOR SHARE OF a`, [key.accountId]);
      const account = authority.rows[0];
      if (!account || account.connection_mode !== 'SYSTEM_LOGIN' || account.own_mid !== ownMid
        || account.verified_account_mid !== ownMid || account.source_type !== 'SYSTEM_LOGIN' || account.source_state !== 'ACTIVE'
        || !account.source_id || !account.generation) throw new Error('Logged-in source authority is stale');

      const message = await client.query<{ chat_type: string; chat_id: string; sender_id: string; content: MessageContent | null }>(
        'SELECT chat_type,chat_id,sender_id,content FROM messages WHERE account_id=$1 AND message_id=$2', [key.accountId, messageId]);
      const current = message.rows[0];
      if (!current || current.chat_type !== key.chatType || current.chat_id !== key.chatId || current.sender_id !== ownSenderMid) {
        throw new Error('Message is not an owned message in the selected conversation');
      }
      if (current.content?.type === 'unsent') { await client.query('COMMIT'); return false; }

      const outcome = await this.reconcileUnsendThroughSource(client, { accountId: key.accountId, sourceId: account.source_id,
        generation: Number(account.generation), messageId, batchId: `manual-unsend:${randomUUID()}` });
      if (outcome === 'source_unavailable') throw new Error('Message source copy is unavailable for unsend reconciliation');
      await client.query('COMMIT');
      return outcome === 'changed';
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  /**
   * Shared unsend projection: rewrite the stored source copy of one message with UNSENT metadata and stage it again,
   * so the canonical projector sets content to unsent, sets recalled_at and keeps the original in raw.recall.original.
   * The caller owns the transaction, the source authority check and the message ownership check.
   */
  private async reconcileUnsendThroughSource(client: PoolClient, input: { accountId: string; sourceId: string; generation: number;
    messageId: string; batchId: string }): Promise<'changed' | 'unchanged' | 'source_unavailable'> {
    const source = await client.query<{ normalized_payload: ExternalObservation }>(
      `SELECT normalized_payload FROM external_source_observations
       WHERE source_id=$1 AND account_id=$2 AND generation=$3 AND canonical_message_id=$4 AND status='PROJECTED'
       ORDER BY observation_id LIMIT 1`, [input.sourceId, input.accountId, input.generation, input.messageId]);
    const prior = source.rows[0]?.normalized_payload;
    if (!prior?.livePayload) return 'source_unavailable';
    const raw = prior.livePayload.raw;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'source_unavailable';
    const rawRecord = raw as Record<string, JsonValue>;
    const nativeMessage = rawRecord.message;
    if (nativeMessage === null || typeof nativeMessage !== 'object' || Array.isArray(nativeMessage)) return 'source_unavailable';
    const nativeRecord = nativeMessage as Record<string, JsonValue>;
    const metadata = nativeRecord.contentMetadata;
    const metadataRecord = metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)
      ? metadata as Record<string, JsonValue> : {};
    const observation: ExternalObservation = { ...prior, text: null, livePayload: { ...prior.livePayload,
      raw: { ...rawRecord, message: { ...nativeRecord, text: '', contentMetadata: { ...metadataRecord, UNSENT: true } } } } };
    const payloadDigest = createHash('sha256').update(JSON.stringify(observation), 'utf8').digest('hex');
    await client.query(`INSERT INTO external_source_batches(source_id,account_id,generation,batch_id,payload_digest,result)
      VALUES ($1,$2,$3,$4,$5,'{}'::jsonb)`,
    [input.sourceId, input.accountId, input.generation, input.batchId, payloadDigest]);
    const staged = await stageSystemLoginObservation(client, { accountId: input.accountId, sourceId: input.sourceId,
      generation: input.generation, batchId: input.batchId, origin: 'SYSTEM_LOGIN_LIVE', observation });
    if (staged.conflict) throw new Error('Message source copy changed while reconciling unsend');
    return staged.changed ? 'changed' : 'unchanged';
  }

  /**
   * Apply one LINE unsend seen on the login source inside the batch transaction. The message must exist for the account
   * in the named chat. Unknown messages, other chats, messages already unsent and messages without a source copy are skipped.
   */
  private async applyObservedUnsend(client: PoolClient, input: { accountId: string; sourceId: string; generation: number;
    batchId: string; unsend: UnsendDto }): Promise<'unsent' | 'skipped_unknown' | 'skipped_already_unsent' | 'skipped_no_source'> {
    const message = await client.query<{ chat_id: string; content: MessageContent | null }>(
      'SELECT chat_id,content FROM messages WHERE account_id=$1 AND message_id=$2 FOR UPDATE', [input.accountId, input.unsend.messageId]);
    const current = message.rows[0];
    if (!current || current.chat_id !== input.unsend.chatId) return 'skipped_unknown';
    if (current.content?.type === 'unsent') return 'skipped_already_unsent';
    const outcome = await this.reconcileUnsendThroughSource(client, { accountId: input.accountId, sourceId: input.sourceId,
      generation: input.generation, messageId: input.unsend.messageId, batchId: `observed-unsend:${input.batchId}:${input.unsend.messageId}` });
    if (outcome === 'source_unavailable') return 'skipped_no_source';
    return outcome === 'changed' ? 'unsent' : 'skipped_already_unsent';
  }

  async ingestAndRoute(envelope: InboundEnvelope, routingDecision: RoutingDecision): Promise<IngestResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const control = await client.query<{ control_epoch: string }>('SELECT control_epoch FROM account_control WHERE singleton = true FOR SHARE');
      await client.query('INSERT INTO line_accounts (account_id) VALUES ($1) ON CONFLICT (account_id) DO NOTHING', [envelope.accountId]);
      const source = await client.query<{ connection_mode: string; own_mid: string | null; source_id: string | null;
        generation: string | null; source_type: string | null; source_state: string | null; verified_account_mid: string | null }>(
        `SELECT a.connection_mode,a.own_mid,a.selected_source_id AS source_id,a.selected_source_generation AS generation,
          s.source_type,s.state AS source_state,s.verified_account_mid FROM line_accounts a LEFT JOIN line_account_sources s
            ON s.account_id=a.account_id AND s.source_id=a.selected_source_id AND s.generation=a.selected_source_generation
         WHERE a.account_id=$1 FOR SHARE OF a`, [envelope.accountId]);
      if (source.rows[0]?.connection_mode === 'EXTERNAL_MONITOR') throw new Error('External monitor is read-only');
      const loginSource = source.rows[0]?.connection_mode === 'SYSTEM_LOGIN' && source.rows[0]?.source_type === 'SYSTEM_LOGIN'
        && source.rows[0]?.source_state === 'ACTIVE' && source.rows[0]?.own_mid === source.rows[0]?.verified_account_mid
        ? { sourceId: source.rows[0]!.source_id!, generation: Number(source.rows[0]!.generation) } : null;
      if (envelope.ingestion.source === 'history' && source.rows[0]?.connection_mode === 'SYSTEM_LOGIN'
        && source.rows[0]?.own_mid !== null && !loginSource) throw new Error('Logged-in history source authority is stale');
      await client.query(
        'INSERT INTO conversations (account_id, chat_id, chat_type) VALUES ($1, $2, $3) ON CONFLICT (account_id, chat_type, chat_id) DO NOTHING',
        [envelope.accountId, envelope.chatId, envelope.chatType],
      );
      let inserted = true;
      let messageChanged = false;
      if (loginSource) {
        const observation = systemLoginObservation(envelope);
        const observationDigest = createHash('sha256').update(JSON.stringify(observation), 'utf8').digest('hex');
        const batchId = `history:${observationDigest}`;
        const priorBatch = await client.query<{ payload_digest: string }>(
          'SELECT payload_digest FROM external_source_batches WHERE source_id=$1 AND generation=$2 AND batch_id=$3 FOR UPDATE',
          [loginSource.sourceId, loginSource.generation, batchId]);
        if (priorBatch.rows[0] && priorBatch.rows[0].payload_digest !== observationDigest) throw new Error('Login history replay digest mismatch');
        if (!priorBatch.rows[0]) {
          await client.query(`INSERT INTO external_source_batches(source_id,account_id,generation,batch_id,payload_digest,result)
            VALUES ($1,$2,$3,$4,$5,'{}'::jsonb)`,
          [loginSource.sourceId, envelope.accountId, loginSource.generation, batchId, observationDigest]);
          const staged = await stageSystemLoginObservation(client, { accountId: envelope.accountId, sourceId: loginSource.sourceId,
            generation: loginSource.generation, batchId, origin: envelope.ingestion.source === 'live' ? 'SYSTEM_LOGIN_LIVE' : 'SYSTEM_LOGIN_HISTORY',
            observation, captureCanonicalExistence: true });
          if (staged.conflict) throw new Error('Login source observation ID was reused with changed identity');
          messageChanged = staged.changed;
          inserted = staged.canonicalExisted === false;
        } else {
          inserted = false;
        }
      } else {
        const priorMessage = await client.query('SELECT 1 FROM messages WHERE account_id=$1 AND message_id=$2 FOR UPDATE',
          [envelope.accountId, envelope.messageId]);
        inserted = !priorMessage.rowCount;
        const directInsert = await client.query(
          `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, text_content, content, content_rule_version, reply_to_message_id, mention_ids, mention_ranges, ingestion_source, occurred_at, raw)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12::jsonb, $13::jsonb, $14, $15, $16::jsonb)
           ON CONFLICT (account_id, message_id) DO NOTHING RETURNING message_id`,
          [envelope.accountId, envelope.messageId, envelope.eventId, envelope.chatId, envelope.chatType, envelope.senderId, envelope.kind, envelope.text, ...liveProjectionValues(envelope), JSON.stringify(envelope.mentionIds), JSON.stringify(envelope.mentionRanges), envelope.ingestion.source, envelope.occurredAt, JSON.stringify(envelope.raw)],
        );
        inserted = Boolean(directInsert.rowCount);
      }
      let jobId: string | undefined;
      let jobStatus: NonNullable<IngestResult['jobStatus']> | undefined;
      if (inserted) {
        if (envelope.ingestion.source === 'live' && envelope.kind !== 'event') await client.query(
          `UPDATE conversations c SET unread_count=unread_count+1, updated_at=now()
           WHERE c.account_id=$1 AND c.chat_type=$2 AND c.chat_id=$3 AND EXISTS
             (SELECT 1 FROM line_accounts la WHERE la.account_id=$1 AND la.own_mid IS DISTINCT FROM $4)`,
          [envelope.accountId, envelope.chatType, envelope.chatId, envelope.senderId]);
        if (envelope.ingestion.cursor !== null) {
          await client.query(
            `INSERT INTO sync_cursors (account_id, source, cursor) VALUES ($1, $2, $3)
             ON CONFLICT (account_id, source) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = now()`,
            [envelope.accountId, envelope.ingestion.source, envelope.ingestion.cursor],
          );
        }
        for (const attachment of envelope.attachments) {
          await client.query(
            `INSERT INTO attachments (external_attachment_id, account_id, chat_type, chat_id, message_id, kind, name, mime_type, size_bytes)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             ON CONFLICT (account_id, chat_type, chat_id, message_id, external_attachment_id) DO NOTHING`,
            [attachment.id, envelope.accountId, envelope.chatType, envelope.chatId, envelope.messageId, attachment.kind, attachment.name, attachment.mimeType, attachment.sizeBytes],
          );
        }
        if (envelope.ingestion.source === 'live' && routingDecision.eligible) {
          const authority = await client.query(
            `SELECT account_id FROM line_accounts WHERE account_id = $1 AND mode = 'ACTIVE_CONTROL' FOR SHARE`,
            [envelope.accountId],
          );
          // The session belongs to the Agent role: an account that does not hold the AGENT role now has none and gets no Agent job.
          const sessionGeneration = authority.rows[0]
            ? await lockAgentSession(client, { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId, provider: routingDecision.provider })
            : null;
          if (sessionGeneration !== null) {
            jobId = randomUUID();
            const insertedJob = await client.query<{ status: 'queued'; revision: string; free_mode: boolean }>(
            `INSERT INTO agent_jobs (job_id, account_id, chat_type, chat_id, provider, source_type, source_message_id, prompt, workspace_path, generation, creation_epoch, provider_pinned)
             VALUES ($1, $2, $3, $4, $5, 'line', $6, $7, $8, $9, $10, $11)
             RETURNING status,free_mode,((extract(epoch FROM updated_at) * 1000000)::numeric(20,0))::text AS revision`,
            [jobId, envelope.accountId, envelope.chatType, envelope.chatId, routingDecision.provider, envelope.messageId, await promptWithContactCards(client, envelope, routingDecision.prompt), routingDecision.workspacePath, sessionGeneration, control.rows[0]!.control_epoch, routingDecision.providerPinned === true],
            );
            const committedJob = insertedJob.rows[0];
            if (committedJob) jobStatus = { accountId: envelope.accountId, chatType: envelope.chatType, chatId: envelope.chatId,
              sourceMessageId: envelope.messageId, jobId, status: committedJob.status, revision: committedJob.revision,
              ...(committedJob.free_mode === true ? { freeMode: true } : {}) };
          }
        }
      } else {
        const existing = await client.query<{ job_id: string }>(
          `SELECT job_id FROM agent_jobs WHERE account_id = $1 AND source_type = 'line' AND source_message_id = $2 AND retry_of_job_id IS NULL`,
          [envelope.accountId, envelope.messageId],
        );
        jobId = existing.rows[0]?.job_id;
      }
      const cursor = await client.query<{ cursor: string }>(
        'SELECT cursor FROM sync_cursors WHERE account_id = $1 AND source = $2 FOR SHARE',
        [envelope.accountId, envelope.ingestion.source],
      );
      await client.query('COMMIT');
      const result: IngestResult = { disposition: inserted ? 'inserted' : 'duplicate', durableCursor: cursor.rows[0]?.cursor ?? null };
      if (jobId) result.jobId = jobId;
      if (jobStatus) result.jobStatus = jobStatus;
      if (messageChanged) result.messageChanged = true;
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async searchMessages(query: MessageSearchQuery): Promise<MessageSearchResult[]> {
    const lineage = await resolveAgentLineage(this.pool);
    const lineageIds = new Set(lineage.accountIds);
    let accountIds: string[] | null = null;
    if (query.scope?.kind === 'agent') accountIds = lineage.accountIds;
    else if (query.scope?.kind === 'account') accountIds = [query.scope.accountId];
    else if (!query.scope && (query.key?.accountId ?? query.accountId)) accountIds = [(query.key?.accountId ?? query.accountId)!];
    if (accountIds && accountIds.length === 0) return [];
    const result = await this.pool.query<{
      account_id: string; chat_type: ConversationKey['chatType']; chat_id: string; message_id: string; sender_id: string;
      sender_name: string | null; is_own: boolean; conversation_title: string | null; text_content: string | null; occurred_at: Date;
    }>(
      `SELECT m.account_id, m.chat_type, m.chat_id, m.message_id, m.sender_id,
         ${SENDER_NAME_SQL} AS sender_name,
         ${ownMessageSql('m', 'la')} AS is_own,
         ${CONVERSATION_TITLE_SQL} AS conversation_title, ${AGENT_TEXT_SQL} AS text_content, m.occurred_at
       FROM messages m
       JOIN line_accounts la ON la.account_id = m.account_id
       LEFT JOIN conversations c ON c.account_id = m.account_id AND c.chat_type = m.chat_type AND c.chat_id = m.chat_id
       LEFT JOIN conversation_members cm ON cm.account_id = m.account_id AND cm.chat_type = m.chat_type
         AND cm.chat_id = m.chat_id AND cm.member_id = m.sender_id
       ${SENDER_CONTACT_JOIN}
       ${PEER_CONTACT_JOIN}
       WHERE (m.kind <> 'event' OR m.content IS NOT NULL)
         AND ($1::text[] IS NULL OR m.account_id = ANY($1::text[]))
         AND ($2::text IS NULL OR m.chat_type = $2)
         AND ($3::text IS NULL OR m.chat_id = $3)
         AND ($4::text IS NULL OR m.sender_id = $4)
         AND ($5::text IS NULL OR position(lower($5) in lower(coalesce(${AGENT_TEXT_SQL}, ''))) > 0
           OR position(lower($5) in lower(coalesce(${SENDER_NAME_SQL}, ''))) > 0
           OR position(lower($5) in lower(coalesce(${CONVERSATION_TITLE_SQL}, ''))) > 0
           OR (m.chat_type NOT IN ('community', 'thread')
             AND (position(lower($5) in lower(coalesce(sender_contact.nickname, ''))) > 0
               OR position(lower($5) in lower(coalesce(sender_contact.display_name, ''))) > 0))
           OR position(lower($5) in lower(coalesce(peer_contact.nickname, ''))) > 0
           OR position(lower($5) in lower(coalesce(peer_contact.display_name, ''))) > 0)
         AND ($6::timestamptz IS NULL OR m.occurred_at >= $6)
         AND ($7::timestamptz IS NULL OR m.occurred_at <= $7)
         AND ($8::boolean IS NULL OR $8 = EXISTS (
           SELECT 1 FROM attachments a WHERE a.account_id = m.account_id AND a.chat_type = m.chat_type
             AND a.chat_id = m.chat_id AND a.message_id = m.message_id))
         AND ($9::text IS NULL OR EXISTS (
           SELECT 1 FROM attachments a WHERE a.account_id = m.account_id AND a.chat_type = m.chat_type
             AND a.chat_id = m.chat_id AND a.message_id = m.message_id AND a.kind = $9))
       ORDER BY m.occurred_at DESC, m.message_id DESC LIMIT $10`,
      [accountIds, query.key?.chatType ?? null, query.key?.chatId ?? null,
        query.senderId ?? null, query.text ?? null, query.from ?? null, query.to ?? null,
        query.hasAttachment ?? null, query.attachmentKind ?? null, query.limit],
    );
    return result.rows.map((row) => ({ accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id,
      messageId: row.message_id, senderId: row.sender_id, senderName: row.sender_name, isOwn: row.is_own,
      conversationTitle: row.conversation_title, text: row.text_content, occurredAt: row.occurred_at.toISOString(),
      lineage: lineageIds.has(row.account_id) ? 'agent' as const : null }));
  }

  async listMessages(key: ConversationKey, before: string | null, limit: number, exactMessageId?: string): Promise<{ messages: TimelineMessageRecord[]; nextCursor: string | null }> {
    const result = await this.pool.query<{
      account_id: string; chat_type: ConversationKey['chatType']; chat_id: string; message_id: string;
      sender_id: string; text_content: string | null; content: MessageContent | null; occurred_at: Date; kind: InboundEnvelope['kind']; raw: unknown; mention_ranges?: unknown;
      source_deleted: boolean; recall_original: unknown; read_count: string | number | null;
    }>(
      `SELECT m.account_id, m.chat_type, m.chat_id, m.message_id, m.sender_id, m.text_content, m.content, m.occurred_at, m.kind, m.raw, m.mention_ranges,
         (m.raw ? 'sourceDeleted') AS source_deleted,
         CASE WHEN m.chat_type IN ('direct', 'group', 'room') AND ${ownMessageSql('m', 'la')} AND ${NUMERIC_ID_SQL('m.message_id')} IS NOT NULL THEN (
           SELECT count(*) FROM message_read_positions p
           WHERE p.account_id = m.account_id AND p.chat_type = m.chat_type AND p.chat_id = m.chat_id
             AND ${NUMERIC_ID_SQL('p.last_read_message_id')} >= ${NUMERIC_ID_SQL('m.message_id')}) END AS read_count,
         CASE WHEN octet_length((m.raw->'recall'->'original')::text) <= ${RECALL_ORIGINAL_MAX_BYTES} THEN m.raw->'recall'->'original' END AS recall_original
       FROM messages m LEFT JOIN line_accounts la ON la.account_id = m.account_id
       WHERE m.account_id = $1 AND m.chat_type = $2 AND m.chat_id = $3 AND (m.kind <> 'event' OR m.content IS NOT NULL)
         AND ($6::text IS NULL OR m.message_id=$6)
         AND ($4::text IS NULL OR (m.occurred_at, m.message_id) < (
           SELECT occurred_at, message_id FROM messages
           WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3 AND message_id = $4))
       ORDER BY m.occurred_at DESC, m.message_id DESC LIMIT $5`,
      [key.accountId, key.chatType, key.chatId, before, limit + 1, exactMessageId ?? null],
    );
    const page = result.rows.slice(0, limit);
    const nextCursor = result.rows.length > limit ? page.at(-1)!.message_id : null;
    const eventMids = [...new Set(page.flatMap((row) => liveChatEventMids(row.raw)).slice(0, 10_500))];
    const chatEventNames = eventMids.length > 0
      ? await loadChatEventNames(this.pool, key.accountId, key.chatType, key.chatId, eventMids) : undefined;
    const reactionsByMessage = new Map(page.map((row) => [row.message_id, nativeReactions(row.raw)] as const).filter(([, list]) => list.length > 0));
    const reactorIds = [...new Set([...reactionsByMessage.values()].flatMap((list) => list.flatMap((group) => group.reactorIds)))];
    const reactorNames = new Map<string, string>();
    let reactionOwnMid: string | null = null;
    if (reactorIds.length > 0) { // One batched lookup per page.
      reactionOwnMid = (await this.pool.query<{ own_mid: string | null }>('SELECT own_mid FROM line_accounts WHERE account_id = $1', [key.accountId])).rows[0]?.own_mid ?? null;
      const names = await this.pool.query<{ mid: string; name: string | null }>(
        `SELECT r.mid, CASE WHEN la.own_mid = r.mid THEN NULLIF(la.display_name, '') ELSE ${MEMBER_NAME_SQL} END AS name
         FROM unnest($4::text[]) AS r(mid)
         LEFT JOIN line_accounts la ON la.account_id = $1
         LEFT JOIN conversation_members cm ON cm.account_id = $1 AND cm.chat_type = $2 AND cm.chat_id = $3 AND cm.member_id = r.mid
         LEFT JOIN line_contacts member_contact ON member_contact.account_id = $1 AND member_contact.mid = r.mid`,
        [key.accountId, key.chatType, key.chatId, reactorIds]);
      for (const row of names.rows) if (row.name) reactorNames.set(row.mid, row.name);
    }
    const nameOf = (mid: string): string => reactorNames.get(mid) ?? `…${mid.slice(-4)}`;
    const revisionsByMessage = new Map<string, Array<{ text: string; until: Date }>>();
    if (page.length > 0) { // One batched lookup per page: newest EDIT_VERSIONS_MAX earlier versions of each message.
      const revisions = await this.pool.query<{ message_id: string; text: string; revised_at: Date }>(
        `SELECT message_id, text, revised_at FROM (
           SELECT r.message_id, left(r.text_content, ${EDIT_VERSION_TEXT_MAX}) AS text, r.revised_at, r.revision_id,
             row_number() OVER (PARTITION BY r.message_id ORDER BY r.revised_at DESC, r.revision_id DESC) AS rank_no
           FROM message_revisions r
           WHERE r.account_id = $1 AND r.message_id = ANY($2::text[]) AND r.text_content IS NOT NULL) ranked
         WHERE rank_no <= ${EDIT_VERSIONS_MAX}
         ORDER BY revised_at ASC, revision_id ASC`,
        [key.accountId, page.map((row) => row.message_id)]);
      for (const row of revisions.rows) {
        const list = revisionsByMessage.get(row.message_id) ?? [];
        list.push({ text: row.text, until: row.revised_at });
        revisionsByMessage.set(row.message_id, list);
      }
    }
    const editedOf = (row: { message_id: string; raw: unknown }): MessageEditedInfo | null => {
      const versions = revisionsByMessage.get(row.message_id) ?? [];
      const marker = messageEditMarkerFromRaw(row.raw);
      if (versions.length === 0 && !marker.edited) return null;
      const storedAt = marker.updatedTime !== null ? new Date(marker.updatedTime) : null;
      const editedAt = storedAt !== null && Number.isFinite(storedAt.getTime()) ? storedAt : versions.at(-1)?.until ?? null;
      return { editedAt: editedAt === null ? null : editedAt.toISOString(),
        versions: versions.map((version) => ({ text: version.text, until: version.until.toISOString() })) };
    };
    return { messages: [...page].reverse().map((row) => ({ accountId: row.account_id, chatType: row.chat_type,
      chatId: row.chat_id, messageId: row.message_id, senderId: row.sender_id, text: row.text_content,
      occurredAt: row.occurred_at.toISOString(), kind: row.kind,
      content: (() => {
        if (!chatEventNames || liveChatEventMids(row.raw).length === 0) return row.content;
        const projected = bridgeLiveMessage({ raw: row.raw, names: chatEventNames });
        return projected?.content ?? row.content;
      })(),
      postNotificationType: postNotificationSubtypeFromRaw(row.raw),
      sticker: row.kind === 'sticker' ? parseLineStickerDescriptor(row.raw) : null,
      mentionRanges: normalizeMentionRanges(row.text_content, row.mention_ranges),
      sourceDeleted: row.source_deleted === true,
      ...(Number(row.read_count) > 0 ? { readCount: Number(row.read_count) } : {}),
      ...(reactionsByMessage.has(row.message_id)
        ? { reactions: reactionsByMessage.get(row.message_id)!.map((group) => ({ ...group, reactorNames: group.reactorIds.map(nameOf),
          ...(reactionOwnMid !== null && group.reactorIds.includes(reactionOwnMid) ? { own: true } : {}) })) } : {}),
      recallOriginal: parseRecallOriginal(row.recall_original), edited: editedOf(row) })), nextCursor };
  }

  async getMessage(key: ConversationKey, messageId: string): Promise<TimelineMessageRecord | null> {
    const page = await this.listMessages(key, null, 1, messageId);
    return page.messages[0] ?? null;
  }

  /** Readers of one own message (position >= messageId), newest read first. Empty for non-own or unsupported chats. */
  async listMessageReaders(key: ConversationKey, messageId: string, opts: { limit?: number } = {}): Promise<MessageReaderRecord[]> {
    if (!['direct', 'group', 'room'].includes(key.chatType)) return [];
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 500), 1), 500);
    const result = await this.pool.query<{ reader_mid: string; name: string | null; last_read_at: Date }>(
      `SELECT p.reader_mid, ${MEMBER_NAME_SQL} AS name, p.last_read_at
       FROM messages m
       JOIN line_accounts la ON la.account_id = m.account_id
       JOIN message_read_positions p ON p.account_id = m.account_id AND p.chat_type = m.chat_type AND p.chat_id = m.chat_id
       LEFT JOIN conversation_members cm ON cm.account_id = p.account_id AND cm.chat_type = p.chat_type
         AND cm.chat_id = p.chat_id AND cm.member_id = p.reader_mid
       LEFT JOIN line_contacts member_contact ON member_contact.account_id = p.account_id AND member_contact.mid = p.reader_mid
       WHERE m.account_id = $1 AND m.chat_type = $2 AND m.chat_id = $3 AND m.message_id = $4
         AND ${ownMessageSql('m', 'la')} AND ${NUMERIC_ID_SQL('m.message_id')} IS NOT NULL
         AND ${NUMERIC_ID_SQL('p.last_read_message_id')} >= ${NUMERIC_ID_SQL('m.message_id')}
       ORDER BY p.last_read_at DESC, p.reader_mid LIMIT $5`,
      [key.accountId, key.chatType, key.chatId, messageId, limit]);
    return result.rows.map((row) => ({ mid: row.reader_mid, name: row.name ?? '', readAt: row.last_read_at.toISOString() }));
  }

  /**
   * The members of one group, room or community with their resolved names, for the @ mention list. The account's own member is left out
   * (the own MID for a Talk chat, the own member MID of the community for a community). Read only.
   */
  async listConversationMembers(key: ConversationKey, opts: { limit?: number } = {}): Promise<Array<{ mid: string; name: string }>> {
    if (key.chatType !== 'group' && key.chatType !== 'room' && key.chatType !== 'community') return [];
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 500), 1), 1000);
    if (key.chatType === 'community') {
      // A community member is a Square member (p + 32 hex), named by its display name in conversation_members.
      const community = await this.pool.query<{ member_id: string; name: string | null }>(
        `SELECT cm.member_id, NULLIF(cm.display_name, '') AS name
           FROM conversation_members cm
           JOIN conversations c ON c.account_id = cm.account_id AND c.chat_type = cm.chat_type AND c.chat_id = cm.chat_id
           LEFT JOIN community_own_members own ON own.account_id = cm.account_id AND own.square_mid = c.native_metadata->>'communityId'
          WHERE cm.account_id = $1 AND cm.chat_type = 'community' AND cm.chat_id = $2
            AND cm.member_id ~ '^p[0-9a-f]{32}$' AND cm.member_id IS DISTINCT FROM own.own_member_mid
          ORDER BY lower(COALESCE(NULLIF(cm.display_name, ''), cm.member_id)), cm.member_id LIMIT $3`,
        [key.accountId, key.chatId, limit]);
      return community.rows.map((row) => ({ mid: row.member_id, name: row.name ?? '' }));
    }
    const result = await this.pool.query<{ member_id: string; name: string | null }>(
      `SELECT cm.member_id, ${MEMBER_NAME_SQL} AS name
         FROM conversation_members cm
         JOIN line_accounts la ON la.account_id = cm.account_id
         LEFT JOIN line_contacts member_contact ON member_contact.account_id = cm.account_id AND member_contact.mid = cm.member_id
        WHERE cm.account_id = $1 AND cm.chat_type = $2 AND cm.chat_id = $3
          AND cm.member_id ~ '^u[0-9a-f]{32}$' AND cm.member_id IS DISTINCT FROM la.own_mid
        ORDER BY lower(COALESCE(${MEMBER_NAME_SQL}, cm.member_id)), cm.member_id LIMIT $4`,
      [key.accountId, key.chatType, key.chatId, limit]);
    return result.rows.map((row) => ({ mid: row.member_id, name: row.name ?? '' }));
  }

  async listAttachmentStates(key: ConversationKey, attachmentIds: readonly string[], automaticAttemptLimit = 3): Promise<AttachmentStateRecord[]> {
    if (attachmentIds.length > 225) throw new Error('Attachment state lookup exceeds 225 IDs');
    if (attachmentIds.length === 0) return [];
    const result = await this.boundedRead<{
      attachment_id: string; message_id: string; kind: Attachment['kind']; name: string; mime_type: string;
      size_bytes: string | number; status: Attachment['status']; can_retry_manually: boolean; block_reason: string | null; preview_kind: string | null;
    }>(
      `SELECT a.attachment_id, a.message_id, a.kind, COALESCE(NULLIF(BTRIM(a.name), ''), '') AS name,
         COALESCE(a.mime_type,'application/octet-stream') AS mime_type, COALESCE(a.size_bytes,0) AS size_bytes,
         CASE WHEN a.status <> 'ready' AND m.occurred_at < now() - interval '7 days'
             AND EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id
               AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR') THEN 'expired'
           WHEN a.status='failed' AND a.retry_count < $5 AND a.retry_after IS DISTINCT FROM 'infinity'::timestamptz
             AND NOT EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id
               AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR')
           THEN 'queued' ELSE a.status END AS status,
         COALESCE((la.status='connected' AND (m.occurred_at >= now() - interval '7 days' OR NOT EXISTS (SELECT 1 FROM message_source_provenance p
             WHERE p.account_id=a.account_id AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR'))
           AND (a.status='expired' OR (a.status='failed' AND (a.retry_count >= $5 OR a.retry_after='infinity'::timestamptz
             OR EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id
               AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR')))
           OR (a.status='queued' AND EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id
             AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR'))))
           -- An External Monitor row that the bridge can download does not need a connected account. The bridge login is the gate.
           OR (a.status IN ('queued','failed') AND a.kind IN ('image','video','file') AND a.chat_type IN ('direct','group','room')
             AND m.occurred_at >= now() - interval '7 days' AND EXISTS (SELECT 1 FROM message_source_provenance p
               WHERE p.account_id=a.account_id AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR')), FALSE) AS can_retry_manually,
         CASE WHEN a.status='queued' AND a.error = ANY($6::text[]) THEN a.error END AS block_reason,
         CASE WHEN a.status <> 'ready' AND a.kind IN ('image','video') THEN (SELECT s.source_kind FROM external_attachment_sources s
             WHERE s.attachment_id = a.attachment_id AND s.source_status = 'thumb_ready' AND s.thumbnail_relative_path IS NOT NULL
               AND s.source_kind IN ('original_preview','thumbnail')) END AS preview_kind
       FROM attachments a JOIN messages m ON m.account_id=a.account_id AND m.chat_type=a.chat_type
         AND m.chat_id=a.chat_id AND m.message_id=a.message_id
       JOIN line_accounts la ON la.account_id=a.account_id
       WHERE a.account_id=$1 AND a.chat_type=$2 AND a.chat_id=$3 AND a.attachment_id=ANY($4::uuid[])
       LIMIT 225`,
      [key.accountId, key.chatType, key.chatId, [...new Set(attachmentIds)], automaticAttemptLimit, [...ATTACHMENT_BLOCK_REASONS]],
    );
    return result.rows.map((row) => ({ attachmentId: row.attachment_id, messageId: row.message_id, kind: row.kind,
      name: row.name, mimeType: row.mime_type, sizeBytes: Number(row.size_bytes), status: row.status,
      canRetryManually: row.can_retry_manually,
      ...(row.preview_kind === 'original_preview' || row.preview_kind === 'thumbnail' ? { previewKind: row.preview_kind } : {}),
      ...(row.status === 'queued' && isAttachmentBlockReason(row.block_reason) ? { blockReason: row.block_reason } : {}) }));
  }

  /** Newest rows first. With `since` (ISO time) every row updated at or after it, with no row limit; without it at most `limit` (at most 100). */
  async listAttachmentActivity(limit = 100, since?: string): Promise<AttachmentActivityRecord[]> {
    const result = await this.boundedRead<{
      account_id: string; chat_type: ConversationKey['chatType']; chat_id: string;
      kind: Attachment['kind']; status: Attachment['status']; retry_count: number; updated_at: Date;
    }>(
      `SELECT a.account_id, c.chat_type, a.chat_id, a.kind, a.status, a.retry_count, a.updated_at
       FROM attachments a JOIN conversations c ON c.account_id = a.account_id AND c.chat_type = a.chat_type AND c.chat_id = a.chat_id
       JOIN line_accounts la ON la.account_id = a.account_id AND la.connection_mode <> 'EXTERNAL_MONITOR'
       ${since === undefined ? '' : 'WHERE a.updated_at >= $1::timestamptz'}
       ORDER BY a.updated_at DESC, a.attachment_id DESC${since === undefined ? ` LIMIT ${Math.max(1, Math.min(100, Math.trunc(limit)))}` : ''}`,
      since === undefined ? [] : [since], since === undefined ? 2000 : 60_000,
    );
    return result.rows.map((row) => ({ accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id,
      kind: row.kind, status: row.status, retryCount: row.retry_count, updatedAt: row.updated_at.toISOString() }));
  }

  /**
   * Every `attachments` row updated at or after `since` (ISO time), oldest first, with no row limit (the `/log` export).
   * It selects no account id, chat id, message id, file name or file path.
   */
  async listAttachmentsForLog(since: string): Promise<LogAttachmentRow[]> {
    const result = await this.boundedRead<{
      attachment_id: string; kind: Attachment['kind']; status: Attachment['status']; retry_count: number;
      error: string | null; retry_after: string | null; created_at: Date; updated_at: Date;
    }>(
      // retry_after is read as text: the value can be `infinity`, which a Date cannot hold.
      `SELECT attachment_id, kind, status, retry_count, error, retry_after::text AS retry_after, created_at, updated_at
       FROM attachments WHERE updated_at >= $1::timestamptz ORDER BY updated_at, attachment_id`,
      [since], 60_000,
    );
    return result.rows.map((row) => ({ attachmentId: row.attachment_id, kind: row.kind, status: row.status, retryCount: row.retry_count,
      error: row.error, retryAfter: row.retry_after, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString() }));
  }

  /** Newest rows first. With `since` (ISO time) every row updated at or after it, with no row limit; without it at most `limit` (at most 100). */
  async listTerminalAttachmentErrors(limit = 100, automaticAttemptLimit = 3, since?: string): Promise<TerminalAttachmentErrorRecord[]> {
    const result = await this.boundedRead<{
      account_id: string; chat_type: ConversationKey['chatType']; chat_id: string;
      kind: Attachment['kind']; status: 'failed' | 'expired'; retry_count: number; updated_at: Date;
    }>(
      `SELECT a.account_id, c.chat_type, a.chat_id, a.kind, a.status, a.retry_count, a.updated_at
       FROM attachments a JOIN conversations c ON c.account_id = a.account_id AND c.chat_type = a.chat_type AND c.chat_id = a.chat_id
       JOIN line_accounts la ON la.account_id = a.account_id AND la.connection_mode <> 'EXTERNAL_MONITOR'
       WHERE (a.status = 'expired' OR (a.status = 'failed' AND (a.retry_count >= $1 OR a.retry_after = 'infinity'::timestamptz)))
         ${since === undefined ? '' : 'AND a.updated_at >= $2::timestamptz'}
       ORDER BY a.updated_at DESC, a.attachment_id DESC${since === undefined ? ` LIMIT ${Math.max(1, Math.min(100, Math.trunc(limit)))}` : ''}`,
      since === undefined ? [automaticAttemptLimit] : [automaticAttemptLimit, since], since === undefined ? 2000 : 60_000,
    );
    return result.rows.map((row) => ({ accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id,
      kind: row.kind, status: row.status, retryCount: row.retry_count, updatedAt: row.updated_at.toISOString() }));
  }

  async markConversationRead(key: ConversationKey): Promise<void> {
    await this.pool.query('UPDATE conversations SET unread_count=0, updated_at=now() WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3',
      [key.accountId, key.chatType, key.chatId]);
  }

  async listAttachments(key: ConversationKey, before: string | null, limit: number): Promise<{
    attachments: Array<Pick<Attachment, 'attachmentId' | 'accountId' | 'chatType' | 'chatId' | 'messageId' | 'kind' | 'name' | 'mimeType' | 'status' | 'sizeBytes'>>;
    nextCursor: string | null;
  }> {
    const result = await this.pool.query<{
      attachment_id: string; account_id: string; chat_type: Attachment['chatType']; chat_id: string; message_id: string;
      kind: Attachment['kind']; name: string; mime_type: string | null; status: Attachment['status']; size_bytes: string | null;
    }>(
      `SELECT a.attachment_id, a.account_id, a.chat_type, a.chat_id, a.message_id, a.kind, ${ATTACHMENT_DISPLAY_NAME_SQL} AS name,
         a.mime_type, a.status, a.size_bytes FROM attachments a
       WHERE a.account_id = $1 AND a.chat_type = $2 AND a.chat_id = $3
         AND ($4::uuid IS NULL OR (a.created_at, a.attachment_id) < (
           SELECT created_at, attachment_id FROM attachments WHERE attachment_id = $4))
       ORDER BY a.created_at DESC, a.attachment_id DESC LIMIT $5`,
      [key.accountId, key.chatType, key.chatId, before, limit + 1],
    );
    const page = result.rows.slice(0, limit);
    return { attachments: page.map((row) => ({ attachmentId: row.attachment_id, accountId: row.account_id,
      chatType: row.chat_type, chatId: row.chat_id, messageId: row.message_id, kind: row.kind, name: row.name,
      mimeType: row.mime_type, status: row.status, sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes) })),
      nextCursor: result.rows.length > limit ? page.at(-1)!.attachment_id : null };
  }

  async wasDeliveredByAgent(key: ConversationKey, lineMessageId: string): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM agent_deliveries WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3
       AND status = 'sent' AND line_message_id = $4 LIMIT 1`,
      [key.accountId, key.chatType, key.chatId, lineMessageId],
    );
    return result.rowCount === 1;
  }

  async getAttachment(attachmentId: string): Promise<Attachment | null> {
    const result = await this.pool.query<{
      attachment_id: string; external_attachment_id: string; account_id: string; chat_type: Attachment['chatType']; chat_id: string; message_id: string; sender_id: string; sender_display_name: string | null; kind: Attachment['kind']; name: string | null; mime_type: string | null; status: Attachment['status']; relative_path: string | null; sha256: string | null; size_bytes: string | null; error: string | null; occurred_at: Date; retry_count: number; retry_after: string | null; created_at: Date; expires_at: string | null; updated_at: Date; raw: JsonValue; external_source: boolean;
    }>(`SELECT a.attachment_id, a.external_attachment_id, a.account_id, a.chat_type, a.chat_id, a.message_id,
        m.sender_id, COALESCE(NULLIF(sender_contact.nickname, ''), NULLIF(sender_contact.display_name, '')) AS sender_display_name,
        a.kind, a.name, a.mime_type,
        CASE WHEN a.status <> 'ready' AND m.occurred_at < now() - interval '7 days'
          AND EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id
            AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR') THEN 'expired' ELSE a.status END AS status,
        a.relative_path, a.sha256, a.size_bytes, a.error,
        m.occurred_at, a.retry_count, a.retry_after::text AS retry_after, a.created_at, a.expires_at::text AS expires_at, a.updated_at, m.raw,
        EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id AND p.message_id=a.message_id
          AND p.origin='EXTERNAL_MONITOR') AS external_source FROM attachments a JOIN messages m
        ON m.account_id = a.account_id AND m.chat_type = a.chat_type AND m.chat_id = a.chat_id AND m.message_id = a.message_id
        LEFT JOIN line_contacts sender_contact ON sender_contact.account_id = m.account_id AND sender_contact.mid = m.sender_id
        WHERE a.attachment_id = $1`, [attachmentId]);
    const row = result.rows[0];
    if (!row) return null;
    const raw = row.raw && typeof row.raw === 'object' && !Array.isArray(row.raw)
      ? row.raw as Record<string, JsonValue> : {};
    return { attachmentId: row.attachment_id, externalAttachmentId: row.external_attachment_id, accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id, messageId: row.message_id, senderId: row.sender_id, senderDisplayName: row.sender_display_name, kind: row.kind, name: row.name, mimeType: row.mime_type, status: row.status, relativePath: row.relative_path, sha256: row.sha256, sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes), error: row.error, occurredAt: row.occurred_at.toISOString(), retryCount: row.retry_count, retryAfter: row.retry_after, createdAt: row.created_at.toISOString(), expiresAt: row.expires_at, updatedAt: row.updated_at.toISOString(), ...attachmentRawFields(raw),
      externalSource: row.external_source };
  }

  async claimAttachmentDownload(mutation: AttachmentMutation & { ownerId: string }, options: { manual?: boolean; expected?: AttachmentPriorState; automaticAttemptLimit?: number } = {}): Promise<string | null> {
    const attemptToken = randomUUID();
    return this.withAttachmentTransaction(async (client) => {
      await client.query('INSERT INTO attachment_execution_owners(owner_id) VALUES ($1) ON CONFLICT (owner_id) DO NOTHING', [mutation.ownerId]);
      const owner = await client.query<{ revoked_at: Date | null }>(
        'SELECT revoked_at FROM attachment_execution_owners WHERE owner_id = $1 FOR SHARE', [mutation.ownerId]);
      if (!owner.rows[0] || owner.rows[0].revoked_at) return null;
      const account = await client.query<{ worker_instance_id: string | null; worker_binding_epoch: string | null }>(
        'SELECT worker_instance_id, worker_binding_epoch FROM line_accounts WHERE account_id = $1 FOR SHARE', [mutation.accountId]);
      const binding = account.rows[0];
      if (binding?.worker_instance_id !== mutation.workerInstanceId || Number(binding?.worker_binding_epoch) !== mutation.controlEpoch) return null;
      const result = await client.query<{ attachment_id: string }>(
      `UPDATE attachments SET status = 'downloading', download_worker_instance_id = $5, download_worker_binding_epoch = $6,
         download_lease_expires_at = now() + interval '3 minutes', download_attempt_token = $7, download_owner_id = $8,
         retry_count = CASE WHEN $9::boolean THEN retry_count + 1 ELSE retry_count + 1 END,
         retry_after = CASE WHEN $9::boolean THEN 'infinity'::timestamptz ELSE NULL END,
         expires_at = COALESCE(expires_at, CASE WHEN EXISTS (SELECT 1 FROM message_source_provenance p
           WHERE p.account_id=attachments.account_id AND p.message_id=attachments.message_id AND p.origin='EXTERNAL_MONITOR')
           THEN NULL ELSE created_at + interval '7 days' END),
         error = NULL, updated_at = now()
       WHERE attachment_id = $1 AND account_id = $2 AND chat_type = $3 AND chat_id = $4
         AND (NOT EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=attachments.account_id
           AND p.message_id=attachments.message_id AND p.origin='EXTERNAL_MONITOR') OR EXISTS (
           SELECT 1 FROM messages m WHERE m.account_id=attachments.account_id AND m.chat_type=attachments.chat_type
             AND m.chat_id=attachments.chat_id AND m.message_id=attachments.message_id
             AND m.occurred_at >= now() - interval '7 days'))
         AND ((NOT $9::boolean AND status IN ('queued', 'failed') AND NOT EXISTS (SELECT 1 FROM message_source_provenance p
               WHERE p.account_id=attachments.account_id AND p.message_id=attachments.message_id AND p.origin='EXTERNAL_MONITOR')
               AND retry_count < $14::integer
               AND retry_after IS DISTINCT FROM 'infinity'::timestamptz AND (retry_after <= now() OR (status = 'queued' AND retry_after IS NULL) OR (retry_after IS NULL AND updated_at + LEAST(interval '300 seconds', interval '10 seconds' * power(2, GREATEST(retry_count - 1, 0))) <= now())) AND COALESCE(expires_at, created_at + interval '7 days') > now())
         OR ($9::boolean AND ((status IN ('failed', 'expired') AND (status = 'expired' OR retry_count >= $14::integer OR retry_after = 'infinity'::timestamptz
             OR EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=attachments.account_id
               AND p.message_id=attachments.message_id AND p.origin='EXTERNAL_MONITOR')))
             OR (status='queued' AND EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=attachments.account_id
               AND p.message_id=attachments.message_id AND p.origin='EXTERNAL_MONITOR')))))
         AND ($10::text IS NULL OR status = $10)
         AND ($11::integer IS NULL OR retry_count = $11)
         AND (NOT $13::boolean OR retry_after IS NOT DISTINCT FROM $12::timestamptz)
       RETURNING attachment_id`,
      [mutation.attachmentId, mutation.accountId, mutation.chatType, mutation.chatId, mutation.workerInstanceId,
        mutation.controlEpoch, attemptToken, mutation.ownerId, options.manual === true,
        options.expected?.status ?? null, options.expected?.retryCount ?? null, options.expected?.retryAfter ?? null,
        options.expected !== undefined, options.automaticAttemptLimit ?? 3],
    );
    return result.rowCount === 1 ? attemptToken : null;
    });
  }

  async recoverAttachments(accountId?: string, afterAttachmentId?: string, automaticAttemptLimit = 3): Promise<string[]> {
    // The first call of a scan (no cursor) runs the paged expire and lease pass once. The pass is not part of the candidate transactions.
    if (afterAttachmentId === undefined) await this.recoverAttachmentRows(accountId, automaticAttemptLimit);
    const ids: string[] = [];
    let cursor: string | null = afterAttachmentId ?? null;
    while (ids.length < MessageRepository.ATTACHMENT_CANDIDATE_LIMIT) {
      const page = await this.readAttachmentCandidatePage(accountId ?? null, cursor, automaticAttemptLimit);
      for (const row of page) {
        if (row.candidate) ids.push(row.attachment_id);
        if (ids.length >= MessageRepository.ATTACHMENT_CANDIDATE_LIMIT) break;
      }
      if (page.length < MessageRepository.ATTACHMENT_RECOVERY_PAGE_SIZE) break;
      cursor = page[page.length - 1]!.attachment_id;
    }
    return ids;
  }

  /**
   * Read one keyset page (at most ATTACHMENT_RECOVERY_PAGE_SIZE rows) of `queued`/`failed` rows in attachment_id order.
   * `candidate` is true when the row can start an automatic download now. The page has its own bounded transaction.
   */
  private async readAttachmentCandidatePage(accountId: string | null, afterAttachmentId: string | null, automaticAttemptLimit: number): Promise<Array<{
    attachment_id: string; account_id: string; created_us: string; candidate: boolean;
  }>> {
    return this.withAttachmentTransaction(async (client) => {
      const result = await client.query<{ attachment_id: string; account_id: string; created_us: string; candidate: boolean }>(
        `SELECT page.attachment_id, page.account_id, (extract(epoch FROM page.created_at) * 1000000)::bigint::text AS created_us,
           (em.hit IS NULL
           AND page.retry_count < $3::integer AND page.retry_after IS DISTINCT FROM 'infinity'::timestamptz
           AND COALESCE(page.expires_at, page.created_at + interval '7 days') > now()
           AND (page.retry_after <= now() OR (page.status = 'queued' AND page.retry_after IS NULL) OR (page.retry_after IS NULL AND page.updated_at + LEAST(interval '300 seconds', interval '10 seconds' * power(2, GREATEST(page.retry_count - 1, 0))) <= now()))) IS TRUE AS candidate
         FROM (SELECT attachment_id, account_id, message_id, status, retry_count, retry_after, expires_at, created_at, updated_at
           FROM attachments WHERE status IN ('queued','failed')
             AND ($1::text IS NULL OR account_id = $1)
             AND ($2::uuid IS NULL OR attachment_id > $2::uuid)
           ORDER BY attachment_id LIMIT ${MessageRepository.ATTACHMENT_RECOVERY_PAGE_SIZE}) page
         -- LIMIT 1 forces one index probe for each page row. A hashed anti-join would read all External Monitor provenance rows for each page.
         LEFT JOIN LATERAL (SELECT 1 AS hit FROM message_source_provenance p WHERE p.account_id=page.account_id
           AND p.message_id=page.message_id AND p.origin='EXTERNAL_MONITOR' LIMIT 1) em ON true
         ORDER BY page.attachment_id`, [accountId, afterAttachmentId, automaticAttemptLimit],
      );
      return result.rows;
    });
  }

  /**
   * One recovery pass: the expire check, then the lease recovery. Each runs in keyset pages by attachment_id,
   * and each page is its own bounded transaction, so a large table never exceeds the transaction deadline.
   */
  private async recoverAttachmentRows(accountId: string | undefined, automaticAttemptLimit = 3): Promise<void> {
    for (const phase of ['expire', 'lease'] as const) {
      let cursor: string | null = null;
      for (;;) {
        const after: string | null = cursor;
        const next: string | null = await this.withAttachmentTransaction((client) =>
          this.recoverAttachmentRowsPage(client, phase, accountId ?? null, after, automaticAttemptLimit));
        if (next === null) break;
        cursor = next;
      }
    }
  }

  /** Select one page of rows for a phase and apply the phase UPDATE to the rows of the page. Returns the next cursor, or null at the end. */
  private async recoverAttachmentRowsPage(client: PoolClient, phase: 'expire' | 'lease', accountId: string | null,
    afterAttachmentId: string | null, automaticAttemptLimit: number): Promise<string | null> {
    const size = MessageRepository.ATTACHMENT_RECOVERY_PAGE_SIZE;
    const statuses = phase === 'expire' ? "'queued','failed'" : "'downloading'";
    const page = await client.query<{ attachment_id: string }>(
      `SELECT attachment_id FROM attachments WHERE status IN (${statuses})
         AND ($1::text IS NULL OR account_id = $1) AND ($2::uuid IS NULL OR attachment_id > $2::uuid)
       ORDER BY attachment_id LIMIT ${size}`, [accountId, afterAttachmentId],
    );
    const ids = page.rows.map((row) => row.attachment_id);
    if (ids.length > 0) {
      if (phase === 'expire') await this.expireAttachmentRows(client, accountId, ids);
      else await this.recoverAttachmentLeases(client, accountId, ids, automaticAttemptLimit);
    }
    return ids.length < size ? null : ids[ids.length - 1]!;
  }

  private async expireAttachmentRows(client: PoolClient, accountId: string | null, ids: string[]): Promise<void> {
    await client.query(
      `UPDATE attachments SET status = 'expired', download_attempt_token = NULL, download_owner_id = NULL,
         download_worker_instance_id = NULL, download_worker_binding_epoch = NULL, download_lease_expires_at = NULL,
         error = COALESCE(NULLIF(error, ''), 'Attachment retry expired'), updated_at = now()
       WHERE ($1::text IS NULL OR account_id = $1) AND attachment_id = ANY($2::uuid[]) AND status IN ('queued','failed')
         AND ((expires_at IS NOT NULL AND expires_at <= now()) OR (NOT EXISTS (SELECT 1 FROM message_source_provenance p
           WHERE p.account_id=attachments.account_id AND p.message_id=attachments.message_id AND p.origin='EXTERNAL_MONITOR')
           AND created_at + interval '7 days' <= now())
           -- An External Monitor row expires 7 days after the message time. The UI already projects this state.
           OR (EXISTS (SELECT 1 FROM message_source_provenance p
             WHERE p.account_id=attachments.account_id AND p.message_id=attachments.message_id AND p.origin='EXTERNAL_MONITOR')
           AND EXISTS (SELECT 1 FROM messages m WHERE m.account_id=attachments.account_id AND m.chat_type=attachments.chat_type
             AND m.chat_id=attachments.chat_id AND m.message_id=attachments.message_id
             AND m.occurred_at < now() - interval '7 days')))`, [accountId, ids],
    );
  }

  private async recoverAttachmentLeases(client: PoolClient, accountId: string | null, ids: string[], automaticAttemptLimit: number): Promise<void> {
    await client.query(
      `UPDATE attachments a SET status = CASE WHEN a.expires_at <= now() THEN 'expired' ELSE 'failed' END,
         retry_after = CASE WHEN a.retry_after = 'infinity'::timestamptz THEN a.retry_after
           WHEN a.expires_at <= now() OR a.retry_count >= $2 THEN NULL
           ELSE now() + LEAST(interval '300 seconds', interval '10 seconds' * power(2, GREATEST(a.retry_count - 1, 0))) END,
         download_attempt_token = NULL, download_owner_id = NULL, download_worker_instance_id = NULL, download_worker_binding_epoch = NULL,
         download_lease_expires_at = NULL, updated_at = now()
       WHERE ($1::text IS NULL OR a.account_id = $1) AND a.attachment_id = ANY($3::uuid[]) AND a.status = 'downloading'
         AND (a.download_attempt_token IS NULL OR a.download_owner_id IS NULL OR a.download_lease_expires_at IS NULL
           OR a.download_lease_expires_at <= now() OR (a.download_worker_instance_id IS DISTINCT FROM '${OFFICIAL_BRIDGE_WORKER_ID}' AND NOT EXISTS (
           SELECT 1 FROM line_accounts owner
           WHERE owner.account_id = a.account_id AND owner.worker_instance_id = a.download_worker_instance_id
             AND owner.worker_binding_epoch = a.download_worker_binding_epoch
         )) OR NOT EXISTS (SELECT 1 FROM attachment_execution_owners attempt_owner
           WHERE attempt_owner.owner_id = a.download_owner_id AND attempt_owner.revoked_at IS NULL))`, [accountId, automaticAttemptLimit, ids],
    );
  }

  async recoverAttachmentPage(afterAccountId: string | null, limit = 16, automaticAttemptLimit = 3): Promise<{
    items: Array<{ accountId: string; attachmentId: string }>;
    hasMore: boolean;
  }> {
    // The first call of a scan (no cursor) runs the paged expire and lease pass once, outside the candidate transactions.
    if (afterAccountId === null) await this.recoverAttachmentRows(undefined, automaticAttemptLimit);
    // Walk all rows in keyset pages (one bounded transaction each). Keep the oldest candidate of each account:
    // order by created_at (microseconds), then attachment_id (uuid text order equals uuid byte order).
    const oldest = new Map<string, { attachmentId: string; createdUs: bigint }>();
    let cursor: string | null = null;
    for (;;) {
      const page = await this.readAttachmentCandidatePage(null, cursor, automaticAttemptLimit);
      for (const row of page) {
        if (!row.candidate) continue;
        const createdUs = BigInt(row.created_us);
        const current = oldest.get(row.account_id);
        if (!current || createdUs < current.createdUs || (createdUs === current.createdUs && row.attachment_id < current.attachmentId)) {
          oldest.set(row.account_id, { attachmentId: row.attachment_id, createdUs });
        }
      }
      if (page.length < MessageRepository.ATTACHMENT_RECOVERY_PAGE_SIZE) break;
      cursor = page[page.length - 1]!.attachment_id;
    }
    if (oldest.size === 0) return { items: [], hasMore: false };
    // The database orders and filters the accounts, so the account order keeps the collation of the account_id column.
    const accountIds = [...oldest.keys()];
    const bound = Math.max(1, Math.min(64, limit));
    const ordered = await this.withAttachmentTransaction((client) => client.query<{ account_id: string }>(
      `SELECT account_id FROM unnest($1::text[]) AS t(account_id) WHERE ($2::text IS NULL OR account_id > $2)
       ORDER BY account_id LIMIT ${bound + 1}`, [accountIds, afterAccountId],
    ));
    const items = ordered.rows.slice(0, bound).map((row) => ({ accountId: row.account_id, attachmentId: oldest.get(row.account_id)!.attachmentId }));
    return { items, hasMore: items.length > 0 && ordered.rows.length > bound };
  }

  async nextAttachmentWakeAt(automaticAttemptLimit = 3): Promise<number | null> {
    const result = await this.pool.query<{ wake_at: Date | null }>(
      `SELECT min(wake_at) AS wake_at FROM (
         SELECT COALESCE(expires_at, created_at + interval '7 days') AS wake_at FROM attachments
           WHERE status IN ('queued','failed') AND COALESCE(expires_at, created_at + interval '7 days') IS DISTINCT FROM 'infinity'::timestamptz
           AND NOT EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=attachments.account_id
             AND p.message_id=attachments.message_id AND p.origin='EXTERNAL_MONITOR')
           AND COALESCE(expires_at, created_at + interval '7 days') > now()
         UNION ALL
         SELECT COALESCE(retry_after, updated_at + LEAST(interval '300 seconds', interval '10 seconds' * power(2, GREATEST(retry_count - 1, 0)))) AS wake_at
           FROM attachments WHERE status = 'failed' AND retry_count < $1 AND retry_after IS DISTINCT FROM 'infinity'::timestamptz
             AND NOT EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=attachments.account_id
               AND p.message_id=attachments.message_id AND p.origin='EXTERNAL_MONITOR')
             AND COALESCE(retry_after, updated_at + LEAST(interval '300 seconds', interval '10 seconds' * power(2, GREATEST(retry_count - 1, 0)))) > now()
         UNION ALL
         SELECT download_lease_expires_at AS wake_at FROM attachments
           WHERE status = 'downloading' AND download_lease_expires_at IS DISTINCT FROM 'infinity'::timestamptz
             AND download_lease_expires_at > now()
       ) due WHERE wake_at > now()`,
      [automaticAttemptLimit],
    );
    return result.rows[0]?.wake_at?.getTime() ?? null;
  }

  /**
   * Keep the reason why a queued attachment cannot download now in `error`.
   * It writes only when the value changes, and only on a queued row with no error or with a block reason.
   * It does not claim the row and does not change the retry count or the download order.
   */
  async setAttachmentBlockReason(attachmentId: string, reason: AttachmentBlockReason): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE attachments SET error = $2 WHERE attachment_id = $1 AND status = 'queued'
         AND error IS DISTINCT FROM $2 AND (error IS NULL OR error = ANY($3::text[]))`,
      [attachmentId, reason, [...ATTACHMENT_BLOCK_REASONS]]);
    return result.rowCount === 1;
  }

  /**
   * Corrects the stored length of a ready row to the real file length. It writes only while the row is still ready and its sha256 is the one
   * that the caller checked against the file. It changes nothing else. Returns true when the row changed.
   */
  async correctReadyAttachmentSize(attachmentId: string, sha256: string, sizeBytes: number): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE attachments SET size_bytes = $3, updated_at = now()
         WHERE attachment_id = $1 AND status = 'ready' AND lower(sha256) = lower($2) AND size_bytes IS DISTINCT FROM $3`,
      [attachmentId, sha256, sizeBytes]);
    return result.rowCount === 1;
  }

  /**
   * Moves a ready row whose file failed the integrity check out of ready, so a new download can replace the file.
   * The row becomes failed with the real code in `error`. retry_after is infinity, the state that the manual download accepts and that
   * no automatic scan picks up. The stored path, sha256 and size stay as evidence until the next download overwrites them.
   * It writes only while the row is still ready with the sha256 that the caller checked. `exhausted` is true when retry_count has reached the
   * automatic attempt limit: the caller must not start a new download then. Returns null when the row did not change.
   */
  async moveReadyAttachmentOutOfReady(attachmentId: string, sha256: string, code: string, automaticAttemptLimit: number): Promise<{ exhausted: boolean } | null> {
    const result = await this.pool.query<{ retry_count: number }>(
      `UPDATE attachments SET status = 'failed', error = $3, retry_after = 'infinity'::timestamptz,
           download_lease_expires_at = NULL, download_attempt_token = NULL, download_owner_id = NULL,
           download_worker_instance_id = NULL, download_worker_binding_epoch = NULL, updated_at = now()
         WHERE attachment_id = $1 AND status = 'ready' AND lower(sha256) = lower($2)
         RETURNING retry_count`,
      [attachmentId, sha256, code.slice(0, 200)]);
    if (result.rowCount !== 1) return null;
    return { exhausted: Number(result.rows[0]!.retry_count) >= automaticAttemptLimit };
  }

  /**
   * Counts the download bridge verification state of each attachment of one account, per kind (image, file).
   * The audit row `request_id` is the attachment id. Rows of other attachment kinds are not counted.
   * An attachment with a real mismatch row (at any time) counts as `mismatch`. Any other attachment counts by its newest row.
   * A mismatch row whose detail starts with `identity:` compared no key. It is not a real mismatch and counts as `native_incomplete`.
   */
  async countBridgeVerification(accountId: string): Promise<BridgeVerificationCounts> {
    // Legacy rule: before the result `store_incomplete` existed, a placeholder store message was recorded as MISMATCH.
    // Such a row has a `missing_chrome:` segment, no `diff:` segment, no `missing_official:` segment, and it does not start with `false:id`.
    // It is not a real mismatch. It counts as `store_incomplete` when it is the newest row.
    const result = await this.pool.query<{ kind: string; state: string; total: number }>(
      `WITH rows AS (
         SELECT details->>'request_id' AS request_id,
                CASE WHEN details->>'result_code' = 'BRIDGE_VERIFY_MISMATCH' AND COALESCE(details->'diagnostic'->>'detail', '') LIKE 'identity:%'
                     THEN 'BRIDGE_VERIFY_NATIVE_INCOMPLETE' ELSE details->>'result_code' END AS result_code,
                created_at, audit_id,
                (details->>'result_code' = 'BRIDGE_VERIFY_MISMATCH'
                   AND COALESCE(details->'diagnostic'->>'detail', '') NOT LIKE 'identity:%' AND NOT (
                   COALESCE(details->'diagnostic'->>'detail', '') LIKE '%missing\\_chrome:%'
                   AND COALESCE(details->'diagnostic'->>'detail', '') NOT LIKE '%diff:%'
                   AND COALESCE(details->'diagnostic'->>'detail', '') NOT LIKE '%missing\\_official:%'
                   AND COALESCE(details->'diagnostic'->>'detail', '') NOT LIKE 'false:id%')) AS real_mismatch,
                (details->>'result_code' = 'BRIDGE_VERIFY_MISMATCH' AND
                   COALESCE(details->'diagnostic'->>'detail', '') LIKE '%missing\\_chrome:%'
                   AND COALESCE(details->'diagnostic'->>'detail', '') NOT LIKE '%diff:%'
                   AND COALESCE(details->'diagnostic'->>'detail', '') NOT LIKE '%missing\\_official:%'
                   AND COALESCE(details->'diagnostic'->>'detail', '') NOT LIKE 'false:id%') AS legacy_placeholder
           FROM audit_logs
          WHERE action = 'bridge_message_verify' AND details->>'account_id' = $1 AND details ? 'request_id'),
       newest AS (
         SELECT DISTINCT ON (request_id) request_id, result_code, legacy_placeholder FROM rows
          ORDER BY request_id, created_at DESC, audit_id DESC),
       sticky AS (SELECT DISTINCT request_id FROM rows WHERE real_mismatch)
       SELECT a.kind,
              CASE WHEN s.request_id IS NOT NULL THEN 'BRIDGE_VERIFY_MISMATCH'
                   WHEN n.legacy_placeholder THEN 'BRIDGE_VERIFY_STORE_INCOMPLETE'
                   ELSE n.result_code END AS state,
              count(*)::int AS total
         FROM newest n
         LEFT JOIN sticky s ON s.request_id = n.request_id
         JOIN attachments a ON a.attachment_id::text = n.request_id AND a.account_id = $1 AND a.kind IN ('image', 'file', 'video', 'audio')
        GROUP BY 1, 2`, [accountId]);
    const counts: BridgeVerificationCounts = {
      image: { match: 0, mismatch: 0, notInStore: 0, nativeIncomplete: 0, storeIncomplete: 0 },
      file: { match: 0, mismatch: 0, notInStore: 0, nativeIncomplete: 0, storeIncomplete: 0 },
      video: { match: 0, mismatch: 0, notInStore: 0, nativeIncomplete: 0, storeIncomplete: 0 },
      audio: { match: 0, mismatch: 0, notInStore: 0, nativeIncomplete: 0, storeIncomplete: 0 },
    };
    for (const row of result.rows) {
      const kind = row.kind === 'image' || row.kind === 'file' || row.kind === 'video' || row.kind === 'audio' ? row.kind : undefined;
      const field = row.state === 'BRIDGE_VERIFY_MATCH' ? 'match' : row.state === 'BRIDGE_VERIFY_MISMATCH' ? 'mismatch'
        : row.state === 'BRIDGE_VERIFY_NOT_IN_STORE' ? 'notInStore' : row.state === 'BRIDGE_VERIFY_NATIVE_INCOMPLETE' ? 'nativeIncomplete'
        : row.state === 'BRIDGE_VERIFY_STORE_INCOMPLETE' ? 'storeIncomplete' : undefined;
      if (kind && field) counts[kind][field] += row.total;
    }
    return counts;
  }

  /**
   * One bounded backfill for old External Monitor rows. No scan selects them, so they keep no reason.
   * It returns the number of rows changed. The caller repeats it while the count equals the limit.
   */
  async backfillExternalAttachmentBlockReasons(limit = 1000): Promise<number> {
    const bounded = Math.max(1, Math.min(5000, Math.trunc(limit)));
    const result = await this.pool.query(
      `UPDATE attachments SET error = 'EXTERNAL_SOURCE_DOWNLOAD_UNAVAILABLE' WHERE attachment_id IN (
         SELECT a.attachment_id FROM attachments a WHERE a.status = 'queued' AND a.error IS NULL
           AND EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id
             AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR')
         ORDER BY a.attachment_id LIMIT $1)`, [bounded]);
    return result.rowCount ?? 0;
  }

  async getAttachmentBySource(key: ConversationKey, messageId: string, externalAttachmentId: string): Promise<Attachment | null> {
    const result = await this.pool.query<{ attachment_id: string }>(
      `SELECT attachment_id FROM attachments WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3
       AND message_id = $4 AND external_attachment_id = $5`,
      [key.accountId, key.chatType, key.chatId, messageId, externalAttachmentId],
    );
    return result.rows[0] ? this.getAttachment(result.rows[0].attachment_id) : null;
  }

  /** The ids of the attachment rows of one message. A manual media send adds one message with one row. */
  async listAttachmentIdsByMessage(key: ConversationKey, messageId: string): Promise<string[]> {
    const result = await this.pool.query<{ attachment_id: string }>(
      `SELECT attachment_id FROM attachments WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3 AND message_id = $4
       ORDER BY attachment_id LIMIT 2`,
      [key.accountId, key.chatType, key.chatId, messageId],
    );
    return result.rows.map((row) => row.attachment_id);
  }

  async markAttachmentDownloading(mutation: AttachmentMutation & { ownerId?: string }): Promise<boolean> {
    const attemptToken = randomUUID();
    const ownerId = mutation.ownerId ?? randomUUID();
    const result = await this.withAttachmentTransaction(async (client) => {
      await client.query('INSERT INTO attachment_execution_owners(owner_id) VALUES ($1) ON CONFLICT (owner_id) DO NOTHING', [ownerId]);
      const account = await client.query<{ worker_instance_id: string | null; worker_binding_epoch: string | null }>(
        'SELECT worker_instance_id, worker_binding_epoch FROM line_accounts WHERE account_id = $1 FOR SHARE', [mutation.accountId]);
      if (account.rows[0]?.worker_instance_id !== mutation.workerInstanceId
        || Number(account.rows[0]?.worker_binding_epoch) !== mutation.controlEpoch) return { rowCount: 0 };
      return client.query(
      `UPDATE attachments SET status = 'downloading', download_worker_instance_id = $5, download_worker_binding_epoch = $8,
       download_lease_expires_at = now() + interval '3 minutes', download_attempt_token = $6, download_owner_id = $7,
       error = NULL, updated_at = now()
       WHERE attachment_id = $1 AND account_id = $2 AND chat_type = $3 AND chat_id = $4
         AND status IN ('queued', 'failed')
         AND EXISTS (SELECT 1 FROM line_accounts owner WHERE owner.account_id = $2 AND owner.worker_instance_id = $5 AND owner.worker_binding_epoch = $8)
       RETURNING attachment_id`,
      [mutation.attachmentId, mutation.accountId, mutation.chatType, mutation.chatId, mutation.workerInstanceId,
        attemptToken, ownerId, mutation.controlEpoch],
    );
    });
    return result.rowCount === 1;
  }

  private async attachmentAttemptUpdate(mutation: AttachmentAttemptMutation, query: string, values: unknown[], requireBinding = true): Promise<boolean> {
    return this.withAttachmentTransaction(async (client) => {
      const owner = await client.query<{ revoked_at: Date | null }>(
        'SELECT revoked_at FROM attachment_execution_owners WHERE owner_id = $1 FOR SHARE', [mutation.ownerId]);
      if (!owner.rows[0] || owner.rows[0].revoked_at) return false;
      let bindingEpoch: string | null = null;
      if (requireBinding) {
        const account = await client.query<{ worker_instance_id: string | null; worker_binding_epoch: string | null }>(
          'SELECT worker_instance_id, worker_binding_epoch FROM line_accounts WHERE account_id = $1 FOR SHARE', [mutation.accountId]);
        if (account.rows[0]?.worker_instance_id !== mutation.workerInstanceId) return false;
        bindingEpoch = account.rows[0].worker_binding_epoch;
        if (bindingEpoch === null) return false;
      }
      const result = await client.query(query, requireBinding ? [...values, bindingEpoch] : values);
      return result.rowCount === 1;
    });
  }

  async markAttachmentReady(mutation: AttachmentAttemptMutation, data: { relativePath: string; sha256: string; sizeBytes: number; name?: string; mimeType?: string }): Promise<boolean> {
    return this.attachmentAttemptUpdate(mutation,
      `UPDATE attachments SET status = 'ready', relative_path = $6, sha256 = $7, size_bytes = $8,
         download_lease_expires_at = NULL, download_attempt_token = NULL, download_owner_id = NULL, download_worker_binding_epoch = NULL,
         retry_after = NULL,
         name = COALESCE($9, name), mime_type = COALESCE(mime_type, $12), error = NULL, updated_at = now()
       WHERE attachment_id = $1 AND account_id = $2 AND chat_type = $3 AND chat_id = $4
         AND download_worker_instance_id = $5 AND status = 'downloading'
         AND download_attempt_token = $10 AND download_owner_id = $11
         AND download_worker_binding_epoch = $13
       RETURNING attachment_id`,
      [mutation.attachmentId, mutation.accountId, mutation.chatType, mutation.chatId, mutation.workerInstanceId, data.relativePath,
        data.sha256, data.sizeBytes, data.name ?? null, mutation.attemptToken, mutation.ownerId, data.mimeType ?? null],
    );
  }

  /**
   * Marks a row ready after a file was copied from the local Downloads folder. No claim is needed: the file is already stored.
   * The read model shows an old External Monitor row as `expired` while the table still holds `queued`, so all three states pass.
   * A row that holds a download lease (`downloading`) or that is already `ready` does not change.
   */
  async markAttachmentRecoveredFromLocal(input: { attachmentId: string; accountId: string; relativePath: string; sha256: string; sizeBytes: number; name?: string }): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE attachments SET status = 'ready', relative_path = $3, sha256 = $4, size_bytes = $5, name = COALESCE($6, name), error = NULL, retry_after = NULL,
         download_lease_expires_at = NULL, download_attempt_token = NULL, download_owner_id = NULL,
         download_worker_instance_id = NULL, download_worker_binding_epoch = NULL, updated_at = now()
       WHERE attachment_id = $1 AND account_id = $2 AND status IN ('queued', 'failed', 'expired')
       RETURNING attachment_id`,
      [input.attachmentId, input.accountId, input.relativePath, input.sha256, input.sizeBytes, input.name ?? null]);
    return result.rowCount === 1;
  }

  /** The source row of one attachment, or null when the collector has not checked it. */
  async getExternalAttachmentSource(attachmentId: string): Promise<ExternalAttachmentSource | null> {
    const result = await this.pool.query<{ attachment_id: string; account_id: string; original_cache_path: string | null;
      source_kind: ExternalAttachmentSourceKind | null; source_status: ExternalAttachmentSourceStatus;
      thumbnail_relative_path: string | null; thumbnail_sha256: string | null; checked_at: Date }>(
      `SELECT attachment_id, account_id, original_cache_path, source_kind, source_status, thumbnail_relative_path, thumbnail_sha256, checked_at
         FROM external_attachment_sources WHERE attachment_id = $1`, [attachmentId]);
    const row = result.rows[0];
    return row ? { attachmentId: row.attachment_id, accountId: row.account_id, originalCachePath: row.original_cache_path,
      sourceKind: row.source_kind, sourceStatus: row.source_status, thumbnailRelativePath: row.thumbnail_relative_path,
      thumbnailSha256: row.thumbnail_sha256, checkedAt: row.checked_at.toISOString() } : null;
  }

  /** Writes the preview file of one attachment (status thumb_ready). It does not change `attachments`. */
  async markExternalAttachmentPreview(input: { attachmentId: string; accountId: string; sourceKind: 'original_preview' | 'thumbnail';
    relativePath: string; sha256: string }): Promise<void> {
    await this.pool.query(
      `INSERT INTO external_attachment_sources(attachment_id, account_id, source_kind, source_status, thumbnail_relative_path, thumbnail_sha256, checked_at, updated_at)
       VALUES ($1, $2, $3, 'thumb_ready', $4, $5, now(), now())
       ON CONFLICT (attachment_id) DO UPDATE SET
         source_kind = EXCLUDED.source_kind, source_status = 'thumb_ready',
         thumbnail_relative_path = EXCLUDED.thumbnail_relative_path, thumbnail_sha256 = EXCLUDED.thumbnail_sha256,
         checked_at = now(), updated_at = now()`,
      [input.attachmentId, input.accountId, input.sourceKind, input.relativePath, input.sha256]);
  }

  /** Writes the source row of one attachment. A stored cache path stays when the input has no path. */
  async upsertExternalAttachmentSource(input: { attachmentId: string; accountId: string; originalCachePath?: string | null;
    sourceKind: ExternalAttachmentSourceKind | null; sourceStatus: ExternalAttachmentSourceStatus; clearPreview?: boolean }): Promise<void> {
    await this.pool.query(
      `INSERT INTO external_attachment_sources(attachment_id, account_id, original_cache_path, source_kind, source_status, checked_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, now(), now())
       ON CONFLICT (attachment_id) DO UPDATE SET
         original_cache_path = COALESCE(EXCLUDED.original_cache_path, external_attachment_sources.original_cache_path),
         source_kind = EXCLUDED.source_kind, source_status = EXCLUDED.source_status, checked_at = now(), updated_at = now(),
         thumbnail_relative_path = CASE WHEN $6::boolean THEN NULL ELSE external_attachment_sources.thumbnail_relative_path END,
         thumbnail_sha256 = CASE WHEN $6::boolean THEN NULL ELSE external_attachment_sources.thumbnail_sha256 END`,
      [input.attachmentId, input.accountId, input.originalCachePath ?? null, input.sourceKind, input.sourceStatus, input.clearPreview === true]);
  }

  /**
   * One page of External Monitor attachments that the local cache sweep can try: status queued, failed or expired.
   * The page is ordered by attachment id. Pass the last id of the previous page as `after`.
   */
  async listExternalCacheSweepCandidates(after: string | null, limit: number): Promise<string[]> {
    const result = await this.pool.query<{ attachment_id: string }>(
      `SELECT a.attachment_id FROM attachments a
        WHERE a.status IN ('queued', 'failed', 'expired') AND a.kind IN ('image', 'video', 'audio', 'file')
          AND ($1::uuid IS NULL OR a.attachment_id > $1::uuid)
          AND EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id = a.account_id
            AND p.message_id = a.message_id AND p.origin = 'EXTERNAL_MONITOR')
        ORDER BY a.attachment_id LIMIT $2`,
      [after, Math.max(1, Math.min(500, Math.trunc(limit)))]);
    return result.rows.map((row) => row.attachment_id);
  }

  /**
   * The native envelopes (`raw.native`) of the newest External Monitor image and video attachments of one account.
   * The caller reads `_contentInfo.thumbPath` in TypeScript. Newest message first.
   */
  async listRecentExternalThumbnailSources(accountId: string, limit: number): Promise<JsonValue[]> {
    const result = await this.pool.query<{ native: JsonValue }>(
      `SELECT m.raw->'native' AS native FROM attachments a
         JOIN messages m ON m.account_id = a.account_id AND m.chat_type = a.chat_type AND m.chat_id = a.chat_id AND m.message_id = a.message_id
        WHERE a.account_id = $1 AND a.kind IN ('image', 'video') AND m.raw->'native' IS NOT NULL
          AND EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id = a.account_id
            AND p.message_id = a.message_id AND p.origin = 'EXTERNAL_MONITOR')
        ORDER BY m.occurred_at DESC, a.attachment_id DESC LIMIT $2`,
      [accountId, Math.max(1, Math.min(500, Math.trunc(limit)))]);
    return result.rows.map((row) => row.native);
  }

  async markAttachmentFailed(mutation: AttachmentAttemptMutation, error: string, automaticAttemptLimit = 3): Promise<boolean> {
    return this.attachmentAttemptUpdate(mutation,
      `UPDATE attachments SET status = 'failed', download_lease_expires_at = NULL, download_attempt_token = NULL, download_owner_id = NULL, download_worker_binding_epoch = NULL, error = $6,
         retry_after = CASE WHEN retry_after = 'infinity'::timestamptz THEN retry_after
           WHEN retry_count >= $9 THEN NULL ELSE now() + LEAST(interval '300 seconds', interval '10 seconds' * power(2, GREATEST(retry_count - 1, 0))) END,
         updated_at = now()
       WHERE attachment_id = $1 AND account_id = $2 AND chat_type = $3 AND chat_id = $4
         AND download_worker_instance_id = $5 AND status = 'downloading'
         AND download_attempt_token = $7 AND download_owner_id = $8
         AND download_worker_binding_epoch = $10
       RETURNING attachment_id`,
      [mutation.attachmentId, mutation.accountId, mutation.chatType, mutation.chatId, mutation.workerInstanceId, error,
        mutation.attemptToken, mutation.ownerId, automaticAttemptLimit],
    );
  }

  async markAttachmentExpired(mutation: AttachmentAttemptMutation, error: string): Promise<boolean> {
    return this.attachmentAttemptUpdate(mutation,
      `UPDATE attachments SET status = 'expired', download_lease_expires_at = NULL, download_attempt_token = NULL, download_owner_id = NULL, download_worker_binding_epoch = NULL, error = $6, updated_at = now()
       WHERE attachment_id = $1 AND account_id = $2 AND chat_type = $3 AND chat_id = $4
         AND download_worker_instance_id = $5 AND status = 'downloading'
         AND download_attempt_token = $7 AND download_owner_id = $8
         AND download_worker_binding_epoch = $9
       RETURNING attachment_id`,
      [mutation.attachmentId, mutation.accountId, mutation.chatType, mutation.chatId, mutation.workerInstanceId, error,
        mutation.attemptToken, mutation.ownerId],
    );
  }

  /**
   * Claims an External Monitor attachment for the download bridge. The bridge has no worker binding, so this claim does not
   * use one. Only a row of the Primary Admin account, with origin EXTERNAL_MONITOR, kind image or file, chat type direct, group
   * or room, and status queued or failed, and a message time that is not older than 7 days. The caller gives the attempt token.
   */
  async claimExternalAttachmentForBridge(input: ExternalBridgeAttempt): Promise<boolean> {
    return this.withAttachmentTransaction(async (client) => {
      await client.query('INSERT INTO attachment_execution_owners(owner_id) VALUES ($1) ON CONFLICT (owner_id) DO NOTHING', [OFFICIAL_BRIDGE_OWNER_ID]);
      const owner = await client.query<{ revoked_at: Date | null }>(
        'SELECT revoked_at FROM attachment_execution_owners WHERE owner_id = $1 FOR SHARE', [OFFICIAL_BRIDGE_OWNER_ID]);
      if (!owner.rows[0] || owner.rows[0].revoked_at) return false;
      const result = await client.query(
        `UPDATE attachments SET status = 'downloading', download_worker_instance_id = $3, download_worker_binding_epoch = 0,
           download_lease_expires_at = now() + interval '${OFFICIAL_BRIDGE_LEASE_INTERVAL}', download_attempt_token = $4, download_owner_id = $5,
           retry_count = retry_count + 1, retry_after = NULL, error = NULL, updated_at = now()
         WHERE attachment_id = $1 AND account_id = $2 AND kind IN ('image', 'video', 'file') AND chat_type IN ('direct', 'group', 'room')
           AND status IN ('queued', 'failed')
           AND EXISTS (SELECT 1 FROM messages m WHERE m.account_id=attachments.account_id AND m.chat_type=attachments.chat_type
             AND m.chat_id=attachments.chat_id AND m.message_id=attachments.message_id AND m.occurred_at >= now() - interval '7 days')
           AND EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=attachments.account_id
             AND p.message_id=attachments.message_id AND p.origin='EXTERNAL_MONITOR')
           AND EXISTS (SELECT 1 FROM line_accounts la WHERE la.account_id=attachments.account_id AND la.product_role='PRIMARY_ADMIN')
         RETURNING attachment_id`,
        [input.attachmentId, input.accountId, OFFICIAL_BRIDGE_WORKER_ID, input.attemptToken, OFFICIAL_BRIDGE_OWNER_ID]);
      return result.rowCount === 1;
    });
  }

  /** Runs one fenced update of a bridge claim. The row must still hold this attempt token. */
  private async bridgeAttemptUpdate(input: ExternalBridgeAttempt, setClause: string, values: unknown[]): Promise<boolean> {
    return this.withAttachmentTransaction(async (client) => {
      const owner = await client.query<{ revoked_at: Date | null }>(
        'SELECT revoked_at FROM attachment_execution_owners WHERE owner_id = $1 FOR SHARE', [OFFICIAL_BRIDGE_OWNER_ID]);
      if (!owner.rows[0] || owner.rows[0].revoked_at) return false;
      const result = await client.query(
        `UPDATE attachments SET ${setClause}, download_lease_expires_at = NULL, download_attempt_token = NULL, download_owner_id = NULL,
           download_worker_instance_id = NULL, download_worker_binding_epoch = NULL, retry_after = NULL, updated_at = now()
         WHERE attachment_id = $1 AND account_id = $2 AND status = 'downloading'
           AND download_worker_instance_id = $3 AND download_attempt_token = $4 AND download_owner_id = $5
         RETURNING attachment_id`,
        [input.attachmentId, input.accountId, OFFICIAL_BRIDGE_WORKER_ID, input.attemptToken, OFFICIAL_BRIDGE_OWNER_ID, ...values]);
      return result.rowCount === 1;
    });
  }

  async markExternalAttachmentReadyByBridge(input: ExternalBridgeAttempt,
    data: { relativePath: string; sha256: string; sizeBytes: number; name?: string; mimeType?: string }): Promise<boolean> {
    return this.bridgeAttemptUpdate(input,
      `status = 'ready', relative_path = $6, sha256 = $7, size_bytes = $8, name = COALESCE($9, name),
         mime_type = COALESCE(mime_type, $10), error = NULL`,
      [data.relativePath, data.sha256, data.sizeBytes, data.name ?? null, data.mimeType ?? null]);
  }

  async markExternalAttachmentFailedByBridge(input: ExternalBridgeAttempt, error: string): Promise<boolean> {
    return this.bridgeAttemptUpdate(input, `status = 'failed', error = $6`, [error.slice(0, 200)]);
  }

  async markExternalAttachmentExpiredByBridge(input: ExternalBridgeAttempt, error: string): Promise<boolean> {
    return this.bridgeAttemptUpdate(input, `status = 'expired', error = $6`, [error.slice(0, 200)]);
  }

  async cancelAttachmentDownload(mutation: AttachmentAttemptMutation, automaticAttemptLimit = 3): Promise<boolean> {
    return this.attachmentAttemptUpdate(mutation,
      `UPDATE attachments SET status = 'failed', download_lease_expires_at = NULL, download_attempt_token = NULL, download_worker_binding_epoch = NULL,
         download_owner_id = NULL, download_worker_instance_id = NULL, error = 'Attachment download cancelled',
         retry_after = CASE WHEN retry_after = 'infinity'::timestamptz THEN retry_after WHEN retry_count >= $8 THEN NULL
           ELSE now() + LEAST(interval '300 seconds', interval '10 seconds' * power(2, GREATEST(retry_count - 1, 0))) END,
         updated_at = now()
       WHERE attachment_id = $1 AND account_id = $2 AND chat_type = $3 AND chat_id = $4
         AND download_worker_instance_id = $5 AND status = 'downloading' AND download_attempt_token = $6 AND download_owner_id = $7
       RETURNING attachment_id`,
      [mutation.attachmentId, mutation.accountId, mutation.chatType, mutation.chatId, mutation.workerInstanceId,
        mutation.attemptToken, mutation.ownerId, automaticAttemptLimit], false,
    );
  }

  async cancelAttachmentDownloadBeforeDispatch(
    mutation: AttachmentAttemptMutation,
    prior: AttachmentPriorState,
  ): Promise<boolean> {
    return this.withAttachmentTransaction(async (client) => {
      const owner = await client.query<{ revoked_at: Date | null }>(
        'SELECT revoked_at FROM attachment_execution_owners WHERE owner_id = $1 FOR SHARE', [mutation.ownerId]);
      if (!owner.rows[0] || owner.rows[0].revoked_at) return false;
      const result = await client.query(
        `UPDATE attachments SET status = $8, retry_count = $9, retry_after = $10::timestamptz,
           expires_at = $11::timestamptz, error = $12, download_lease_expires_at = NULL,
           download_attempt_token = NULL, download_owner_id = NULL, download_worker_instance_id = NULL,
           download_worker_binding_epoch = NULL, updated_at = now()
         WHERE attachment_id = $1 AND account_id = $2 AND chat_type = $3 AND chat_id = $4
           AND download_worker_instance_id = $5 AND status = 'downloading'
           AND download_attempt_token = $6 AND download_owner_id = $7
         RETURNING attachment_id`,
        [mutation.attachmentId, mutation.accountId, mutation.chatType, mutation.chatId, mutation.workerInstanceId,
          mutation.attemptToken, mutation.ownerId, prior.status, prior.retryCount, prior.retryAfter, prior.expiresAt, prior.error],
      );
      return result.rowCount === 1;
    });
  }

  async revokeAttachmentOwner(ownerId: string, automaticAttemptLimit = 3): Promise<void> {
    await this.withAttachmentTransaction(async (client) => {
      await client.query(
        `INSERT INTO attachment_execution_owners(owner_id, revoked_at) VALUES ($1, now())
         ON CONFLICT(owner_id) DO UPDATE SET revoked_at = COALESCE(attachment_execution_owners.revoked_at, now())`, [ownerId]);
      await client.query(
      `UPDATE attachments SET status = 'failed', download_lease_expires_at = NULL, download_attempt_token = NULL, download_worker_binding_epoch = NULL,
         download_owner_id = NULL, download_worker_instance_id = NULL, error = 'Attachment owner stopped',
         retry_after = CASE WHEN retry_after = 'infinity'::timestamptz THEN retry_after WHEN retry_count >= $2 THEN NULL
           ELSE now() + LEAST(interval '300 seconds', interval '10 seconds' * power(2, GREATEST(retry_count - 1, 0))) END,
         updated_at = now() WHERE status = 'downloading' AND download_owner_id = $1`, [ownerId, automaticAttemptLimit],
      );
    });
  }

  async createWorkRecord(title: string, references: ReadonlyArray<{ key: ConversationKey; messageId: string }>): Promise<string> {
    const client = await this.pool.connect();
    const workRecordId = randomUUID();
    try {
      await client.query('BEGIN');
      const first = references[0];
      await client.query(
        'INSERT INTO work_records (work_record_id, title, account_id, chat_type, chat_id) VALUES ($1, $2, $3, $4, $5)',
        [workRecordId, title, first?.key.accountId ?? null, first?.key.chatType ?? null, first?.key.chatId ?? null],
      );
      if (references.length > 0) {
        // One statement inserts the rows in message_id order (the database collation, like the ORDER BY of the import purge). The foreign key
        // checks then lock the message rows in the same order as the purge, so the two cannot wait for each other in a cycle.
        await client.query(
          `INSERT INTO work_record_messages (work_record_id, account_id, chat_type, chat_id, message_id)
           SELECT $1::uuid, r.account_id, r.chat_type, r.chat_id, r.message_id
           FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) AS r(account_id, chat_type, chat_id, message_id)
           ORDER BY r.message_id, r.account_id`,
          [workRecordId, references.map((reference) => reference.key.accountId), references.map((reference) => reference.key.chatType),
            references.map((reference) => reference.key.chatId), references.map((reference) => reference.messageId)],
        );
      }
      await client.query('COMMIT');
      return workRecordId;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async listWorkRecordMessages(workRecordId: string): Promise<Array<ConversationKey & { messageId: string }>> {
    const result = await this.pool.query<{ account_id: string; chat_type: ConversationKey['chatType']; chat_id: string; message_id: string }>(
      'SELECT account_id, chat_type, chat_id, message_id FROM work_record_messages WHERE work_record_id = $1 ORDER BY account_id, chat_type, chat_id, message_id',
      [workRecordId],
    );
    return result.rows.map((row) => ({ accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id, messageId: row.message_id }));
  }

  async listConversationTargets(
    input: {
      accountIds: readonly string[];
      /** When set, SQL restricts rows to exactly this conversation. */
      conversationScope?: ConversationKey;
      /** Further chats of the same account that stay visible next to conversationScope (linked folders). */
      extraConversationScopes?: readonly Pick<ConversationKey, 'chatType' | 'chatId'>[];
      chatType?: ConversationKey['chatType'];
      /** Restricts rows to these chat types (applied in SQL, before the limit). */
      chatTypes?: readonly ConversationKey['chatType'][];
      query?: string;
      limit?: number;
      /** Non-admin principals: member and conversation names ignore the owner's local nicknames. */
      ownLineNamesOnly?: boolean;
      /** Write-side callers read only the listed accounts and skip the Agent lineage expansion. */
      currentAccountOnly?: boolean;
    },
    queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'> = this.pool,
  ): Promise<McpTargetSummary[]> {
    if (input.accountIds.length === 0) return [];
    const lineage = input.currentAccountOnly
      ? { accountIds: [...input.accountIds], order: [] as string[], scopeAccountIds: input.conversationScope ? [input.conversationScope.accountId] : null }
      : await expandAgentLineage(queryable, input.accountIds, input.conversationScope?.accountId);
    const names = nameFragments(input.ownLineNamesOnly === true);
    const limit = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 50)));
    const search = input.query?.trim() ? input.query.trim() : null;
    const result = await queryable.query<{
      account_id: string;
      account_display_name: string | null;
      chat_type: ConversationKey['chatType'];
      chat_id: string;
      conversation_title: string | null;
      members: Array<{ memberId: string; displayName: string | null }>;
    }>(
      `SELECT c.account_id,
              NULLIF(la.display_name, '') AS account_display_name,
              c.chat_type,
              c.chat_id,
              ${names.title} AS conversation_title,
              COALESCE(
                jsonb_agg(
                  jsonb_build_object(
                    'memberId', cm.member_id,
                    'displayName', ${names.member}
                  ) ORDER BY cm.member_id ASC
                ) FILTER (WHERE cm.member_id IS NOT NULL),
                '[]'::jsonb
              ) AS members
       FROM conversations c
       JOIN line_accounts la ON la.account_id = c.account_id
       ${PEER_CONTACT_JOIN}
       LEFT JOIN conversation_members cm
         ON cm.account_id = c.account_id
        AND cm.chat_type = c.chat_type
        AND cm.chat_id = c.chat_id
       LEFT JOIN line_contacts member_contact
         ON member_contact.account_id = c.account_id
        AND c.chat_type NOT IN ('community', 'thread')
        AND member_contact.mid = cm.member_id
       WHERE c.account_id = ANY($1::text[])
         AND c.chat_id <> '__local_agent_room__'
         AND ($5::text[] IS NULL OR (c.account_id = ANY($5::text[]) AND c.chat_type = $6 AND c.chat_id = $7)
           OR EXISTS (SELECT 1 FROM jsonb_to_recordset($8::jsonb) AS x(chat_type text, chat_id text)
                      WHERE c.account_id = ANY($5::text[]) AND x.chat_type = c.chat_type AND x.chat_id = c.chat_id))
         AND (cardinality($10::text[]) = 0 OR NOT EXISTS (
           SELECT 1 FROM conversations c2 WHERE c2.account_id = ANY($1::text[]) AND c2.chat_type = c.chat_type AND c2.chat_id = c.chat_id
             AND array_position($10::text[], c2.account_id) < array_position($10::text[], c.account_id)))
         AND ($2::text IS NULL OR c.chat_type = $2)
         AND ($9::text[] IS NULL OR c.chat_type = ANY($9::text[]))
         AND (
           $3::text IS NULL
           OR position(lower($3) in lower(coalesce(${names.title}, ''))) > 0
           OR position(lower($3) in lower(${names.nickname('peer_contact')})) > 0
           OR position(lower($3) in lower(coalesce(peer_contact.display_name, ''))) > 0
           OR position(lower($3) in lower(c.chat_id)) > 0
           OR EXISTS (
             SELECT 1 FROM conversation_members cm_match
             LEFT JOIN line_contacts match_contact
               ON match_contact.account_id = cm_match.account_id
              AND cm_match.chat_type NOT IN ('community', 'thread')
              AND match_contact.mid = cm_match.member_id
             WHERE cm_match.account_id = c.account_id
               AND cm_match.chat_type = c.chat_type
               AND cm_match.chat_id = c.chat_id
               AND (
                 position(lower($3) in lower(coalesce(cm_match.display_name, ''))) > 0
                 OR position(lower($3) in lower(${names.nickname('match_contact')})) > 0
                 OR position(lower($3) in lower(coalesce(match_contact.display_name, ''))) > 0
                 OR position(lower($3) in lower(cm_match.member_id)) > 0
               )
           )
         )
       GROUP BY c.account_id, la.display_name, c.chat_type, c.chat_id, c.title, c.updated_at,
                peer_contact.nickname, peer_contact.display_name
       ORDER BY c.updated_at DESC, c.account_id ASC, c.chat_type ASC, c.chat_id ASC
       LIMIT $4`,
      [
        lineage.accountIds, input.chatType ?? null, search, limit,
        lineage.scopeAccountIds,
        input.conversationScope?.chatType ?? null,
        input.conversationScope?.chatId ?? null,
        JSON.stringify((input.extraConversationScopes ?? []).map((scope) => ({ chat_type: scope.chatType, chat_id: scope.chatId }))),
        input.chatTypes ? [...input.chatTypes] : null,
        lineage.order,
      ],
    );
    return mergeLineageConversations(result.rows.map((row) => ({
      accountId: row.account_id,
      accountDisplayName: row.account_display_name,
      chatType: row.chat_type,
      chatId: row.chat_id,
      conversationTitle: row.conversation_title,
      members: row.members ?? [],
    })), lineage.order);
  }

  /** The single Agent account that can write LINE (product_role AGENT, system login), or null. */
  async findAgentSendAccount(queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'> = this.pool): Promise<string | null> {
    const result = await queryable.query<{ account_id: string }>(
      "SELECT account_id FROM line_accounts WHERE product_role = 'AGENT' AND connection_mode = 'SYSTEM_LOGIN' LIMIT 1");
    return result.rows[0]?.account_id ?? null;
  }

  /** Send targets of one account: direct/group/room only, never the local Agent room; most recent first. */
  async listSendTargets(
    input: { accountId: string; query?: string; limit?: number },
    queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'> = this.pool,
  ): Promise<SendTargetRecord[]> {
    const rows = await this.listConversationTargets({
      accountIds: [input.accountId],
      currentAccountOnly: true,
      chatTypes: SEND_CHAT_TYPES,
      ...(input.query?.trim() ? { query: input.query } : {}),
      limit: input.limit ?? 20,
    }, queryable);
    return rows.map((row, index) => ({
      no: index + 1,
      chatType: row.chatType as SendChatType,
      chatId: row.chatId,
      title: row.conversationTitle,
      members: row.members.map((member) => member.displayName).filter((name): name is string => Boolean(name)).slice(0, 5),
      memberCount: row.members.length,
    }));
  }

  /** The conversation if it exists, is not the local room and has a writable chat type; otherwise null. */
  async getSendTarget(
    accountId: string, chatType: string, chatId: string,
    queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'> = this.pool,
  ): Promise<{ accountId: string; chatType: SendChatType; chatId: string } | null> {
    if (!(SEND_CHAT_TYPES as readonly string[]).includes(chatType) || chatId === '__local_agent_room__') return null;
    const result = await queryable.query<{ chat_type: SendChatType }>(
      'SELECT chat_type FROM conversations WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3',
      [accountId, chatType, chatId]);
    const row = result.rows[0];
    return row ? { accountId, chatType: row.chat_type, chatId } : null;
  }

  /**
   * Agent send only: the existing conversation (as getSendTarget) or, for a direct chat id that is a user MID without a row, a new
   * direct target. The MID must be a FRIEND contact of the account (native_status 1) or a member of a group or room of the account
   * (not the local Agent room). Refused (null): the own MID, a contact that LINE marks blocked (ContactStatus 2 FRIEND_BLOCKED,
   * 4 RECOMMEND_BLOCKED, 6 DELETED_BLOCKED, also when it shares a group) and every other MID (a stranger).
   * Group and room ids still need an existing row.
   */
  async getAgentSendTarget(
    accountId: string, chatType: string, chatId: string,
    queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'> = this.pool,
  ): Promise<{ accountId: string; chatType: SendChatType; chatId: string; newDirect: boolean } | null> {
    const existing = await this.getSendTarget(accountId, chatType, chatId, queryable);
    if (existing) return { ...existing, newDirect: false };
    if (chatType !== 'direct' || !/^u[0-9a-f]{32}$/.test(chatId)) return null;
    const known = await queryable.query<{ refused: boolean; friend: boolean; shared: boolean }>(
      `SELECT
         (EXISTS (SELECT 1 FROM line_accounts WHERE account_id = $1 AND own_mid = $2)
           OR EXISTS (SELECT 1 FROM line_contacts WHERE account_id = $1 AND mid = $2 AND native_status IN (2, 4, 6))) AS refused,
         EXISTS (SELECT 1 FROM line_contacts WHERE account_id = $1 AND mid = $2 AND native_status = 1) AS friend,
         EXISTS (SELECT 1 FROM conversation_members
                  WHERE account_id = $1 AND member_id = $2 AND chat_type IN ('group', 'room') AND chat_id <> '__local_agent_room__') AS shared`,
      [accountId, chatId]);
    const row = known.rows[0];
    if (!row || row.refused || !(row.friend || row.shared)) return null;
    return { accountId, chatType: 'direct', chatId, newDirect: true };
  }

  /**
   * The relation that the local contact row gives for one MID (see `contactRelationOfNativeStatus`). Null when the row is missing, its
   * `native_status` is NULL or the stored number has no APK mapping: the caller reads the server then (APK `contact/c.java:3110-3139`).
   */
  async getContactRelation(accountId: string, mid: string): Promise<ContactRelation | null> {
    const result = await this.pool.query<{ native_status: number | null }>(
      'SELECT native_status FROM line_contacts WHERE account_id = $1 AND mid = $2', [accountId, mid]);
    return contactRelationOfNativeStatus(result.rows[0]?.native_status);
  }

  /** Stores the relation of a server read in `line_contacts.native_status` (the `ContactStatus` number). Names and picture stay as they are. */
  async storeContactRelation(accountId: string, mid: string, relation: ContactRelation): Promise<void> {
    await upsertLineContacts(this.pool, accountId, [{ mid, displayName: null, nativeStatus: nativeStatusOfContactRelation(relation) }]);
  }

  /** `conversations.can_add_member_as_friend` of one chat: null when the chat row is missing or the flag was never stored. */
  async getChatCanAddMemberAsFriend(accountId: string, chatType: string, chatId: string): Promise<boolean | null> {
    const result = await this.pool.query<{ can_add_member_as_friend: boolean | null }>(
      'SELECT can_add_member_as_friend FROM conversations WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3', [accountId, chatType, chatId]);
    return result.rows[0]?.can_add_member_as_friend ?? null;
  }

  /** Creates the direct conversation row of a first successful Agent send; an existing row is kept. Throws when no row exists afterwards. */
  async ensureDirectConversation(
    accountId: string, chatId: string,
    queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'> = this.pool,
  ): Promise<void> {
    await queryable.query(
      `INSERT INTO conversations(account_id, chat_type, chat_id, title, unread_count, native_metadata)
       VALUES ($1, 'direct', $2, '', 0, '{"midType":null,"parentChatId":null,"communityId":null}'::jsonb)
       ON CONFLICT (account_id, chat_type, chat_id) DO NOTHING`,
      [accountId, chatId]);
    const check = await queryable.query(
      "SELECT 1 FROM conversations WHERE account_id = $1 AND chat_type = 'direct' AND chat_id = $2", [accountId, chatId]);
    if (check.rows.length === 0) throw new Error('direct conversation row missing after insert');
  }

  /**
   * The newest messages of one chat that are at or before `beforeOccurredAt` and at most `windowMinutes` older, oldest first.
   * Recalled, source-deleted and event rows are left out. The message `excludeMessageId` is left out.
   */
  async listRecentChatMessages(input: { accountId: string; chatType: string; chatId: string; beforeOccurredAt: string;
    excludeMessageId: string; windowMinutes?: number; limit?: number }): Promise<RecentChatMessage[]> {
    const result = await this.pool.query<{ message_id: string; sender_id: string; sender: string; kind: string; text_content: string | null; occurred_at: Date }>(
      `SELECT m.message_id,m.sender_id,COALESCE(NULLIF(c.nickname,''),NULLIF(c.display_name,''),'') AS sender,m.kind,m.text_content,m.occurred_at
       FROM messages m LEFT JOIN line_contacts c ON c.account_id=m.account_id AND c.mid=m.sender_id
       WHERE m.account_id=$1 AND m.chat_type=$2 AND m.chat_id=$3 AND m.message_id<>$4 AND m.kind<>'event'
         AND m.recalled_at IS NULL AND COALESCE(${AGENT_MASKED_SQL}, false) = false
         AND m.occurred_at <= $5::timestamptz AND m.occurred_at >= $5::timestamptz - make_interval(mins => $6::int)
       ORDER BY m.occurred_at DESC,m.message_id DESC LIMIT $7`,
      [input.accountId, input.chatType, input.chatId, input.excludeMessageId, input.beforeOccurredAt,
        Math.max(1, Math.min(60, Math.trunc(input.windowMinutes ?? 10))), Math.max(1, Math.min(50, Math.trunc(input.limit ?? 8)))]);
    return result.rows.reverse().map((row) => ({ messageId: row.message_id, senderId: row.sender_id, senderDisplayName: row.sender.trim(),
      kind: row.kind, text: row.text_content, occurredAt: row.occurred_at.toISOString() }));
  }

  /** Display name (nickname, then display name) of each given contact MID; an unknown or unnamed MID is absent from the map. */
  async getContactDisplayNames(accountId: string, mids: readonly string[]): Promise<Map<string, string>> {
    if (mids.length === 0) return new Map();
    const result = await this.pool.query<{ mid: string; name: string }>(
      `SELECT mid,COALESCE(NULLIF(nickname,''),NULLIF(display_name,''),'') AS name FROM line_contacts WHERE account_id=$1 AND mid=ANY($2::text[])`,
      [accountId, [...mids]]);
    return new Map(result.rows.filter((row) => row.name.trim()).map((row) => [row.mid, row.name.trim()]));
  }

  /** The archived message to forward. `masked` is true for recalled and source-deleted messages (text is then null). */
  async resolveSendSourceMessage(
    input: { accountId: string; chatType: string; chatId: string; messageId: string },
    queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'> = this.pool,
  ): Promise<SendSourceMessage | null> {
    const message = await queryable.query<{ kind: string; text: string | null; masked: boolean }>(
      `SELECT m.kind, ${AGENT_VISIBLE_TEXT_SQL} AS text, COALESCE(${AGENT_MASKED_SQL}, false) AS masked
       FROM messages m
       WHERE m.account_id = $1 AND m.chat_type = $2 AND m.chat_id = $3 AND m.message_id = $4`,
      [input.accountId, input.chatType, input.chatId, input.messageId]);
    const row = message.rows[0];
    if (!row) return null;
    if (row.masked) return { kind: row.kind, text: null, masked: true, attachments: [] };
    const attachments = await queryable.query<SendAttachmentRow>(
      `SELECT a.attachment_id, a.account_id, a.kind, a.name, a.status, a.relative_path, a.sha256, a.size_bytes
       FROM attachments a
       WHERE a.account_id = $1 AND a.chat_type = $2 AND a.chat_id = $3 AND a.message_id = $4
       ORDER BY a.created_at ASC, a.attachment_id ASC`,
      [input.accountId, input.chatType, input.chatId, input.messageId]);
    return { kind: row.kind, text: row.text, masked: false, attachments: attachments.rows.map(toSendAttachment) };
  }

  /** One stored attachment plus the masked flag of its message; null when unknown. */
  async getSendAttachment(
    attachmentId: string,
    queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'> = this.pool,
  ): Promise<(SendAttachment & { masked: boolean }) | null> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(attachmentId)) return null;
    const result = await queryable.query<SendAttachmentRow & { masked: boolean }>(
      `SELECT a.attachment_id, a.account_id, a.kind, a.name, a.status, a.relative_path, a.sha256, a.size_bytes, COALESCE(${AGENT_MASKED_SQL}, false) AS masked
       FROM attachments a
       JOIN messages m ON m.account_id = a.account_id AND m.chat_type = a.chat_type AND m.chat_id = a.chat_id AND m.message_id = a.message_id
       WHERE a.attachment_id = $1`,
      [attachmentId]);
    const row = result.rows[0];
    return row ? { ...toSendAttachment(row), masked: row.masked } : null;
  }

  /**
   * One attachment that an MCP principal may read: the owning message must pass the same account, conversation scope, local-room and
   * Agent lineage rules as every MCP message read (messageScopeWhereSql). Null when unknown or not visible, so a caller cannot tell which.
   */
  async getReadableMessageAttachment(
    input: { attachmentId: string; accountIds: readonly string[]; conversationScope?: ConversationKey; extraConversationScopes?: readonly Pick<ConversationKey, 'chatType' | 'chatId'>[] },
    queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'> = this.pool,
  ): Promise<{ attachmentId: string; accountId: string; name: string } | null> {
    if (input.accountIds.length === 0 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.attachmentId)) return null;
    const lineage = await expandAgentLineage(queryable, input.accountIds, input.conversationScope?.accountId);
    const result = await queryable.query<{ attachment_id: string; account_id: string; name: string }>(
      `SELECT a.attachment_id, a.account_id, ${ATTACHMENT_DISPLAY_NAME_SQL} AS name
       FROM attachments a
       JOIN messages m ON m.account_id = a.account_id AND m.chat_type = a.chat_type AND m.chat_id = a.chat_id AND m.message_id = a.message_id
       WHERE a.attachment_id = $1
         AND ${messageScopeWhereSql({ accountIds: '$2', scopeAccountIds: '$3', scopeChatType: '$4', scopeChatId: '$5', extraScopes: '$6', lineageOrder: '$7' })}`,
      [input.attachmentId, lineage.accountIds, ...messageScopeValues(lineage, input)]);
    const row = result.rows[0];
    return row ? { attachmentId: row.attachment_id, accountId: row.account_id, name: row.name } : null;
  }

  /** Appends one audit row. It never stores message text or a file name. */
  async recordLineSend(row: LineSendAuditRow, queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'> = this.pool): Promise<void> {
    await queryable.query(
      `INSERT INTO agent_line_sends (send_id, job_id, account_id, principal_id, chat_type, chat_id, item_index, item_kind, byte_size, status, error_code)
       VALUES (COALESCE($11::uuid, gen_random_uuid()),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (send_id) DO NOTHING`,
      [row.jobId, row.accountId, row.principalId, row.chatType, row.chatId, row.itemIndex, row.itemKind, row.byteSize, row.status, row.errorCode ?? null,
        row.sendId ?? null]);
  }

  /** Items of one job that reached LINE or may have (sent, unknown, failed); the 30-per-job cap counts these. */
  async countJobLineSends(jobId: string, queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'> = this.pool): Promise<number> {
    const result = await queryable.query<{ n: string }>(
      "SELECT count(*) AS n FROM agent_line_sends WHERE job_id = $1 AND status IN ('sent','unknown','failed')", [jobId]);
    return Number(result.rows[0]?.n ?? 0);
  }

  /**
   * Chats that have messages in the window, with counts, from the same row set queryTargetMessageRows returns for the same
   * scope and filters (messageScopeWhereSql, messageFilterWhereSql). Lineage accounts merge by (chatType, chatId) and the
   * highest-ranked account supplies the key and names, like listConversationTargets. Newest chat activity first.
   */
  async listActiveChats(
    input: {
      accountIds: readonly string[];
      conversationScope?: ConversationKey;
      extraConversationScopes?: readonly Pick<ConversationKey, 'chatType' | 'chatId'>[];
      chatType?: ConversationKey['chatType'];
      from: string;
      to?: string;
      limit: number;
      ownLineNamesOnly?: boolean;
    } & MessageFilterInput,
    queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'> = this.pool,
  ): Promise<{ chats: McpActiveChat[]; truncated: boolean }> {
    if (input.accountIds.length === 0) return { chats: [], truncated: false };
    const lineage = await expandAgentLineage(queryable, input.accountIds, input.conversationScope?.accountId);
    const names = nameFragments(input.ownLineNamesOnly === true);
    const limit = Math.max(1, Math.min(500, Math.trunc(input.limit)));
    const result = await queryable.query<{
      account_id: string;
      account_display_name: string | null;
      chat_type: ConversationKey['chatType'];
      chat_id: string;
      conversation_title: string | null;
      message_count: number;
      sender_count: number;
      last_message_at: Date;
    }>(
      `WITH visible AS (
         SELECT m.account_id, m.chat_type, m.chat_id, m.sender_id, m.occurred_at,
                NULLIF(la.display_name, '') AS account_display_name,
                ${names.title} AS conversation_title,
                array_position($9::text[], m.account_id) AS lineage_rank
         FROM messages m
         JOIN line_accounts la ON la.account_id = m.account_id
         LEFT JOIN conversations c
           ON c.account_id = m.account_id
          AND c.chat_type = m.chat_type
          AND c.chat_id = m.chat_id
         ${PEER_CONTACT_JOIN}
         WHERE ${messageScopeWhereSql({ accountIds: '$1', scopeAccountIds: '$5', scopeChatType: '$6', scopeChatId: '$7', extraScopes: '$8', lineageOrder: '$9' })}
           AND ${messageFilterWhereSql({ chatType: '$2', from: '$3', to: '$4', excludeChatIds: '$10', direction: '$11', kinds: '$12', excludeKinds: '$13' })}
       )
       SELECT (array_agg(account_id ORDER BY lineage_rank NULLS LAST, account_id))[1] AS account_id,
              (array_agg(account_display_name ORDER BY lineage_rank NULLS LAST, account_id))[1] AS account_display_name,
              chat_type,
              chat_id,
              (array_agg(conversation_title ORDER BY lineage_rank NULLS LAST, account_id))[1] AS conversation_title,
              count(*)::int AS message_count,
              count(DISTINCT sender_id)::int AS sender_count,
              max(occurred_at) AS last_message_at
       FROM visible
       GROUP BY chat_type, chat_id, CASE WHEN lineage_rank IS NULL THEN account_id END
       ORDER BY max(occurred_at) DESC, chat_type ASC, chat_id ASC, min(account_id) ASC
       LIMIT $14`,
      [
        lineage.accountIds,
        input.chatType ?? null,
        input.from,
        input.to ?? null,
        ...messageScopeValues(lineage, input),
        ...messageFilterValues(input),
        limit + 1,
      ],
    );
    const chats = result.rows.slice(0, limit).map((row) => ({
      accountId: row.account_id,
      accountDisplayName: row.account_display_name,
      chatType: row.chat_type,
      chatId: row.chat_id,
      conversationTitle: row.conversation_title,
      messageCount: row.message_count,
      senderCount: row.sender_count,
      lastMessageAt: row.last_message_at.toISOString(),
    }));
    return { chats, truncated: result.rows.length > limit };
  }

  async queryTargetMessages(
    input: {
      accountIds: readonly string[];
      /** When set, SQL restricts rows to exactly this conversation. */
      conversationScope?: ConversationKey;
      /** Further chats of the same account that stay visible next to conversationScope (linked folders). */
      extraConversationScopes?: readonly Pick<ConversationKey, 'chatType' | 'chatId'>[];
      target?: string;
      chatType?: ConversationKey['chatType'];
      chatId?: string;
      conversationTitle?: string;
      senderId?: string;
      senderName?: string;
      text?: string;
      from?: string;
      to?: string;
      limit?: number;
      /** Sort direction on (occurred_at, message_id); default newest first. */
      order?: 'asc' | 'desc';
      /** Keyset position: only rows strictly after this (occurredAt microsecond ISO, messageId) in `order` are returned. */
      after?: { occurredAt: string; messageId: string };
      /** Non-admin principals: sender and conversation names ignore the owner's local nicknames. */
      ownLineNamesOnly?: boolean;
    } & MessageFilterInput,
    queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'> = this.pool,
  ): Promise<McpMessageRecord[]> {
    return (await this.queryTargetMessagePage(input, queryable)).messages;
  }

  /** One keyset page: `messages` holds at most `limit` rows; `lastKey` is the cursor position when `hasMore`. */
  async queryTargetMessagePage(
    input: Parameters<MessageRepository['queryTargetMessages']>[0],
    queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'> = this.pool,
  ): Promise<{ messages: McpMessageRecord[]; hasMore: boolean; lastKey: { occurredAt: string; messageId: string } | null }> {
    const limit = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 50)));
    const rows = await this.queryTargetMessageRows({ ...input, limit: limit + 1 }, queryable);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    return { messages: page.map((row) => row.record), hasMore, lastKey: hasMore && last ? last.key : null };
  }

  private async queryTargetMessageRows(
    input: Parameters<MessageRepository['queryTargetMessages']>[0],
    queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>,
  ): Promise<Array<{ record: McpMessageRecord; key: { occurredAt: string; messageId: string } }>> {
    if (input.accountIds.length === 0) return [];
    const lineage = await expandAgentLineage(queryable, input.accountIds, input.conversationScope?.accountId);
    const names = nameFragments(input.ownLineNamesOnly === true);
    const limit = Math.max(1, Math.min(201, Math.trunc(input.limit ?? 50)));
    const ascending = input.order === 'asc';
    const afterTime = input.after?.occurredAt ?? null;
    const afterId = input.after?.messageId ?? null;
    const target = input.target?.trim() ? input.target.trim() : null;
    const chatType = input.chatType ?? null;
    const chatId = input.chatId?.trim() ? input.chatId.trim() : null;
    const conversationTitle = input.conversationTitle?.trim() ? input.conversationTitle.trim() : null;
    const senderId = input.senderId?.trim() ? input.senderId.trim() : null;
    const senderName = input.senderName?.trim() ? input.senderName.trim() : null;
    const text = input.text?.trim() ? input.text.trim() : null;
    const from = input.from ?? null;
    const to = input.to ?? null;

    const result = await queryable.query<{
      account_id: string;
      account_display_name: string | null;
      chat_type: ConversationKey['chatType'];
      chat_id: string;
      conversation_title: string | null;
      message_id: string;
      sender_id: string;
      sender_name: string | null;
      direction: 'inbound' | 'outbound';
      kind: McpMessageRecord['kind'];
      text_content: string | null;
      recalled: boolean;
      recalled_at: Date | null;
      occurred_at: Date;
      occurred_key: string;
      attachments: McpMessageRecord['attachments'];
    }>(
      `SELECT m.account_id,
              NULLIF(la.display_name, '') AS account_display_name,
              m.chat_type,
              m.chat_id,
              ${names.title} AS conversation_title,
              m.message_id,
              m.sender_id,
              ${names.sender} AS sender_name,
              ${MESSAGE_DIRECTION_SQL} AS direction,
              m.kind,
              COALESCE(${AGENT_MASKED_SQL}, false) AS recalled,
              -- recalled_at is the time the system first stored the recall (detection time), not a LINE server time; a row first stored already recalled has no time.
              CASE WHEN m.content->>'type' = 'unsent' THEN m.recalled_at
                   WHEN m.raw ? 'sourceDeleted' THEN (m.raw->'sourceDeleted'->>'detectedAt')::timestamptz
                   ELSE NULL END AS recalled_at,
              ${AGENT_TEXT_SQL} AS text_content,
              m.occurred_at,
              to_char(m.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_key,
              COALESCE(
                jsonb_agg(
                  jsonb_build_object(
                    'attachmentId', a.attachment_id,
                    'kind', a.kind,
                    'name', ${ATTACHMENT_DISPLAY_NAME_SQL},
                    'mimeType', a.mime_type,
                    'sizeBytes', a.size_bytes,
                    'status', a.status
                  ) ORDER BY a.created_at ASC, a.attachment_id ASC
                ) FILTER (WHERE a.attachment_id IS NOT NULL),
                '[]'::jsonb
              ) AS attachments
       FROM messages m
       JOIN line_accounts la ON la.account_id = m.account_id
       LEFT JOIN conversations c
         ON c.account_id = m.account_id
        AND c.chat_type = m.chat_type
        AND c.chat_id = m.chat_id
       LEFT JOIN conversation_members cm
         ON cm.account_id = m.account_id
        AND cm.chat_type = m.chat_type
        AND cm.chat_id = m.chat_id
        AND cm.member_id = m.sender_id
       ${SENDER_CONTACT_JOIN}
       ${PEER_CONTACT_JOIN}
       LEFT JOIN attachments a
         ON a.account_id = m.account_id
        AND a.chat_type = m.chat_type
        AND a.chat_id = m.chat_id
        AND a.message_id = m.message_id
       WHERE ${messageScopeWhereSql({ accountIds: '$1', scopeAccountIds: '$12', scopeChatType: '$13', scopeChatId: '$14', extraScopes: '$15', lineageOrder: '$16' })}
         AND ${messageFilterWhereSql({ chatType: '$2', from: '$9', to: '$10', excludeChatIds: '$19', direction: '$20', kinds: '$21', excludeKinds: '$22' })}
         AND ($3::text IS NULL OR m.chat_id = $3)
         AND ($4::text IS NULL OR position(lower($4) in lower(coalesce(${names.title}, ''))) > 0)
         AND ($5::text IS NULL OR m.sender_id = $5 OR ${eventRawHasIdSql('$5')})
         AND (
           $6::text IS NULL
           OR position(lower($6) in lower(coalesce(${names.sender}, ''))) > 0
           OR ${eventLineHasNameSql('$6')}
         )
         AND (
           $7::text IS NULL
           OR position(lower($7) in lower(coalesce(${names.title}, ''))) > 0
           OR lower(m.chat_id) = lower($7)
           OR lower(m.sender_id) = lower($7)
           OR ${eventRawHasIdSql('$7')}
           OR ${eventLineHasNameSql('$7')}
           OR position(lower($7) in lower(coalesce(cm.display_name, ''))) > 0
           OR (m.chat_type NOT IN ('community', 'thread')
             AND (position(lower($7) in lower(${names.nickname('sender_contact')})) > 0
               OR position(lower($7) in lower(coalesce(sender_contact.display_name, ''))) > 0))
           OR position(lower($7) in lower(${names.nickname('peer_contact')})) > 0
           OR position(lower($7) in lower(coalesce(peer_contact.display_name, ''))) > 0
           OR EXISTS (
             SELECT 1 FROM conversation_members cm_any
             LEFT JOIN line_contacts any_contact
               ON any_contact.account_id = cm_any.account_id
              AND cm_any.chat_type NOT IN ('community', 'thread')
              AND any_contact.mid = cm_any.member_id
             WHERE cm_any.account_id = m.account_id
               AND cm_any.chat_type = m.chat_type
               AND cm_any.chat_id = m.chat_id
               AND (
                 position(lower($7) in lower(coalesce(cm_any.display_name, ''))) > 0
                 OR position(lower($7) in lower(${names.nickname('any_contact')})) > 0
                 OR position(lower($7) in lower(coalesce(any_contact.display_name, ''))) > 0
                 OR lower(cm_any.member_id) = lower($7)
               )
           )
         )
         AND ($8::text IS NULL OR position(lower($8) in lower(coalesce(${AGENT_TEXT_SQL}, ''))) > 0)
         AND ($17::timestamptz IS NULL OR (m.occurred_at, m.message_id) ${ascending ? '>' : '<'} ($17::timestamptz, $18::text))
       GROUP BY m.account_id, m.chat_type, m.chat_id, m.message_id, m.sender_id, m.kind, m.content, m.text_content, m.occurred_at, m.raw, m.recalled_at, la.own_mid,
                ${NAME_RESOLUTION_GROUP_COLUMNS}
       ORDER BY m.occurred_at ${ascending ? 'ASC' : 'DESC'}, m.message_id ${ascending ? 'ASC' : 'DESC'}
       LIMIT $11`,
      [
        lineage.accountIds,
        chatType,
        chatId,
        conversationTitle,
        senderId,
        senderName,
        target,
        text,
        from,
        to,
        limit,
        ...messageScopeValues(lineage, input),
        afterTime,
        afterId,
        ...messageFilterValues(input),
      ],
    );

    return result.rows.map((row) => ({ key: { occurredAt: row.occurred_key, messageId: row.message_id }, record: {
      accountId: row.account_id,
      accountDisplayName: row.account_display_name,
      chatType: row.chat_type,
      chatId: row.chat_id,
      conversationTitle: row.conversation_title,
      messageId: row.message_id,
      senderId: row.sender_id,
      senderName: row.sender_name,
      direction: row.direction,
      kind: row.kind,
      text: row.text_content,
      recalled: row.recalled,
      recalledAt: row.recalled && row.recalled_at ? row.recalled_at.toISOString() : null,
      occurredAt: row.occurred_at.toISOString(),
      attachments: (row.attachments ?? []).map((att) => ({
        attachmentId: att.attachmentId,
        kind: att.kind,
        name: att.name ?? null,
        mimeType: att.mimeType ?? null,
        sizeBytes: att.sizeBytes === null || att.sizeBytes === undefined ? null : Number(att.sizeBytes),
        status: att.status,
      })),
    } }));
  }
}
