import {
  McpToolOutputUnionSchema,
  type ConversationKey,
  type McpToolInputUnion,
  type McpToolOutputUnion,
} from '@line-agent/contracts';
import { McpDomainError } from '@line-agent/database';
import type { McpServiceOptions } from '../options.js';
import { isPlainObject } from './shared.js';

export const MAX_CHAT_RESOURCE_RESPONSE_BYTES = 512 * 1024;

function safeArchiveTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || value.length > 64) throw new Error('Archived resource timestamp is malformed.');
  return value;
}
function safeArchiveCursor(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length > 512) throw new Error('Archived resource cursor is malformed.');
  return value;
}
function safeAlbumMetadata(value: unknown, chatId: string): Record<string, unknown> {
  if (!isPlainObject(value) || typeof value.albumId !== 'string' || value.albumId.length > 256 || value.chatId !== chatId
    || (value.title !== null && (typeof value.title !== 'string' || Buffer.byteLength(value.title, 'utf8') > 20_000))
    || (value.photoCount !== null && (!Number.isInteger(value.photoCount) || Number(value.photoCount) < 0 || Number(value.photoCount) > 100_000))) {
    throw new Error('Archived Album is malformed.');
  }
  return { albumId: value.albumId, chatId, title: value.title, photoCount: value.photoCount,
    createTime: safeArchiveNumber(value.createTime), updateTime: safeArchiveNumber(value.updateTime) };
}
function safeArchiveNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Archived resource metadata is malformed.');
  return value;
}

/** Reads one archived chat resource. It makes no permission decision. */
export async function readChatResource(
  deps: Pick<McpServiceOptions, 'chatResources'>,
  key: ConversationKey,
  tool: McpToolInputUnion,
  signal?: AbortSignal,
): Promise<{ output: McpToolOutputUnion; resultCount: number }> {
  const args = tool.arguments as { accountId: string; chatType: ConversationKey['chatType']; chatId: string; limit?: number; cursor?: string; noteId?: string; albumId?: string };
  if (!deps.chatResources) throw new McpDomainError('RATE_LIMITED', 'Archived chat resources are unavailable.');
  const readArchive = async <T>(operation: Promise<T>): Promise<T> => {
    try { return await operation; }
    catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      throw new McpDomainError('INVALID_INPUT', 'Saved chat resources are unavailable or malformed.');
    }
  };
  let output: McpToolOutputUnion;
  if (tool.name === 'list_chat_notes') {
    const result = await readArchive(deps.chatResources.listNotes(key, (tool.arguments as Extract<McpToolInputUnion, { name: 'list_chat_notes' }>['arguments']).limit ?? 20,
      (tool.arguments as Extract<McpToolInputUnion, { name: 'list_chat_notes' }>['arguments']).cursor, signal));
    if (!Array.isArray(result.notes) || result.notes.length > 50 || result.notes.some((row) => !isPlainObject(row) || typeof row.noteId !== 'string' || row.noteId.length > 256)) throw new Error('Archived Note list is malformed.');
    output = McpToolOutputUnionSchema.parse({ toolName: tool.name, ...key, notes: result.notes.map((row) => ({ noteId: (row as Record<string, unknown>).noteId as string,
      savedAt: safeArchiveTimestamp((row as Record<string, unknown>).savedAt) })), nextCursor: safeArchiveCursor(result.nextCursor), savedAt: safeArchiveTimestamp(result.savedAt) });
  } else if (tool.name === 'get_chat_note') {
    const result = await readArchive(deps.chatResources.getNote(key, (tool.arguments as Extract<McpToolInputUnion, { name: 'get_chat_note' }>['arguments']).noteId, signal));
    const note = result.note;
    if (note !== null && (!isPlainObject(note) || note.noteId !== args.noteId || typeof note.markdown !== 'string' || Buffer.byteLength(note.markdown, 'utf8') > 384 * 1024)) throw new Error('Archived Note is malformed or oversized.');
    const noteRecord = note as Record<string, unknown> | null;
    output = McpToolOutputUnionSchema.parse({ toolName: tool.name, ...key, note: noteRecord === null ? null : { noteId: args.noteId, markdown: noteRecord.markdown,
      savedAt: safeArchiveTimestamp(noteRecord.savedAt) }, savedAt: safeArchiveTimestamp(result.savedAt) });
  } else if (tool.name === 'list_chat_albums') {
    const result = await readArchive(deps.chatResources.listAlbums(key, (tool.arguments as Extract<McpToolInputUnion, { name: 'list_chat_albums' }>['arguments']).limit ?? 20,
      (tool.arguments as Extract<McpToolInputUnion, { name: 'list_chat_albums' }>['arguments']).cursor, signal));
    if (!Array.isArray(result.albums) || result.albums.length > 50) throw new Error('Archived Album list is malformed.');
    output = McpToolOutputUnionSchema.parse({ toolName: tool.name, ...key, albums: result.albums.map((row) => safeAlbumMetadata(row, key.chatId)), nextCursor: safeArchiveCursor(result.nextCursor), savedAt: safeArchiveTimestamp(result.savedAt) });
  } else {
    const result = await readArchive(deps.chatResources.getAlbum(key, (tool.arguments as Extract<McpToolInputUnion, { name: 'get_chat_album' }>['arguments']).albumId, signal));
    const album = result.album === null ? null : safeAlbumMetadata(result.album, key.chatId);
    if (album && album.albumId !== (tool.arguments as Extract<McpToolInputUnion, { name: 'get_chat_album' }>['arguments']).albumId) throw new Error('Archived Album ID does not match.');
    if (!Array.isArray(result.photos) || result.photos.length > 50) throw new Error('Archived photo metadata is malformed.');
    const photos = result.photos.map((photo) => {
      if (!isPlainObject(photo) || typeof photo.photoId !== 'string' || photo.photoId.length > 256 || typeof photo.available !== 'boolean') throw new Error('Archived photo metadata is malformed.');
      const optionalInteger = (value: unknown): number | null => {
        if (value === null || value === undefined) return null;
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Archived photo metadata is malformed.');
        return value;
      };
      return { photoId: photo.photoId, shotTime: optionalInteger(photo.shotTime), width: optionalInteger(photo.width), height: optionalInteger(photo.height), available: photo.available };
    });
    output = McpToolOutputUnionSchema.parse({ toolName: tool.name, ...key, album, photos, savedAt: safeArchiveTimestamp(result.savedAt) });
  }
  if (signal?.aborted) throw signal.reason ?? new Error('MCP request cancelled.');
  if (Buffer.byteLength(JSON.stringify(output), 'utf8') > MAX_CHAT_RESOURCE_RESPONSE_BYTES) throw new Error('Archived resource response exceeds the bounded size.');
  const resultCount = output.toolName === 'list_chat_notes' ? output.notes.length
    : output.toolName === 'list_chat_albums' ? output.albums.length
      : output.toolName === 'get_chat_album' ? output.photos.length
        : output.toolName === 'get_chat_note' ? (output.note ? 1 : 0) : 0;
  return { output, resultCount };
}
