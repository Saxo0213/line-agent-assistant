import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { createTestDatabase } from './test-database.js';
import { AccountRepository } from './account-repository.js';
import { AgentPermissionRepository } from './agent-permissions.js';
import { ChatNotesError, ChatNotesRepository } from './chat-notes-repository.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

database('chat work notes repository', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let notes: ChatNotesRepository;
  let folderId: string;
  beforeEach(async () => {
    ({ pool, close } = await createTestDatabase());
    const accountId = (await new AccountRepository(pool).reserveAccountSlot()).accountId;
    await pool.query(`INSERT INTO conversations (account_id, chat_type, chat_id, title) VALUES ($1, 'group', 'group-notes', 'Notes')`, [accountId]);
    folderId = (await new AgentPermissionRepository(pool).ensureChatFolder(accountId, 'group', 'group-notes', 'test')).folderId;
    notes = new ChatNotesRepository(pool);
  });
  afterEach(async () => { await close?.(); });

  it('starts at version 0, writes the next version and refuses a stale base version', async () => {
    expect(await notes.current(folderId)).toEqual({ text: '', version: 0, updatedAt: null, author: null });
    expect(await notes.write({ folderId, text: 'one', baseVersion: 0, author: 'agent' })).toEqual({ status: 'saved', version: 1 });
    expect(await notes.write({ folderId, text: 'two', baseVersion: 1, author: 'admin' })).toEqual({ status: 'saved', version: 2 });
    const stale = await notes.write({ folderId, text: 'three', baseVersion: 1, author: 'agent' });
    expect(stale).toMatchObject({ status: 'conflict', note: { text: 'two', version: 2, author: 'admin' } });
    expect((await notes.current(folderId)).version).toBe(2);
    expect((await notes.listVersions(folderId)).map((item) => [item.version, item.author])).toEqual([[2, 'admin'], [1, 'agent']]);
    expect(await notes.getVersion(folderId, 1)).toMatchObject({ text: 'one', author: 'agent' });
    // An empty text is a version: the note is cleared.
    expect(await notes.write({ folderId, text: '', baseVersion: 2, author: 'admin' })).toEqual({ status: 'saved', version: 3 });
    expect((await notes.current(folderId)).text).toBe('');
  });

  it('lets only one of two writers with the same base version win', async () => {
    const results = await Promise.all([
      notes.write({ folderId, text: 'a', baseVersion: 0, author: 'agent' }),
      notes.write({ folderId, text: 'b', baseVersion: 0, author: 'admin' }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['conflict', 'saved']);
    expect((await notes.current(folderId)).version).toBe(1);
  });

  it('refuses a note over 8 KB in UTF-8 bytes', async () => {
    await expect(notes.write({ folderId, text: '字'.repeat(2731), baseVersion: 0, author: 'agent' })).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await expect(notes.write({ folderId, text: '字'.repeat(2730), baseVersion: 0, author: 'agent' })).resolves.toMatchObject({ status: 'saved' });
  });

  it('refuses a folder that does not exist', async () => {
    await expect(notes.write({ folderId: '00000000-0000-4000-8000-000000000000', text: 'x', baseVersion: 0, author: 'agent' }))
      .rejects.toBeInstanceOf(ChatNotesError);
  });

  it('keeps the newest 50 versions, and a stored version row cannot be updated', async () => {
    for (let version = 0; version < 52; version += 1) {
      await notes.write({ folderId, text: `v${version + 1}`, baseVersion: version, author: 'agent' });
    }
    const versions = await notes.listVersions(folderId);
    expect(versions).toHaveLength(50);
    expect(versions[0]?.version).toBe(52);
    expect(versions.at(-1)?.version).toBe(3);
    expect(await notes.getVersion(folderId, 2)).toBeNull();
    await expect(pool.query('UPDATE chat_notes_versions SET text = $2 WHERE folder_id = $1', [folderId, 'changed'])).rejects.toThrow(/cannot be updated/);
  });
});
