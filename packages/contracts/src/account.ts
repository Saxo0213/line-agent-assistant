import { z } from 'zod';

const IdSchema = z.string().min(1);

export const ChatTypeSchema = z.enum(['direct', 'group', 'room', 'community', 'thread']);
export type ChatType = z.infer<typeof ChatTypeSchema>;

/** Categories that the current LINE transport can address for operations. */
export const WritableChatTypeSchema = z.enum(['direct', 'group', 'room', 'community']);
export type WritableChatType = z.infer<typeof WritableChatTypeSchema>;
export function isWritableChatType(value: ChatType): value is WritableChatType {
  return WritableChatTypeSchema.safeParse(value).success;
}

/**
 * Chats that the Agent reply path can address: every writable chat and a community thread. A thread gets only the replies of its own
 * Agent job. No renderer IPC request, no manual send and no send_to_target uses this type: those keep WritableChatTypeSchema.
 */
export const ReplyChatTypeSchema = z.enum(['direct', 'group', 'room', 'community', 'thread']);
export type ReplyChatType = z.infer<typeof ReplyChatTypeSchema>;
export function isReplyChatType(value: ChatType): value is ReplyChatType {
  return ReplyChatTypeSchema.safeParse(value).success;
}

/** Backward-compatible names for archive/read callers. */
export const ArchiveChatTypeSchema = ChatTypeSchema;
export type ArchiveChatType = ChatType;

/** Native source relationships kept with an archived conversation. */
export const NativeConversationMetadataSchema = z.strictObject({
  midType: z.number().int().nonnegative().nullable(),
  parentChatId: z.string().max(256).nullable(),
  communityId: z.string().max(256).nullable(),
});
export type NativeConversationMetadata = z.infer<typeof NativeConversationMetadataSchema>;

export const ConversationKeySchema = z.strictObject({
  accountId: IdSchema,
  chatType: ChatTypeSchema,
  chatId: IdSchema,
});
export type ConversationKey = z.infer<typeof ConversationKeySchema>;

export const WritableConversationKeySchema = z.strictObject({
  accountId: IdSchema,
  chatType: WritableChatTypeSchema,
  chatId: IdSchema,
});
export type WritableConversationKey = z.infer<typeof WritableConversationKeySchema>;

/** The key of an Agent reply: a writable key or a thread key (chatId is the thread MID). Only the worker and delivery path use it. */
export const ReplyConversationKeySchema = z.strictObject({
  accountId: IdSchema,
  chatType: ReplyChatTypeSchema,
  chatId: IdSchema,
});
export type ReplyConversationKey = z.infer<typeof ReplyConversationKeySchema>;

/**
 * Talk conversations only (direct, group, room). IPC requests of Talk-only actions use this key, so a community key fails
 * the schema. C3 lifts it per action when the UI supports a community.
 */
export const TalkChatTypeSchema = z.enum(['direct', 'group', 'room']);
export type TalkChatType = z.infer<typeof TalkChatTypeSchema>;
/** True for direct, group and room. False for community and thread: the explicit Talk-only check. */
export function isTalkChatType(value: ChatType): value is TalkChatType {
  return value === 'direct' || value === 'group' || value === 'room';
}
export const TalkConversationKeySchema = z.strictObject({
  accountId: IdSchema,
  chatType: TalkChatTypeSchema,
  chatId: IdSchema,
});
export type TalkConversationKey = z.infer<typeof TalkConversationKeySchema>;

export const ArchiveConversationKeySchema = ConversationKeySchema;
export type ArchiveConversationKey = z.infer<typeof ArchiveConversationKeySchema>;

export const AccountModeSchema = z.enum(['ACTIVE_CONTROL', 'MONITOR_ONLY', 'PAUSED']);
export type AccountMode = z.infer<typeof AccountModeSchema>;

export const ControlEpochSchema = z.number().int().nonnegative();

/**
 * Which LINE protocol an account's worker speaks. DESKTOPWIN, DESKTOPMAC, ANDROIDSECONDARY and IOSIPAD are the linejs
 * devices (DESKTOPWIN is the default); CHROMEOS is the LINE Chrome extension (3.7.2) protocol port.
 * An absent value means DESKTOPWIN (see resolveLineTransport).
 */
export const LineTransportKindSchema = z.enum(['DESKTOPWIN', 'DESKTOPMAC', 'ANDROIDSECONDARY', 'IOSIPAD', 'CHROMEOS']);
export type LineTransportKind = z.infer<typeof LineTransportKindSchema>;
export const DEFAULT_LINE_TRANSPORT: LineTransportKind = 'DESKTOPWIN';
export function resolveLineTransport(value: LineTransportKind | undefined): LineTransportKind {
  return value ?? DEFAULT_LINE_TRANSPORT;
}
/** The linejs device kinds. Each one uses the linejs default requests of its own device. */
export const LINEJS_TRANSPORT_KINDS = ['DESKTOPWIN', 'DESKTOPMAC', 'ANDROIDSECONDARY', 'IOSIPAD'] as const;
export type LinejsTransportKind = (typeof LINEJS_TRANSPORT_KINDS)[number];
/** True when the kind is one of the four linejs devices. An absent value means DESKTOPWIN, so it is true. */
export function isLinejsTransport(value: LineTransportKind | undefined): value is LinejsTransportKind | undefined {
  return value !== 'CHROMEOS';
}
/** The only `application` string a CHROMEOS init may carry (the trailing tab is part of the value). */
export const CHROMEOS_APPLICATION = 'CHROMEOS\t3.7.2\tChrome_OS\t';

export const WorkerBindingSchema = z.strictObject({
  accountId: IdSchema,
  workerInstanceId: IdSchema,
  controlEpoch: ControlEpochSchema,
  transportOwnerId: IdSchema.optional(),
  transportGeneration: ControlEpochSchema.optional(),
  writeGrantVersion: ControlEpochSchema.optional(),
  lineTransport: LineTransportKindSchema.optional(),
});
export type WorkerBinding = z.infer<typeof WorkerBindingSchema>;

export const WorkerWriteAuthorizationSchema = z.strictObject({
  request: WorkerBindingSchema.merge(WritableConversationKeySchema),
  binding: WorkerBindingSchema.extend({ mode: AccountModeSchema }),
}).superRefine(({ request, binding }, context) => {
  if (request.accountId !== binding.accountId) context.addIssue({ code: 'custom', path: ['request', 'accountId'], message: 'Worker account binding mismatch' });
  if (request.workerInstanceId !== binding.workerInstanceId) context.addIssue({ code: 'custom', path: ['request', 'workerInstanceId'], message: 'Worker instance mismatch' });
  if (request.controlEpoch !== binding.controlEpoch) context.addIssue({ code: 'custom', path: ['request', 'controlEpoch'], message: 'Stale control epoch' });
  if (binding.mode !== 'ACTIVE_CONTROL') context.addIssue({ code: 'custom', path: ['binding', 'mode'], message: 'LINE write requires ACTIVE_CONTROL' });
});
export type WorkerWriteAuthorization = z.infer<typeof WorkerWriteAuthorizationSchema>;
