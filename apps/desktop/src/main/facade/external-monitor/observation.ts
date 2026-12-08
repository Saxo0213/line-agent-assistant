import { NativeAttachmentDescriptorSchema, NativeStickerMetadataSchema } from '@line-agent/contracts';
import type { ExternalObservation } from '@line-agent/database';
import type { ImportRow } from '../../services/js-external-reader/protocol.js';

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

export function importCursor(value: Record<string, unknown>): { createdTime: string; id: string } | null {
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
