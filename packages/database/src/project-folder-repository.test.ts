import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { createTestDatabase } from './test-database.js';
import { ProjectFolderRepository, type ProjectFolderKey } from './project-folder-repository.js';
import { AGENT_PERMISSION_IDS } from '@line-agent/contracts';
import { allPermissions, deriveToolPolicy } from './agent-permissions.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const KEY: ProjectFolderKey = { accountId: 'acc', chatType: 'group', chatId: 'g1' };
const OTHER: ProjectFolderKey = { accountId: 'acc', chatType: 'direct', chatId: 'admin' };
const FOLDER_COUNT = 8;

database('Project folder repository (real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let repo: ProjectFolderRepository;
  const audits = async () => (await pool.query<{ actor: string; detail: { action: string; path?: string; paths?: string[] } }>(
    "SELECT actor, detail FROM agent_permission_audit WHERE audit_kind = 'PROJECT_FOLDER' ORDER BY audit_id")).rows;

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    repo = new ProjectFolderRepository(pool);
    // The folders belong to the Agent role: only the account that holds the role now can read or write them.
    await pool.query("INSERT INTO line_accounts(account_id, product_role) VALUES ('acc', 'AGENT'), ('monitor', 'PRIMARY_ADMIN')");
  });
  afterAll(async () => { await close(); });

  it('binds read-only, lists, updates the mode in place and is idempotent', async () => {
    const created = await repo.bind(KEY, 'D:\\Company\\Projects', 'READ', 'mid-admin');
    expect(created).toMatchObject({ status: 'created', row: { path: 'D:\\Company\\Projects', mode: 'READ', createdBy: 'mid-admin' } });
    expect(await repo.bind(KEY, 'D:\\Company\\Projects', 'READ', 'mid-admin')).toMatchObject({ status: 'unchanged' });
    expect(await repo.bind(KEY, 'D:\\Company\\Projects', 'READ_WRITE', 'mid-admin')).toMatchObject({ status: 'updated', row: { mode: 'READ_WRITE' } });
    expect((await repo.list(KEY)).map((row) => [row.path, row.mode])).toEqual([['D:\\Company\\Projects', 'READ_WRITE']]);
    expect(await repo.list(OTHER)).toEqual([]);
  });

  it('keeps chats separate', async () => {
    for (let index = 2; index <= FOLDER_COUNT; index += 1) {
      expect((await repo.bind(KEY, `D:\\Company\\P${index}`, 'READ', 'mid-admin')).status).toBe('created');
    }
    expect(await repo.bind(KEY, 'D:\\Company\\P2', 'READ_WRITE', 'mid-admin')).toMatchObject({ status: 'updated' });
    expect((await repo.bind(OTHER, 'D:\\Company\\Extra', 'READ', 'mid-admin')).status).toBe('created');
    expect(await repo.list(KEY)).toHaveLength(FOLDER_COUNT);
  });

  it('unbinds one path, then every path of the chat', async () => {
    expect(await repo.unbind(KEY, 'D:\\Company\\P2', 'mid-admin')).toBe(true);
    expect(await repo.unbind(KEY, 'D:\\Company\\P2', 'mid-admin')).toBe(false);
    const removed = await repo.unbindAll(KEY, 'mid-admin');
    expect(removed).toHaveLength(FOLDER_COUNT - 1);
    expect(await repo.list(KEY)).toEqual([]);
    expect(await repo.unbindAll(KEY, 'mid-admin')).toEqual([]);
    expect((await repo.list(OTHER)).map((row) => row.path)).toEqual(['D:\\Company\\Extra']);
  });

  it('audits bind, update, unbind, unbind-all and skipped mounts', async () => {
    await repo.recordSkipped(OTHER, 'D:\\Company\\Extra', 'missing');
    const rows = await audits();
    const actions = rows.map((row) => row.detail.action);
    expect(actions.filter((action) => action === 'bind')).toHaveLength(FOLDER_COUNT + 1);
    expect(actions).toEqual(expect.arrayContaining(['update', 'unbind', 'unbind_all', 'skipped']));
    expect(rows.find((row) => row.detail.action === 'skipped')).toMatchObject({ actor: 'system:agent-job', detail: { path: 'D:\\Company\\Extra' } });
    expect(rows.find((row) => row.detail.action === 'unbind_all')?.detail.paths).toHaveLength(FOLDER_COUNT - 1);
    expect(rows.find((row) => row.detail.action === 'bind')?.actor).toBe('mid-admin');
  });

  it('rejects an unknown mode at the database level', async () => {
    await expect(pool.query(
      "INSERT INTO agent_project_folders (chat_type, chat_id, path, mode, created_by) VALUES ('group','g9','D:\\x','WRITE','a')")).rejects.toThrow();
  });

  it('keeps the folders after an Agent account replacement and hides them from a non-Agent account', async () => {
    const monitor = { ...OTHER, accountId: 'monitor' };
    expect(await repo.list(monitor)).toEqual([]);
    await expect(repo.bind(monitor, 'D:\\Company\\Monitor', 'READ', 'mid-admin')).rejects.toThrow();
    expect(await repo.unbindAll(monitor, 'mid-admin')).toEqual([]);
    await pool.query("INSERT INTO line_accounts(account_id) VALUES ('acc-next')");
    await pool.query("UPDATE line_accounts SET product_role = NULL WHERE account_id = 'acc'");
    await pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = 'acc-next'");
    expect(await repo.list(OTHER)).toEqual([]);
    expect((await repo.list({ ...OTHER, accountId: 'acc-next' })).map((row) => row.path)).toEqual(['D:\\Company\\Extra']);
  });
});

describe('project folder permissions', () => {
  it('registers both permissions with a DENY default and resolves the tool policy with no project folders', () => {
    expect(AGENT_PERMISSION_IDS).toEqual(expect.arrayContaining(['project_folder.read', 'project_folder.write']));
    expect(deriveToolPolicy({ principal: { kind: 'admin', userId: 'u' }, permissions: allPermissions('ALLOW') }).projectDirs).toEqual([]);
    expect(deriveToolPolicy({ principal: { kind: 'user', senderMid: 'u' }, permissions: allPermissions('DENY') }).projectDirs).toEqual([]);
  });
});
