import { isTalkChatType, type ConversationKey, type TalkConversationKey } from '@line-agent/contracts';

/**
 * Return the same native route only for a Talk chat (direct, group, room). A community has no input box, folder settings or
 * job actions yet (C3), so it gives null.
 */
export function toWritableConversationKey(key: ConversationKey): TalkConversationKey | null {
  if (!isTalkChatType(key.chatType)) return null;
  return { accountId: key.accountId, chatType: key.chatType, chatId: key.chatId };
}
