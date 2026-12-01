import { CHAT_NOTES_KEEP_VERSIONS, CHAT_NOTES_MAX_BYTES, type ChatNote, type ChatNotesAuthor, type ChatNotesVersionSummary, type ChatNotesVersionText } from '@line-agent/contracts';
import type { Pool } from 'pg';

export type ChatNotesErrorCode = 'TOO_LARGE' | 'NO_FOLDER';

export class ChatNotesError extends Error {
  constructor(public readonly code: ChatNotesErrorCode, message: string) {
    super(message);
    this.name = 'ChatNotesError';
  }
}

/** A write that named the current version is saved; a write that named an old version gives the current note and writes nothing. */
export type ChatNotesWriteResult = { status: 'saved'; version: number } | { status: 'conflict'; note: ChatNote };

interface VersionRow { version: number; text: string; author: ChatNotesAuthor; created_at: Date }

const EMPTY_NOTE: ChatNote = { text: '', version: 0, updatedAt: null, author: null };

/**
 * The versions of the work note of each chat folder (docs/design/chat-work-notes.md). A version row is never updated. The note of a
 * folder is its newest version; the repository keeps the newest CHAT_NOTES_KEEP_VERSIONS versions and deletes the older ones on a write.
 */
export class ChatNotesRepository {
  constructor(private readonly pool: Pool) {}

  /** The newest version of the folder, or version 0 with empty text when the folder has no note. */
  async current(folderId: string): Promise<ChatNote> {
    const row = (await this.pool.query<VersionRow>(
      'SELECT version, text, author, created_at FROM chat_notes_versions WHERE folder_id = $1 ORDER BY version DESC LIMIT 1', [folderId])).rows[0];
    return row ? toNote(row) : EMPTY_NOTE;
  }

  /**
   * Writes the next version when `baseVersion` is the current version. One transaction holds a row lock on the folder, so two writers
   * of one chat never both pass the check. An empty text is a valid version (the note is cleared).
   */
  async write(input: { folderId: string; text: string; baseVersion: number; author: ChatNotesAuthor; jobId?: string | null }): Promise<ChatNotesWriteResult> {
    if (Buffer.byteLength(input.text, 'utf8') > CHAT_NOTES_MAX_BYTES) {
      throw new ChatNotesError('TOO_LARGE', `The note is larger than ${CHAT_NOTES_MAX_BYTES / 1024} KB.`);
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query('SELECT 1 FROM chat_folders WHERE folder_id = $1 FOR UPDATE', [input.folderId]);
      if (locked.rowCount === 0) throw new ChatNotesError('NO_FOLDER', 'The chat has no folder.');
      const newest = (await client.query<VersionRow>(
        'SELECT version, text, author, created_at FROM chat_notes_versions WHERE folder_id = $1 ORDER BY version DESC LIMIT 1', [input.folderId])).rows[0];
      const currentVersion = newest?.version ?? 0;
      if (input.baseVersion !== currentVersion) {
        await client.query('COMMIT');
        return { status: 'conflict', note: newest ? toNote(newest) : EMPTY_NOTE };
      }
      const version = currentVersion + 1;
      await client.query(
        'INSERT INTO chat_notes_versions (folder_id, version, text, author, job_id) VALUES ($1, $2, $3, $4, $5)',
        [input.folderId, version, input.text, input.author, input.jobId ?? null]);
      await client.query('DELETE FROM chat_notes_versions WHERE folder_id = $1 AND version <= $2', [input.folderId, version - CHAT_NOTES_KEEP_VERSIONS]);
      await client.query('COMMIT');
      return { status: 'saved', version };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** The kept versions of the folder, newest first, without their text. */
  async listVersions(folderId: string): Promise<ChatNotesVersionSummary[]> {
    const rows = (await this.pool.query<{ version: number; author: ChatNotesAuthor; created_at: Date; bytes: number }>(
      `SELECT version, author, created_at, octet_length(text) AS bytes FROM chat_notes_versions
       WHERE folder_id = $1 ORDER BY version DESC LIMIT $2`, [folderId, CHAT_NOTES_KEEP_VERSIONS])).rows;
    return rows.map((row) => ({ version: row.version, createdAt: row.created_at.toISOString(), author: row.author, bytes: Number(row.bytes) }));
  }

  /** One kept version with its text, or null when the version does not exist or was pruned. */
  async getVersion(folderId: string, version: number): Promise<ChatNotesVersionText | null> {
    const row = (await this.pool.query<VersionRow>(
      'SELECT version, text, author, created_at FROM chat_notes_versions WHERE folder_id = $1 AND version = $2', [folderId, version])).rows[0];
    return row ? { version: row.version, text: row.text, createdAt: row.created_at.toISOString(), author: row.author } : null;
  }
}

function toNote(row: VersionRow): ChatNote {
  return { text: row.text, version: row.version, updatedAt: row.created_at.toISOString(), author: row.author };
}
