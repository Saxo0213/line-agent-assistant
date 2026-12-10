import { ArchiveInboundEnvelopeSchema, type ArchiveInboundEnvelope } from '@line-agent/contracts';
import { messageContent, safeRawMessage } from './normalizer.js';

type RecordValue = Record<string, unknown>;

export type SquareEventType = 'RECEIVE_MESSAGE' | 'SEND_MESSAGE' | 'NOTIFICATION_MESSAGE' | 'NOTIFICATION_THREAD_MESSAGE';
/** Counts only. They never hold message text, ids or names. */
export type SquareNormalizeCounts = { events: number; ignored: number; thread: number; duplicate: number; invalid: number };
export type SquareNormalizeResult = Readonly<{ envelopes: ArchiveInboundEnvelope[]; counts: SquareNormalizeCounts }>;

// LINE SquareEventType numbers. LINEJS keeps the number in a decoded event; a name is accepted too.
const EVENT_TYPES: ReadonlyMap<unknown, SquareEventType> = new Map<unknown, SquareEventType>([
  [0, 'RECEIVE_MESSAGE'], ['RECEIVE_MESSAGE', 'RECEIVE_MESSAGE'],
  [1, 'SEND_MESSAGE'], ['SEND_MESSAGE', 'SEND_MESSAGE'],
  [29, 'NOTIFICATION_MESSAGE'], ['NOTIFICATION_MESSAGE', 'NOTIFICATION_MESSAGE'],
  [54, 'NOTIFICATION_THREAD_MESSAGE'], ['NOTIFICATION_THREAD_MESSAGE', 'NOTIFICATION_THREAD_MESSAGE'],
]);
// The payload of event 54 is SquareEventNotificationThreadMessage { threadMid, chatMid, squareMessage, senderDisplayName, ... }.
const PAYLOAD_KEY: Readonly<Record<SquareEventType, string>> = {
  RECEIVE_MESSAGE: 'receiveMessage', SEND_MESSAGE: 'sendMessage', NOTIFICATION_MESSAGE: 'notificationMessage',
  NOTIFICATION_THREAD_MESSAGE: 'notificationThreadMessage',
};
const SENDER_NAME_MAX = 256;

function record(value: unknown): RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as RecordValue : {};
}
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
function idText(value: unknown): string | undefined {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return Number.isSafeInteger(value) ? String(value) : undefined;
  return nonEmptyString(value);
}
/** True for a thread message: a thread MID on the event, or thread info on the Square message. */
function isThreadMessage(body: RecordValue, squareMessage: RecordValue): boolean {
  if (nonEmptyString(body.threadMid) !== undefined) return true;
  const info = record(squareMessage.threadInfo);
  return nonEmptyString(info.chatThreadMid) !== undefined || info.threadRoot === true;
}

/**
 * Maps LINE Square events to archive envelopes. RECEIVE_MESSAGE, SEND_MESSAGE and NOTIFICATION_MESSAGE give a community envelope;
 * a thread marker on one of them skips the event. NOTIFICATION_THREAD_MESSAGE (event 54) gives a thread envelope: chatId is the
 * thread MID and parentChatId is the community chat. A message id seen twice in one call gives one envelope.
 * An envelope that fails its schema is dropped. The content fields come from the same code as a Talk message.
 */
export function normalizeSquareEvents(events: readonly unknown[], context: Readonly<{ accountId: string; source?: 'live' | 'history';
  /**
   * The own member MID (p...) of a community chat, or undefined when it is not known. LINE has no own marker on event 54 (the thrift
   * struct SquareEventNotificationThreadMessage has no such field and no send event for a thread), so a thread message is own when its
   * sender is the own member of the community chat that holds the thread.
   */
  ownMemberOf?: (communityChatId: string) => string | undefined }>): SquareNormalizeResult {
  const source = context.source ?? 'live';
  const counts: SquareNormalizeCounts = { events: events.length, ignored: 0, thread: 0, duplicate: 0, invalid: 0 };
  const byMessageId = new Map<string, { envelope: ArchiveInboundEnvelope; own: boolean }>();
  for (const eventValue of events) {
    const event = record(eventValue);
    const eventType = EVENT_TYPES.get(event.type);
    if (eventType === undefined) { counts.ignored += 1; continue; }
    try {
      const body = record(record(event.payload)[PAYLOAD_KEY[eventType]]);
      const squareMessage = record(body.squareMessage);
      const thread = eventType === 'NOTIFICATION_THREAD_MESSAGE';
      if (!thread && isThreadMessage(body, squareMessage)) { counts.thread += 1; continue; }
      const message = record(squareMessage.message);
      const messageId = idText(message.id);
      // A thread message: the thread MID is on the event (threadMid) or on the Square message (threadInfo.chatThreadMid);
      // the community chat is chatMid on the event or `message.to` (linejs SquareThreadMessage uses message.to as chatMid).
      const threadMid = thread ? nonEmptyString(body.threadMid) ?? nonEmptyString(record(squareMessage.threadInfo).chatThreadMid) : undefined;
      const parentChatId = thread ? nonEmptyString(body.chatMid) ?? nonEmptyString(message.to) : undefined;
      const chatId = thread ? threadMid : nonEmptyString(body.squareChatMid) ?? nonEmptyString(message.to);
      const senderId = nonEmptyString(message.from);
      const timestamp = Number(typeof message.createdTime === 'bigint' ? message.createdTime.toString() : message.createdTime ?? message.deliveredTime);
      if (messageId === undefined || chatId === undefined || senderId === undefined || !Number.isFinite(timestamp)
        || (thread && parentChatId === undefined)) {
        counts.invalid += 1; continue;
      }
      const content = messageContent(message, messageId);
      const own = eventType === 'SEND_MESSAGE'
        || (thread && parentChatId !== undefined && context.ownMemberOf?.(parentChatId) === senderId);
      const senderName = nonEmptyString(body.senderDisplayName)?.replaceAll('\0', '�').slice(0, SENDER_NAME_MAX);
      const rawMessage = content.isNativeContact
        ? content.rejectedContact ? { contentState: 'contact_rejected' } : {}
        : safeRawMessage(message);
      const candidate = {
        eventId: messageId, accountId: context.accountId, chatId, chatType: thread ? 'thread' : 'community', senderId, messageId,
        ...(thread ? { parentChatId } : {}),
        kind: content.kind, text: content.text, ...content.mentions, replyToMessageId: content.replyToMessageId,
        ingestion: { source, cursor: null }, occurredAt: new Date(timestamp).toISOString(),
        attachments: content.attachments, ...(content.contact ? { contact: content.contact } : {}),
        ...(senderName ? { senderName } : {}),
        raw: { message: rawMessage, square: { eventType, own } },
      };
      const parsed = ArchiveInboundEnvelopeSchema.safeParse(candidate);
      if (!parsed.success) { counts.invalid += 1; continue; }
      const existing = byMessageId.get(messageId);
      if (existing) {
        counts.duplicate += 1;
        // The own copy (SEND_MESSAGE, or a thread message of the own member) wins, so the stored row keeps the right direction.
        if (own && !existing.own) byMessageId.set(messageId, { envelope: parsed.data, own });
        continue;
      }
      byMessageId.set(messageId, { envelope: parsed.data, own });
    } catch {
      counts.invalid += 1;
    }
  }
  return { envelopes: [...byMessageId.values()].map((entry) => entry.envelope), counts };
}
