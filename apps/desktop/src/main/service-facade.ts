import type { IpcRequest, IpcResult, ConversationKey, WritableConversationKey, AppSnapshot, MessageContent, LineMediaTarget, StoredAttachmentPage, StoredAttachmentSenders,
  ChatResourceNote, ChatResourceAlbum, ChatResourcePhoto } from '@line-agent/contracts';
import type { SystemActivityResult, SystemErrorsResult } from '../desktop-protocol.js';
import type { AttachmentBlockReason, SticonRange } from '@line-agent/contracts';
import type { AlbumOpenResult } from './services/chat-resources.js';

export type TimelineMessage = {
  accountId: string; chatType: ConversationKey['chatType']; chatId: string; messageId: string; senderId: string;
  senderName: string; text: string | null; occurredAt: string; direction: 'inbound' | 'outbound';
  mentionRanges?: { start: number; end: number; userId: string }[] | undefined;
  sticonRanges?: SticonRange[] | undefined;
  kind: 'text' | 'image' | 'video' | 'audio' | 'file' | 'sticker' | 'contact' | 'event' | 'location' | 'rich';
  content?: MessageContent | null | undefined;
  postNotificationType?: 'note' | 'album' | null | undefined;
  sticker: { stickerId: string; animated: boolean; altText: string | null } | null;
  agentJobStatus?: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | null | undefined;
  agentJobId?: string | null | undefined;
  agentJobRevision?: string | null | undefined;
  senderAvatarAvailable?: boolean | undefined;
  replyToMessageId: string | null;
  replyTo: { messageId: string; senderId: string; senderName: string; direction: 'inbound' | 'outbound'; senderAvatarAvailable: boolean; preview: string; display?: import('@line-agent/contracts').GeneratedPreview | undefined } | null;
  deleted: boolean;
  /** True when LINE deleted the row at the source (raw.sourceDeleted); presented like a recall. */
  deletedAtSource?: boolean | undefined;
  /** Readers covering this own message (direct/group/room); only present when greater than 0. */
  readCount?: number | undefined;
  /** Reactions under the bubble (derived from the native row); only present when non-empty. */
  reactions?: Array<{ kind: 'NICE' | 'LOVE' | 'FUN' | 'AMAZING' | 'SAD' | 'OMG' | 'PAID'; productId?: string | undefined; emojiId?: string | undefined; count: number; reactorNames: string[]; own?: boolean | undefined }> | undefined;
  /** Display-only original from raw.recall.original; never written back to `content`. */
  recalledContent?: MessageContent | null | undefined;
  recalledKind?: TimelineMessage['kind'] | null | undefined;
  recalledText?: string | null | undefined;
  /** Set when the message was edited at LINE (edit marker or a stored earlier version); `versions` are the earlier texts, oldest first. */
  edited?: { editedAt: string | null; versions: Array<{ text: string; until: string }> } | null | undefined;
  attachments: { id: string; kind: 'image' | 'video' | 'audio' | 'file'; name: string; mimeType: string; sizeBytes: number; status: string; canRetryManually?: boolean | undefined; blockReason?: AttachmentBlockReason | undefined;
    /** Set for a not-ready image or video that has a preview file. The file itself is read by Main only. */
    previewKind?: 'original_preview' | 'thumbnail' | undefined;
    /** True when the attachment comes from the External Monitor (the official LINE app holds the original). */
    externalSource?: boolean | undefined }[];
};
export type MessagePage = { messages: TimelineMessage[]; olderCursor: string | null };
export type AttachmentState = { attachmentId: string; messageId: string; kind: TimelineMessage['attachments'][number]['kind'];
  name: string; mimeType: string; sizeBytes: number; status: string; canRetryManually: boolean; blockReason?: AttachmentBlockReason | null | undefined;
  previewKind?: 'original_preview' | 'thumbnail' | null | undefined };
export type FriendRow = { mid: string; name: string; avatarAvailable: boolean; hasConversation: boolean };
export type MessageReader = { mid: string; name: string; readAt: string };
export type WorkRecord = { id: string; title: string; status: 'todo' | 'doing' | 'waiting' | 'done'; key: ConversationKey; messageIds: string[]; attachmentIds: string[]; updatedAt: string };
export type DesktopServiceFacade = {
  dispatch(request: IpcRequest, signal?: AbortSignal): Promise<IpcResult>;
  openAttachment(attachmentId: string, senderId?: number): Promise<boolean>;
  openStoredAttachmentsFolder?(key: ConversationKey): Promise<boolean>;
  downloadAttachment(key: WritableConversationKey, attachmentId: string): Promise<boolean>;
  handleLineMedia?(target: LineMediaTarget, signal?: AbortSignal): Promise<Response>;
  listMessages(key: ConversationKey, cursor: string | null, limit: number, exactMessageId?: string): Promise<MessagePage>;
  listChatNotes(key: ConversationKey, cursor: string | null): Promise<{ notes: ChatResourceNote[]; nextCursor: string | null }>;
  getChatNote(key: ConversationKey, postId: string): Promise<ChatResourceNote>;
  listChatAlbums(key: ConversationKey, cursor: string | null, refresh?: boolean): Promise<{ albums: ChatResourceAlbum[]; nextCursor: string | null }>;
  listChatAlbumPhotos(key: ConversationKey, albumId: string, cursor: string | null, refresh?: boolean): Promise<{ photos: ChatResourcePhoto[]; nextCursor: string | null }>;
  downloadChatAlbumPhoto(key: ConversationKey, albumId: string, photoId: string, oid: string, prefix: string): Promise<{ albumId: string; photoId: string; sizeBytes: number }>;
  openChatAlbum(key: ConversationKey, albumId: string, signal?: AbortSignal): Promise<AlbumOpenResult>;
  openReadableChatAlbumFolder(key: ConversationKey, albumId: string, signal?: AbortSignal): Promise<import('./services/chat-resources.js').ReadableAlbumFolderResult>;
  listAttachmentStates(key: ConversationKey, attachmentIds: readonly string[]): Promise<AttachmentState[]>;
  listStoredAttachments?(key: ConversationKey, cursor: string | null, limit?: number, senderId?: string | null): Promise<StoredAttachmentPage>;
  listStoredAttachmentSenders?(key: ConversationKey): Promise<StoredAttachmentSenders>;
  listAgentStatuses(key: ConversationKey, messageIds: readonly string[]): Promise<Array<{ messageId: string; jobId: string; status: NonNullable<TimelineMessage['agentJobStatus']>; revision: string }>>;
  listAgentStatuses(key: ConversationKey, messageIds: readonly string[]): Promise<Array<{ messageId: string; jobId: string; status: NonNullable<TimelineMessage['agentJobStatus']>; revision: string }>>;
  listWorkRecords(): Promise<WorkRecord[]>;
  listFriends?(accountId: string): Promise<FriendRow[]>;
  listMessageReaders?(key: ConversationKey, messageId: string): Promise<{ readers: MessageReader[] }>;
  /** Members of a group or room with resolved names, for the @ mention list. */
  listConversationMembers?(key: ConversationKey): Promise<{ members: Array<{ mid: string; name: string }> }>;
  listSystemActivity?(): Promise<SystemActivityResult>;
  listSystemErrors?(): Promise<SystemErrorsResult>;
  controlState(): Promise<{ activeAccountId: string | null; epoch: number; pendingOutbound: number }>;
  /** `idle` is true when no Agent job is queued or running and no LINE send is queued or in flight; the automatic updater installs only then. `reason` names the first busy cause when `idle` is false. */
  isIdle?(): Promise<{ idle: boolean; reason: 'agent_jobs' | 'deliveries' | 'line_send' | null }>;
  shutdown(): Promise<void>;
};

const emptySnapshot: AppSnapshot = { control: { epoch: 0, activeAccountId: null, phase: 'idle', targetAccountId: null }, components: [
  { name: 'database', status: 'stopped', message: '資料庫尚未接入', lastSuccessAt: null, restartCount: 0 },
  { name: 'lineWorker', status: 'stopped', message: 'LINE 服務尚未接入', lastSuccessAt: null, restartCount: 0 },
], defaultProvider: 'claude', queueDepth: 0, accounts: [], conversations: [], jobs: [], providers: [
  { provider: 'codex', status: 'not_installed', detail: null }, { provider: 'claude', status: 'not_installed', detail: null },
] };

export function createDisconnectedFacade(reason = '服務尚未接入；請完成 PostgreSQL 與資料目錄設定。'): DesktopServiceFacade {
  const snapshot: AppSnapshot = { ...emptySnapshot, components: emptySnapshot.components.map((component) =>
    component.name === 'database' ? { ...component, status: 'degraded', message: reason } : component) };
  return {
    async dispatch(request) {
      if (request.type === 'getSnapshot') return { type: 'getSnapshot', requestId: request.requestId, ok: true, snapshot };
      if (request.type === 'searchMessages') return { type: 'searchMessages', requestId: request.requestId, ok: true, messages: [] };
      if (request.type === 'getJobEvents') return { type: 'getJobEvents', requestId: request.requestId, ok: true, events: [] };
      if (request.type === 'getAgentRoomJobEvents') return { type: 'getAgentRoomJobEvents', requestId: request.requestId, ok: true, events: [] };
      return { type: 'error', requestId: request.requestId, ok: false, code: 'NOT_CONNECTED', message: reason, retryable: false };
    },
    async listMessages() { return { messages: [], olderCursor: null }; },
    async listChatNotes() { return { notes: [], nextCursor: null }; },
    async getChatNote() { throw new Error(reason); },
    async listChatAlbums() { return { albums: [], nextCursor: null }; },
    async listChatAlbumPhotos() { return { photos: [], nextCursor: null }; },
    async downloadChatAlbumPhoto() { throw new Error(reason); },
    async openChatAlbum() { throw new Error(reason); },
    async openReadableChatAlbumFolder() { throw new Error(reason); },
    async listAttachmentStates() { return []; },
    async listStoredAttachments() { return { attachments: [], nextCursor: null }; },
    async listStoredAttachmentSenders() { return { senders: [] }; },
    async listAgentStatuses() { return []; },
    async openAttachment() { return false; },
    async downloadAttachment() { return false; },
    async listWorkRecords() { return []; },
    async listFriends() { return []; },
    async listMessageReaders() { return { readers: [] }; },
    async listConversationMembers() { return { members: [] }; },
    async controlState() { return { activeAccountId: null, epoch: 0, pendingOutbound: 0 }; },
    async shutdown() {},
  };
}
