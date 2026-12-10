import { WritableChatTypeSchema, type ConversationKey, type WritableConversationKey } from '@line-agent/contracts';

/**
 * Return the same native route only for a chat that the app can write to or act on: direct, group, room and community.
 * A thread has no input box, folder settings or job actions yet (C4), so it gives null.
 */
export function toWritableConversationKey(key: ConversationKey): WritableConversationKey | null {
  const chatType = WritableChatTypeSchema.safeParse(key.chatType);
  if (!chatType.success) return null;
  return { accountId: key.accountId, chatType: chatType.data, chatId: key.chatId };
}
