import type { Pool } from 'pg';
import { currentRoleAccountSql } from './account-ref.js';
import { withBoundedTransaction, type BoundedTransactionClient } from './bounded-transaction.js';

export type ProjectFolderChatType = 'direct' | 'group' | 'room' | 'community';
export type ProjectFolderMode = 'READ' | 'READ_WRITE';
export interface ProjectFolderKey { accountId: string; chatType: ProjectFolderChatType; chatId: string }
export interface ProjectFolderRow extends ProjectFolderKey { path: string; mode: ProjectFolderMode; createdBy: string; createdAt: Date; updatedAt: Date }

export type ProjectFolderBindResult = { status: 'created' | 'updated' | 'unchanged'; row: ProjectFolderRow };

interface DbRow { chat_type: ProjectFolderChatType; chat_id: string; path: string; mode: ProjectFolderMode;
  created_by: string; created_at: Date; updated_at: Date }
const COLUMNS = 'chat_type, chat_id, path, mode, created_by, created_at, updated_at';
/** The row carries the account id of the key that read it. The stored row has no account id. */
const toRow = (row: DbRow, accountId: string): ProjectFolderRow => ({ accountId, chatType: row.chat_type, chatId: row.chat_id, path: row.path,
  mode: row.mode, createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at });

/** The audit action recorded in agent_permission_audit (audit_kind PROJECT_FOLDER). */
export type ProjectFolderAuditAction = 'bind' | 'update' | 'unbind' | 'unbind_all' | 'skipped';

async function audit(client: BoundedTransactionClient, key: ProjectFolderKey, actor: string, action: ProjectFolderAuditAction,
  detail: Record<string, unknown>): Promise<void> {
  // The chat columns require a USER subject; system actors (job start) keep the chat inside `detail`.
  const userActor = !actor.startsWith('system:');
  await client.query(
    `INSERT INTO agent_permission_audit (account_id, subject_kind, subject_mid, chat_type, chat_id, permission, new_version, actor, audit_kind, detail)
     VALUES ($1, $2, $3, $4, $5, 'project_folder', 1, $6, 'PROJECT_FOLDER', $7::jsonb)`,
    [key.accountId, userActor ? 'USER' : 'EVERYONE', userActor ? actor : null, userActor ? key.chatType : null, userActor ? key.chatId : null,
      actor, JSON.stringify({ action, chatType: key.chatType, chatId: key.chatId, ...detail })]);
}

/**
 * Durable /folder bindings (docs/architecture/project-folders.md). Every change is audited in the same transaction.
 * The folders of a chat belong to the Agent role (docs/design/agent-role-binding.md, migration 141): a row has the key
 * (chat_type, chat_id, path) and no account id. The account id of a key only passes the gate: a read or a write applies only when
 * that account holds the AGENT role now, so Primary Admin monitor traffic never uses a row. The audit rows keep the real account id.
 */
export class ProjectFolderRepository {
  constructor(private readonly pool: Pool) {}

  async list(key: ProjectFolderKey): Promise<ProjectFolderRow[]> {
    const result = await this.pool.query<DbRow>(
      `SELECT ${COLUMNS} FROM agent_project_folders
       WHERE chat_type = $2 AND chat_id = $3 AND ${currentRoleAccountSql('$1', 'AGENT')} ORDER BY created_at, path`,
      [key.accountId, key.chatType, key.chatId]);
    return result.rows.map((row) => toRow(row, key.accountId));
  }

  /** Binds `path` (already canonical) or updates its mode. Throws when the account does not hold the AGENT role now. */
  async bind(key: ProjectFolderKey, path: string, mode: ProjectFolderMode, actor: string): Promise<ProjectFolderBindResult> {
    return withBoundedTransaction(this.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [JSON.stringify(['project-folders', key.chatType, key.chatId])]);
      const gate = await client.query(`SELECT 1 WHERE ${currentRoleAccountSql('$1', 'AGENT')}`, [key.accountId]);
      if (gate.rowCount !== 1) throw new Error('Project folders belong to the Agent account.');
      const current = (await client.query<DbRow>(
        `SELECT ${COLUMNS} FROM agent_project_folders WHERE chat_type = $1 AND chat_id = $2 AND path = $3 FOR UPDATE`,
        [key.chatType, key.chatId, path])).rows[0];
      if (current) {
        if (current.mode === mode) return { status: 'unchanged' as const, row: toRow(current, key.accountId) };
        const updated = (await client.query<DbRow>(
          `UPDATE agent_project_folders SET mode = $4, updated_at = clock_timestamp()
           WHERE chat_type = $1 AND chat_id = $2 AND path = $3 RETURNING ${COLUMNS}`,
          [key.chatType, key.chatId, path, mode])).rows[0]!;
        await audit(client, key, actor, 'update', { path, from: current.mode, mode });
        return { status: 'updated' as const, row: toRow(updated, key.accountId) };
      }
      const inserted = (await client.query<DbRow>(
        `INSERT INTO agent_project_folders (chat_type, chat_id, path, mode, created_by) VALUES ($1,$2,$3,$4,$5)
         RETURNING ${COLUMNS}`, [key.chatType, key.chatId, path, mode, actor])).rows[0]!;
      await audit(client, key, actor, 'bind', { path, mode });
      return { status: 'created' as const, row: toRow(inserted, key.accountId) };
    });
  }

  /** Removes one folder. Returns true when it existed. */
  async unbind(key: ProjectFolderKey, path: string, actor: string): Promise<boolean> {
    return withBoundedTransaction(this.pool, async (client) => {
      const removed = await client.query<{ mode: ProjectFolderMode }>(
        `DELETE FROM agent_project_folders WHERE chat_type = $2 AND chat_id = $3 AND path = $4 AND ${currentRoleAccountSql('$1', 'AGENT')} RETURNING mode`,
        [key.accountId, key.chatType, key.chatId, path]);
      if (!removed.rows[0]) return false;
      await audit(client, key, actor, 'unbind', { path, mode: removed.rows[0].mode });
      return true;
    });
  }

  /** Removes every folder of the chat and returns the removed paths. */
  async unbindAll(key: ProjectFolderKey, actor: string): Promise<string[]> {
    return withBoundedTransaction(this.pool, async (client) => {
      const removed = await client.query<{ path: string }>(
        `DELETE FROM agent_project_folders WHERE chat_type = $2 AND chat_id = $3 AND ${currentRoleAccountSql('$1', 'AGENT')} RETURNING path`,
        [key.accountId, key.chatType, key.chatId]);
      const paths = removed.rows.map((row) => row.path).sort();
      if (paths.length > 0) await audit(client, key, actor, 'unbind_all', { paths });
      return paths;
    });
  }

  /** A folder that was not mounted at job start (missing, moved, or no longer an allowed location). */
  async recordSkipped(key: ProjectFolderKey, path: string, reason: string, actor = 'system:agent-job'): Promise<void> {
    await withBoundedTransaction(this.pool, (client) => audit(client, key, actor, 'skipped', { path, reason }));
  }
}
