import { z } from 'zod';
import { ChatTypeSchema } from './account.js';
import { SCHEDULE_TOOL_NAMES } from './agent-schedule.js';
import { AGENT_TASK_TOOL_NAMES } from './agent-task-tools.js';
import { CHAT_DOWNLOAD_FOLDER_TOOL_NAMES } from './attachment-storage.js';
import { CHAT_NOTES_TOOL_NAMES, GET_CHAT_NOTES_TOOL_NAME } from './chat-work-notes.js';
import { TODO_LIST_TOOL_NAME, TODO_TOOL_NAMES } from './todos.js';
import { REPLY_PLAN_TOOL_NAMES } from './reply-plan.js';
import { AGENT_MEMORY_TOOL_NAMES } from './agent-memory.js';
import { AGENT_WORKER_TOOL_NAMES } from './agent-worker.js';
import { AGENT_MCP_EXTENSION_TOOL_NAMES } from './agent-extensions.js';
import { SendDetailSchema } from './diagnostics.js';
import { ACP_BOT_TOOL_NAMES } from './acp-bot.js';
import { EXTERNAL_SESSION_TOOL_NAMES, ExternalSessionInputSchema, FORWARD_TO_SESSION_TOOL_NAME } from './external-session.js';

export const McpToolNameSchema = z.enum([
  'list_targets',
  'query_target_messages',
  'query_target_messages_by_time',
  'list_active_chats',
  'list_chat_notes',
  'get_chat_note',
  'list_chat_albums',
  'get_chat_album',
]);
export const MCP_TOOL_NAMES = McpToolNameSchema.options;
export type McpToolName = z.infer<typeof McpToolNameSchema>;
export const MCP_TOOL_EFFECTS: Readonly<Record<McpToolName, 'read' | 'effect'>> = {
  list_targets: 'read',
  query_target_messages: 'read',
  query_target_messages_by_time: 'read',
  list_active_chats: 'read',
  list_chat_notes: 'read',
  get_chat_note: 'read',
  list_chat_albums: 'read',
  get_chat_album: 'read',
};

export const McpServerStatusSchema = z.strictObject({
  running: z.boolean(),
  endpoint: z.string().nullable(),
  host: z.literal('127.0.0.1'),
  port: z.number().int().min(0).max(65535).nullable(),
  inFlightRequests: z.number().int().nonnegative(),
  maxConcurrentRequests: z.number().int().positive(),
});
export type McpServerStatus = z.infer<typeof McpServerStatusSchema>;

export const McpLocalClientKindSchema = z.enum(['claude-desktop', 'codex']);
export const McpLocalClientStatusSchema = z.strictObject({
  client: McpLocalClientKindSchema,
  installed: z.boolean(),
  connected: z.boolean(),
});
export type McpLocalClientKind = z.infer<typeof McpLocalClientKindSchema>;
export type McpLocalClientStatus = z.infer<typeof McpLocalClientStatusSchema>;

export const McpTargetMemberSchema = z.strictObject({
  memberId: z.string().min(1),
  displayName: z.string().nullable(),
});
export type McpTargetMember = z.infer<typeof McpTargetMemberSchema>;

export const McpTargetSummarySchema = z.strictObject({
  accountId: z.string().min(1),
  accountDisplayName: z.string().nullable(),
  chatType: ChatTypeSchema,
  chatId: z.string().min(1),
  conversationTitle: z.string().nullable(),
  members: z.array(McpTargetMemberSchema),
  /** Present only on the administrator's (Primary Admin) direct chat with the Agent account. */
  role: z.literal('primary_admin').optional(),
});
export type McpTargetSummary = z.infer<typeof McpTargetSummarySchema>;

export const McpListedTargetSummarySchema = McpTargetSummarySchema.extend({
  no: z.number().int().positive(),
});
export type McpListedTargetSummary = z.infer<typeof McpListedTargetSummarySchema>;

export const McpMessageAttachmentSchema = z.strictObject({
  attachmentId: z.string().min(1),
  kind: z.enum(['image', 'video', 'audio', 'file']),
  name: z.string().nullable(),
  mimeType: z.string().nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  status: z.enum(['queued', 'downloading', 'ready', 'failed', 'expired']),
});
export type McpMessageAttachment = z.infer<typeof McpMessageAttachmentSchema>;

export const McpMessageKindSchema = z.enum(['text', 'image', 'video', 'audio', 'file', 'sticker', 'contact', 'event', 'location', 'rich']);
export const McpMessageDirectionSchema = z.enum(['inbound', 'outbound']);

export const McpMessageRecordSchema = z.strictObject({
  accountId: z.string().min(1),
  accountDisplayName: z.string().nullable(),
  chatType: ChatTypeSchema,
  chatId: z.string().min(1),
  conversationTitle: z.string().nullable(),
  messageId: z.string().min(1),
  senderId: z.string().min(1),
  senderName: z.string().nullable(),
  direction: McpMessageDirectionSchema,
  kind: McpMessageKindSchema,
  text: z.string().nullable(),
  recalled: z.boolean(),
  recalledAt: z.iso.datetime({ offset: true }).nullable(),
  occurredAt: z.iso.datetime({ offset: true }),
  attachments: z.array(McpMessageAttachmentSchema),
});
export type McpMessageRecord = z.infer<typeof McpMessageRecordSchema>;

/** Date-only MCP time bounds are full days in Taiwan time (Asia/Taipei, fixed UTC+08:00, no DST). */
const MCP_DATE_ONLY_UTC_OFFSET = '+08:00';

export function normalizeMcpTimeBound(value: string, bound: 'from' | 'to'): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const dayStart = Date.parse(`${trimmed}T00:00:00.000Z`);
    if (!Number.isFinite(dayStart) || new Date(dayStart).toISOString().slice(0, 10) !== trimmed) return null;
    const parsed = Date.parse(`${trimmed}T${bound === 'from' ? '00:00:00.000' : '23:59:59.999'}${MCP_DATE_ONLY_UTC_OFFSET}`);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  if (!z.iso.datetime({ offset: true }).safeParse(trimmed).success) {
    return null;
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

function hasTargetSelector(value: {
  target?: string | undefined;
  chatId?: string | undefined;
  conversationTitle?: string | undefined;
  senderId?: string | undefined;
  senderName?: string | undefined;
}): boolean {
  return Boolean(
    value.target?.trim() ||
      value.chatId?.trim() ||
      value.conversationTitle?.trim() ||
      value.senderId?.trim() ||
      value.senderName?.trim(),
  );
}

export const McpListTargetsInputSchema = z.strictObject({
  accountId: z.string().trim().min(1).optional(),
  chatType: ChatTypeSchema.optional(),
  query: z.string().trim().max(256).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type McpListTargetsInput = z.infer<typeof McpListTargetsInputSchema>;

export const MCP_MESSAGE_PAGE_MAX = 200;
const MCP_MESSAGE_CURSOR_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const MCP_MESSAGE_CURSOR_HASH_PATTERN = /^[0-9a-f]{16}$/;

export interface McpMessageCursor {
  /** Microsecond UTC `occurred_at` of the last returned message: `YYYY-MM-DDTHH:MM:SS.ffffffZ`. */
  occurredAt: string;
  messageId: string;
  /** Short hash of the query shape (tool, selectors, text, time range) the cursor was issued for. */
  queryHash: string;
}

export function encodeMcpMessageCursor(cursor: McpMessageCursor): string {
  return btoa(JSON.stringify({ t: cursor.occurredAt, i: cursor.messageId, h: cursor.queryHash })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Strict decode: any malformed, non-canonical or out-of-format cursor returns null. */
export function decodeMcpMessageCursor(value: string): McpMessageCursor | null {
  if (value.length < 1 || value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  let parsed: unknown;
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/');
    parsed = JSON.parse(atob(padded + '='.repeat((4 - (padded.length % 4)) % 4)));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== 3 || keys[0] !== 'h' || keys[1] !== 'i' || keys[2] !== 't') return null;
  const { t, i, h } = record;
  if (typeof t !== 'string' || typeof i !== 'string' || typeof h !== 'string') return null;
  if (!MCP_MESSAGE_CURSOR_TIME_PATTERN.test(t) || !MCP_MESSAGE_CURSOR_HASH_PATTERN.test(h) || i.length < 1 || i.length > 256) return null;
  const millis = Date.parse(`${t.slice(0, 23)}Z`);
  if (!Number.isFinite(millis) || new Date(millis).toISOString() !== `${t.slice(0, 23)}Z`) return null;
  const cursor = { occurredAt: t, messageId: i, queryHash: h };
  return encodeMcpMessageCursor(cursor) === value ? cursor : null;
}

const McpMessageCursorSchema = z.string().min(1).max(512).refine((value) => decodeMcpMessageCursor(value) !== null, { message: 'Invalid cursor.' });

export const McpMessagePageSchema = z.strictObject({
  returned: z.number().int().min(0).max(MCP_MESSAGE_PAGE_MAX),
  limit: z.number().int().min(1).max(MCP_MESSAGE_PAGE_MAX),
  hasMore: z.boolean(),
  nextCursor: z.string().min(1).max(512).nullable(),
});

const TargetSelectorBaseSchema = z.strictObject({
  accountId: z.string().trim().min(1).optional(),
  target: z.string().trim().min(1).max(256).optional(),
  chatType: ChatTypeSchema.optional(),
  chatId: z.string().trim().min(1).max(256).optional(),
  conversationTitle: z.string().trim().min(1).max(256).optional(),
  senderId: z.string().trim().min(1).max(256).optional(),
  senderName: z.string().trim().min(1).max(256).optional(),
  text: z.string().trim().max(512).optional(),
  /** Values above the page size are clamped to MCP_MESSAGE_PAGE_MAX instead of rejected; use cursor to read further. */
  limit: z.number().int().min(1).transform((value) => Math.min(value, MCP_MESSAGE_PAGE_MAX)).optional(),
  cursor: McpMessageCursorSchema.optional(),
});

export const McpQueryTargetMessagesInputSchema = TargetSelectorBaseSchema.superRefine((value, ctx) => {
  if (!hasTargetSelector(value)) {
    ctx.addIssue({
      code: 'custom',
      message: 'At least one target selector (target, chatId, conversationTitle, senderId, or senderName) is required.',
    });
  }
});
export type McpQueryTargetMessagesInput = z.infer<typeof McpQueryTargetMessagesInputSchema>;

/** Fields shared by query_target_messages_by_time and list_active_chats; the SQL for them is shared in the database package. */
const McpMessageFilterFields = {
  excludeChatIds: z.array(z.string().trim().min(1).max(256)).max(100).optional(),
  direction: McpMessageDirectionSchema.optional(),
  kinds: z.array(McpMessageKindSchema).min(1).max(10).optional(),
  excludeKinds: z.array(McpMessageKindSchema).min(1).max(10).optional(),
};

function addMessageFilterIssues(value: { kinds?: unknown; excludeKinds?: unknown }, ctx: z.RefinementCtx): void {
  if (value.kinds !== undefined && value.excludeKinds !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'kinds and excludeKinds cannot be used together.' });
  }
}

function addTimeRangeIssues(value: { from?: string | undefined; to?: string | undefined }, ctx: z.RefinementCtx): void {
  const normalizedFrom = value.from ? normalizeMcpTimeBound(value.from, 'from') : null;
  if (value.from && !normalizedFrom) {
    ctx.addIssue({
      code: 'custom',
      message: 'Invalid from timestamp; expected ISO-8601 datetime with offset or YYYY-MM-DD.',
    });
  }
  const normalizedTo = value.to ? normalizeMcpTimeBound(value.to, 'to') : null;
  if (value.to && !normalizedTo) {
    ctx.addIssue({
      code: 'custom',
      message: 'Invalid to timestamp; expected ISO-8601 datetime with offset or YYYY-MM-DD.',
    });
  }
  if (normalizedFrom && normalizedTo && Date.parse(normalizedFrom) > Date.parse(normalizedTo)) {
    ctx.addIssue({
      code: 'custom',
      message: 'Invalid time range: from must be less than or equal to to.',
    });
  }
}

export const McpQueryTargetMessagesByTimeInputSchema = TargetSelectorBaseSchema.extend({
  from: z.string().trim().min(1).max(64).optional(),
  to: z.string().trim().min(1).max(64).optional(),
  ...McpMessageFilterFields,
}).superRefine((value, ctx) => {
  if (!hasTargetSelector(value) && !value.from) {
    ctx.addIssue({
      code: 'custom',
      message: 'from is required when no target selector (target, chatId, conversationTitle, senderId, or senderName) is given.',
    });
  }
  if (!value.from && !value.to) {
    ctx.addIssue({
      code: 'custom',
      message: 'At least one time bound (from or to) is required for query_target_messages_by_time.',
    });
    return;
  }
  addTimeRangeIssues(value, ctx);
  addMessageFilterIssues(value, ctx);
});
export type McpQueryTargetMessagesByTimeInput = z.infer<typeof McpQueryTargetMessagesByTimeInputSchema>;

export const MCP_ACTIVE_CHATS_DEFAULT_LIMIT = 200;
export const MCP_ACTIVE_CHATS_MAX_LIMIT = 500;

export const McpListActiveChatsInputSchema = z.strictObject({
  from: z.string().trim().min(1).max(64),
  to: z.string().trim().min(1).max(64).optional(),
  accountId: z.string().trim().min(1).optional(),
  chatType: ChatTypeSchema.optional(),
  ...McpMessageFilterFields,
  /** Values above the maximum are clamped to MCP_ACTIVE_CHATS_MAX_LIMIT instead of rejected. */
  limit: z.number().int().min(1).transform((value) => Math.min(value, MCP_ACTIVE_CHATS_MAX_LIMIT)).optional(),
}).superRefine((value, ctx) => {
  addTimeRangeIssues(value, ctx);
  addMessageFilterIssues(value, ctx);
});
export type McpListActiveChatsInput = z.infer<typeof McpListActiveChatsInputSchema>;

export const McpActiveChatSchema = z.strictObject({
  accountId: z.string().min(1),
  accountDisplayName: z.string().nullable(),
  chatType: ChatTypeSchema,
  chatId: z.string().min(1),
  conversationTitle: z.string().nullable(),
  messageCount: z.number().int().positive(),
  senderCount: z.number().int().positive(),
  lastMessageAt: z.iso.datetime({ offset: true }),
});
export type McpActiveChat = z.infer<typeof McpActiveChatSchema>;

const McpResourceChatTypeSchema = z.enum(['direct', 'group', 'room']);
const ChatResourceSelectorSchema = z.strictObject({ accountId: z.string().trim().min(1).max(256), chatType: McpResourceChatTypeSchema, chatId: z.string().trim().min(1).max(256) });
export const McpChatResourceListInputSchema = ChatResourceSelectorSchema.extend({ limit: z.number().int().min(1).max(50).optional(), cursor: z.string().max(512).optional() });
export const McpChatResourceGetNoteInputSchema = ChatResourceSelectorSchema.extend({ noteId: z.string().trim().min(1).max(256) });
export const McpChatResourceGetAlbumInputSchema = ChatResourceSelectorSchema.extend({ albumId: z.string().trim().min(1).max(256) });

export const McpToolInputUnionSchema = z.discriminatedUnion('name', [
  z.strictObject({
    name: z.literal('list_targets'),
    arguments: McpListTargetsInputSchema.default({}),
  }),
  z.strictObject({
    name: z.literal('query_target_messages'),
    arguments: McpQueryTargetMessagesInputSchema,
  }),
  z.strictObject({
    name: z.literal('query_target_messages_by_time'),
    arguments: McpQueryTargetMessagesByTimeInputSchema,
  }),
  z.strictObject({
    name: z.literal('list_active_chats'),
    arguments: McpListActiveChatsInputSchema,
  }),
  z.strictObject({ name: z.literal('list_chat_notes'), arguments: McpChatResourceListInputSchema }),
  z.strictObject({ name: z.literal('get_chat_note'), arguments: McpChatResourceGetNoteInputSchema }),
  z.strictObject({ name: z.literal('list_chat_albums'), arguments: McpChatResourceListInputSchema }),
  z.strictObject({ name: z.literal('get_chat_album'), arguments: McpChatResourceGetAlbumInputSchema }),
]);
export type McpToolInputUnion = z.infer<typeof McpToolInputUnionSchema>;

const McpSavedAtSchema = z.iso.datetime({ offset: true }).nullable();
const McpArchivedNoteSummarySchema = z.strictObject({ noteId: z.string().min(1).max(256), savedAt: McpSavedAtSchema });
const McpArchivedNoteSchema = McpArchivedNoteSummarySchema.extend({ markdown: z.string().max(384 * 1024) });
const McpArchivedAlbumSchema = z.strictObject({
  albumId: z.string().min(1).max(256), chatId: z.string().min(1).max(256), title: z.string().max(20_000).nullable(),
  photoCount: z.number().int().min(0).max(100_000).nullable(), createTime: z.number().int().nonnegative().nullable(), updateTime: z.number().int().nonnegative().nullable(),
});
const McpArchivedAlbumPhotoSchema = z.strictObject({ photoId: z.string().min(1).max(256), shotTime: z.number().int().nonnegative().nullable(),
  width: z.number().int().nonnegative().nullable(), height: z.number().int().nonnegative().nullable(), available: z.boolean() });

export const McpToolOutputUnionSchema = z.discriminatedUnion('toolName', [
  z.strictObject({
    toolName: z.literal('list_targets'),
    targets: z.array(McpListedTargetSummarySchema),
  }),
  z.strictObject({
    toolName: z.literal('query_target_messages'),
    messages: z.array(McpMessageRecordSchema),
    hasMore: z.boolean(),
    nextCursor: z.string().min(1).max(512).nullable(),
    page: McpMessagePageSchema,
  }),
  z.strictObject({
    toolName: z.literal('query_target_messages_by_time'),
    messages: z.array(McpMessageRecordSchema),
    hasMore: z.boolean(),
    nextCursor: z.string().min(1).max(512).nullable(),
    page: McpMessagePageSchema,
    from: z.iso.datetime({ offset: true }).nullable(),
    to: z.iso.datetime({ offset: true }).nullable(),
  }),
  z.strictObject({
    toolName: z.literal('list_active_chats'),
    from: z.iso.datetime({ offset: true }),
    to: z.iso.datetime({ offset: true }).nullable(),
    chats: z.array(McpActiveChatSchema).max(MCP_ACTIVE_CHATS_MAX_LIMIT),
    truncated: z.boolean(),
  }),
  z.strictObject({ toolName: z.literal('list_chat_notes'), accountId: z.string(), chatType: McpResourceChatTypeSchema, chatId: z.string(), notes: z.array(McpArchivedNoteSummarySchema).max(50), nextCursor: z.string().max(512).nullable(), savedAt: McpSavedAtSchema }),
  z.strictObject({ toolName: z.literal('get_chat_note'), accountId: z.string(), chatType: McpResourceChatTypeSchema, chatId: z.string(), note: McpArchivedNoteSchema.nullable(), savedAt: McpSavedAtSchema }),
  z.strictObject({ toolName: z.literal('list_chat_albums'), accountId: z.string(), chatType: McpResourceChatTypeSchema, chatId: z.string(), albums: z.array(McpArchivedAlbumSchema).max(50), nextCursor: z.string().max(512).nullable(), savedAt: McpSavedAtSchema }),
  z.strictObject({ toolName: z.literal('get_chat_album'), accountId: z.string(), chatType: McpResourceChatTypeSchema, chatId: z.string(), album: McpArchivedAlbumSchema.nullable(), photos: z.array(McpArchivedAlbumPhotoSchema).max(50), savedAt: McpSavedAtSchema }),
]);
export type McpToolOutputUnion = z.infer<typeof McpToolOutputUnionSchema>;

/**
 * Internal-only tool: reads the shared Agent room conversation history. It is deliberately NOT part of
 * McpToolNameSchema / MCP_TOOL_NAMES, so an external token scope can never name it.
 */
export const AGENT_ROOM_HISTORY_TOOL_NAME = 'query_agent_room_history' as const;
export const LIST_SEND_TARGETS_TOOL_NAME = 'list_send_targets' as const;
export const SEND_TO_TARGET_TOOL_NAME = 'send_to_target' as const;
/** Internal-only tool: gives an Agent job a local copy of one message attachment. Never part of McpToolNameSchema. */
export const READ_MESSAGE_ATTACHMENT_TOOL_NAME = 'read_message_attachment' as const;
/**
 * The linejs MCP tools that an ACP bot token can be given (docs/architecture/acp-bots.md). The settings page and the `/權限` command offer
 * this one list. The two ACP registration tools are not in it.
 */
export const ACP_BOT_OFFERED_TOOL_NAMES: readonly string[] = [
  ...McpToolNameSchema.options, LIST_SEND_TARGETS_TOOL_NAME, SEND_TO_TARGET_TOOL_NAME, READ_MESSAGE_ATTACHMENT_TOOL_NAME,
  GET_CHAT_NOTES_TOOL_NAME, TODO_LIST_TOOL_NAME, ...SCHEDULE_TOOL_NAMES, ...EXTERNAL_SESSION_TOOL_NAMES,
];
/** Internal-only tool: returns the rules for a LINE chat summary (linejs-summary), with the chat rule of one chat when given. */
export const GET_SUMMARY_GUIDE_TOOL_NAME = 'get_summary_guide' as const;
/** Internal-only tool: replaces the editable summary rules or restores the default. Only a job of the Primary Admin (1:1 chat or Agent room). */
export const SET_SUMMARY_GUIDE_TOOL_NAME = 'set_summary_guide' as const;
/** Internal-only tool: reads the Agent rules of the chat of the job. Only a LINE job of the Primary Admin in a group or room. */
export const GET_CHAT_RULES_TOOL_NAME = 'get_chat_rules' as const;
/** Internal-only tool: changes the Agent rules of the chat of the job. Same principal as get_chat_rules. */
export const SET_CHAT_RULES_TOOL_NAME = 'set_chat_rules' as const;
/** Internal-only tool: gives a piece of work to the Codex CLI. Only the desktop operator, the Primary Admin and a task run. */
export const CODEX_ASSIST_TOOL_NAME = 'codex_assist' as const;
export const CODEX_ASSIST_LIMITS = { request: 8_000, files: 8, minMinutes: 1, maxMinutes: 30, defaultMinutes: 10 } as const;
export const CodexAssistToolInputSchema = z.strictObject({
  request: z.string().min(1).max(CODEX_ASSIST_LIMITS.request),
  workspaceFiles: z.array(z.string().min(1).max(1024)).max(CODEX_ASSIST_LIMITS.files).optional(),
  timeoutMinutes: z.number().int().min(CODEX_ASSIST_LIMITS.minMinutes).max(CODEX_ASSIST_LIMITS.maxMinutes).optional(),
});
export type CodexAssistToolInput = z.infer<typeof CodexAssistToolInputSchema>;
/**
 * Internal-only tool: moves files in the writable folders of the job to the Recycle Bin. Files only, never a folder.
 * A job gets it only when it has at least one writable folder.
 */
export const DELETE_FILES_TOOL_NAME = 'delete_files' as const;
export const DELETE_FILES_LIMITS = { minPaths: 1, maxPaths: 20, pathLength: 1024 } as const;
export const DeleteFilesToolInputSchema = z.strictObject({
  paths: z.array(z.string().min(1).max(DELETE_FILES_LIMITS.pathLength)).min(DELETE_FILES_LIMITS.minPaths).max(DELETE_FILES_LIMITS.maxPaths),
});
export type DeleteFilesToolInput = z.infer<typeof DeleteFilesToolInputSchema>;
export const DELETE_FILE_RESULTS = ['deleted', 'outside_writable', 'protected', 'not_found', 'not_file', 'failed'] as const;
export type DeleteFileResult = (typeof DELETE_FILE_RESULTS)[number];
export interface DeleteFilesOutput {
  toolName: typeof DELETE_FILES_TOOL_NAME;
  /** One entry per requested path, in request order. */
  results: Array<{ path: string; result: DeleteFileResult }>;
  /** The number of paths with each result. */
  counts: Record<DeleteFileResult, number>;
}
/**
 * Internal-only tool: copies one stored attachment of the chat of the job into a writable folder of the job.
 * A job gets it only when it has at least one writable folder (the same gate as delete_files).
 */
export const SAVE_MESSAGE_ATTACHMENT_TOOL_NAME = 'save_message_attachment' as const;
export const SAVE_MESSAGE_ATTACHMENT_LIMITS = { attachmentIdLength: 64, pathLength: 1024 } as const;
export const SaveMessageAttachmentToolInputSchema = z.strictObject({
  attachmentId: z.string().min(1).max(SAVE_MESSAGE_ATTACHMENT_LIMITS.attachmentIdLength),
  /** The target file path. It includes the file name, so the file can get a new name. */
  path: z.string().min(1).max(SAVE_MESSAGE_ATTACHMENT_LIMITS.pathLength),
});
export type SaveMessageAttachmentToolInput = z.infer<typeof SaveMessageAttachmentToolInputSchema>;
export const SAVE_ATTACHMENT_RESULTS = ['saved', 'outside_writable', 'protected', 'exists', 'not_found', 'not_ready', 'failed'] as const;
export type SaveAttachmentResult = (typeof SAVE_ATTACHMENT_RESULTS)[number];
export interface SaveMessageAttachmentOutput {
  toolName: typeof SAVE_MESSAGE_ATTACHMENT_TOOL_NAME;
  attachmentId: string;
  path: string;
  result: SaveAttachmentResult;
}
export const McpInternalToolNameSchema = z.enum([
  ...McpToolNameSchema.options, CODEX_ASSIST_TOOL_NAME, DELETE_FILES_TOOL_NAME, SAVE_MESSAGE_ATTACHMENT_TOOL_NAME, AGENT_ROOM_HISTORY_TOOL_NAME, LIST_SEND_TARGETS_TOOL_NAME, SEND_TO_TARGET_TOOL_NAME, READ_MESSAGE_ATTACHMENT_TOOL_NAME,
  GET_SUMMARY_GUIDE_TOOL_NAME, SET_SUMMARY_GUIDE_TOOL_NAME, GET_CHAT_RULES_TOOL_NAME, SET_CHAT_RULES_TOOL_NAME, ...CHAT_NOTES_TOOL_NAMES, ...TODO_TOOL_NAMES, ...SCHEDULE_TOOL_NAMES, ...AGENT_TASK_TOOL_NAMES, ...CHAT_DOWNLOAD_FOLDER_TOOL_NAMES, ...EXTERNAL_SESSION_TOOL_NAMES, FORWARD_TO_SESSION_TOOL_NAME, ...REPLY_PLAN_TOOL_NAMES, ...AGENT_MEMORY_TOOL_NAMES, ...AGENT_WORKER_TOOL_NAMES, ...ACP_BOT_TOOL_NAMES, ...AGENT_MCP_EXTENSION_TOOL_NAMES,
]);
export type McpInternalToolName = z.infer<typeof McpInternalToolNameSchema>;

/**
 * The internal tools that have no effect outside the Agent job: they only read, or they change state of the job itself that a rerun of the job
 * replaces (reply_plan, reply_item_skip). Every other internal tool is an outside-effect tool (send, schedule, task, file delete, memory, skill,
 * Dialogue State, chat notes, chat rules, todo, session, Codex work). A new tool is an outside-effect tool until it is added here.
 * The restart rule of the Conversation runtime reads the difference (MCP_OUTSIDE_EFFECT_TOOL_NAMES): a job that called one of them is not rerun.
 */
export const MCP_READ_ONLY_INTERNAL_TOOL_NAMES: readonly McpInternalToolName[] = [
  ...McpToolNameSchema.options, 'query_agent_room_history', 'list_send_targets', 'read_message_attachment', 'get_summary_guide', 'get_chat_rules',
  'get_chat_notes', 'todo_list', 'list_schedules', 'task_list', 'task_get', 'task_events', 'list_chat_download_folders', 'search_memory', 'search_skills',
  'wait_for_admin_reply', 'list_admin_replies', 'reply_plan', 'reply_item_skip', 'list_workers', 'get_acp_bot_registration', 'list_mcp_servers',
];
export const MCP_OUTSIDE_EFFECT_TOOL_NAMES: readonly McpInternalToolName[] =
  McpInternalToolNameSchema.options.filter((name) => !MCP_READ_ONLY_INTERNAL_TOOL_NAMES.includes(name));
/** The principal of an Agent room job or the local console UI; an admin-direct LINE job is also allowed while the room shares that chat. */
export const AGENT_ROOM_HISTORY_PRINCIPAL_ID = 'internal:ui';

export const AGENT_ROOM_HISTORY_PROMPT_MAX_CHARS = 4_000;
export const AGENT_ROOM_HISTORY_REPLY_MAX_CHARS = 8_000;
export const AGENT_ROOM_HISTORY_PAGE_MAX_BYTES = 256 * 1024;
export const AGENT_ROOM_HISTORY_DEFAULT_LIMIT = 20;
export const AGENT_ROOM_HISTORY_MAX_LIMIT = 50;

const AGENT_ROOM_JOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Microsecond-precision UTC timestamp, exactly as PostgreSQL stores `created_at`; ms precision would break keyset paging. */
const AGENT_ROOM_CURSOR_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export interface AgentRoomHistoryCursor {
  /** `YYYY-MM-DDTHH:MM:SS.ffffffZ` */
  createdAt: string;
  jobId: string;
}

export function encodeAgentRoomHistoryCursor(cursor: AgentRoomHistoryCursor): string {
  return btoa(JSON.stringify({ t: cursor.createdAt, i: cursor.jobId })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Strict decode: any malformed, non-canonical or out-of-format cursor returns null. */
export function decodeAgentRoomHistoryCursor(value: string): AgentRoomHistoryCursor | null {
  if (value.length < 1 || value.length > 256 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  let parsed: unknown;
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/');
    parsed = JSON.parse(atob(padded + '='.repeat((4 - (padded.length % 4)) % 4)));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== 2 || keys[0] !== 'i' || keys[1] !== 't') return null;
  const { t, i } = record;
  if (typeof t !== 'string' || typeof i !== 'string') return null;
  if (!AGENT_ROOM_CURSOR_TIME_PATTERN.test(t) || !AGENT_ROOM_JOB_ID_PATTERN.test(i)) return null;
  const millis = Date.parse(`${t.slice(0, 23)}Z`);
  if (!Number.isFinite(millis) || new Date(millis).toISOString() !== `${t.slice(0, 23)}Z`) return null;
  const cursor = { createdAt: t, jobId: i };
  return encodeAgentRoomHistoryCursor(cursor) === value ? cursor : null;
}

export const AgentRoomHistoryProviderSchema = z.enum(['codex', 'claude', 'agy']);
export const AgentRoomHistoryStatusSchema = z.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted']);

export const McpAgentRoomHistoryInputSchema = z.strictObject({
  query: z.string().min(1).max(200).optional(),
  provider: AgentRoomHistoryProviderSchema.optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  cursor: z.string().min(1).max(256).optional(),
  limit: z.number().int().min(1).max(AGENT_ROOM_HISTORY_MAX_LIMIT).optional(),
}).superRefine((value, ctx) => {
  if (value.from && value.to && Date.parse(value.from) > Date.parse(value.to)) {
    ctx.addIssue({ code: 'custom', message: 'Invalid time range: from must be less than or equal to to.' });
  }
  if (value.cursor !== undefined && decodeAgentRoomHistoryCursor(value.cursor) === null) {
    ctx.addIssue({ code: 'custom', message: 'Invalid cursor.' });
  }
});
export type McpAgentRoomHistoryInput = z.infer<typeof McpAgentRoomHistoryInputSchema>;

export const McpAgentRoomHistoryOriginSchema = z.enum(["agent_room", "line_admin_direct"]);

export const McpAgentRoomHistoryItemSchema = z.strictObject({
  origin: McpAgentRoomHistoryOriginSchema,
  jobId: z.string().regex(AGENT_ROOM_JOB_ID_PATTERN),
  provider: AgentRoomHistoryProviderSchema,
  createdAt: z.iso.datetime({ offset: true }),
  status: AgentRoomHistoryStatusSchema,
  prompt: z.string(),
  reply: z.string().nullable(),
  promptTruncated: z.boolean(),
  replyTruncated: z.boolean(),
});
export type McpAgentRoomHistoryItem = z.infer<typeof McpAgentRoomHistoryItemSchema>;

export const McpAgentRoomHistoryPageSchema = z.strictObject({
  items: z.array(McpAgentRoomHistoryItemSchema).max(AGENT_ROOM_HISTORY_MAX_LIMIT),
  nextCursor: z.string().min(1).max(256).nullable(),
});
export type McpAgentRoomHistoryPage = z.infer<typeof McpAgentRoomHistoryPageSchema>;

export const McpAgentRoomHistoryOutputSchema = McpAgentRoomHistoryPageSchema.extend({
  toolName: z.literal(AGENT_ROOM_HISTORY_TOOL_NAME),
});
export type McpAgentRoomHistoryOutput = z.infer<typeof McpAgentRoomHistoryOutputSchema>;

/** Agent LINE send (internal-only tools; see docs/architecture/agent-line-send.md). */
export const SEND_ITEMS_MAX = 10;
export const SEND_TEXT_MAX_CHARS = 5_000;
export const SEND_ITEMS_PER_JOB_MAX = 30;
export const SEND_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const SEND_FILE_MAX_BYTES = 100 * 1024 * 1024;

export const SendChatTypeSchema = z.enum(['direct', 'group', 'room', 'community']);
export type SendChatType = z.infer<typeof SendChatTypeSchema>;

export const SendErrorCodeSchema = z.enum([
  'send_not_permitted', 'send_target_invalid', 'send_line_unavailable',
  'send_source_unavailable', 'send_kind_unsupported', 'send_attachment_unavailable', 'send_file_invalid',
  'send_too_large', 'send_media_unsupported_chat', 'send_limit_exceeded',
  'send_failed', 'send_unknown',
  /** A direct user MID without a chat that is not a friend of the Agent account (also a group or room member, a blocked contact and the own MID). */
  'not_friend',
]);
export const SEND_ERROR_CODES = SendErrorCodeSchema.options;
export type SendErrorCode = z.infer<typeof SendErrorCodeSchema>;

export const McpListSendTargetsInputSchema = z.strictObject({ query: z.string().min(1).max(100) });
export type McpListSendTargetsInput = z.infer<typeof McpListSendTargetsInputSchema>;

export const McpSendTargetSchema = z.strictObject({
  no: z.number().int().positive(),
  chatType: SendChatTypeSchema,
  chatId: z.string().min(1),
  title: z.string().nullable(),
  members: z.array(z.string()).max(5),
  memberCount: z.number().int().nonnegative(),
  /** Present only on the administrator's (Primary Admin) direct chat with the Agent account. */
  role: z.literal('primary_admin').optional(),
});
export type McpSendTarget = z.infer<typeof McpSendTargetSchema>;

export const McpListSendTargetsOutputSchema = z.strictObject({
  /** Bound Agent account used by every returned chat; null when this principal cannot send with that account. Optional for compatibility with older servers. */
  accountId: z.string().min(1).nullable().optional(),
  targets: z.array(McpSendTargetSchema).max(20),
});
export type McpListSendTargetsOutput = z.infer<typeof McpListSendTargetsOutputSchema>;

export const McpSendItemSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: z.string().min(1).max(SEND_TEXT_MAX_CHARS) }),
  z.strictObject({
    type: z.literal('message'),
    accountId: z.string().min(1),
    chatType: ChatTypeSchema,
    chatId: z.string().min(1),
    messageId: z.string().min(1),
  }),
  z.strictObject({ type: z.literal('attachment'), attachmentId: z.string().min(1) }),
  z.strictObject({ type: z.literal('file'), path: z.string().min(1).max(1024) }),
]);
export type McpSendItem = z.infer<typeof McpSendItemSchema>;

export const McpSendToTargetInputSchema = z.strictObject({
  chatType: SendChatTypeSchema,
  chatId: z.string().min(1),
  items: z.array(McpSendItemSchema).min(1).max(SEND_ITEMS_MAX),
  /** External MCP clients only; valid only for the direct chat of the Primary Admin (docs/design/external-session-reply.md). */
  session: ExternalSessionInputSchema.optional(),
});
export type McpSendToTargetInput = z.infer<typeof McpSendToTargetInputSchema>;

export const McpSendResultSchema = z.strictObject({
  index: z.number().int().nonnegative(),
  status: z.enum(['sent', 'failed', 'unknown', 'skipped']),
  code: SendErrorCodeSchema.optional(),
  /** Real cause of a failed or unknown item (worker code, upload stage, error class, number, gateway code). Bounded and secret-free. */
  detail: SendDetailSchema.optional(),
  /** Instruction for the Agent. Present for `not_friend` only. */
  message: z.string().min(1).max(300).optional(),
});
export type McpSendResult = z.infer<typeof McpSendResultSchema>;

export const McpSendToTargetOutputSchema = z.strictObject({
  results: z.array(McpSendResultSchema).min(1).max(SEND_ITEMS_MAX),
});
export type McpSendToTargetOutput = z.infer<typeof McpSendToTargetOutputSchema>;

export const McpReadMessageAttachmentInputSchema = z.strictObject({ attachmentId: z.string().min(1).max(128) });
export type McpReadMessageAttachmentInput = z.infer<typeof McpReadMessageAttachmentInputSchema>;

export const McpReadMessageAttachmentOutputSchema = z.strictObject({
  attachmentId: z.string().min(1),
  name: z.string().nullable(),
  kind: McpMessageAttachmentSchema.shape.kind,
  mimeType: z.string().nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  status: McpMessageAttachmentSchema.shape.status,
  /** True when a verified local copy exists at absolutePath. */
  available: z.boolean(),
  /** Path of the copy relative to the job workspace, with forward slashes. */
  relativePath: z.string().min(1).nullable(),
  absolutePath: z.string().min(1).nullable(),
  /** Short English reason when available is false. */
  reason: z.string().min(1).max(500).nullable(),
});
export type McpReadMessageAttachmentOutput = z.infer<typeof McpReadMessageAttachmentOutputSchema>;
