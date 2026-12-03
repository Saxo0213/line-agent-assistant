import type { Pool } from 'pg';
import { currentRoleAccountSql } from './account-ref.js';

/**
 * The Primary Admin binding belongs to the Agent role (docs/design/agent-role-binding.md). Each read applies only when the account
 * holds the AGENT role now (gate `currentRoleAccountSql`); an account without the role has no binding.
 */
const AGENT_GATE_1 = currentRoleAccountSql('$1', 'AGENT');

export class AdminRepository {
  constructor(private readonly pool: Pool) {}

  async getPrimaryAdministratorVersion(accountId: string): Promise<number | null> {
    const result = await this.pool.query<{ version: string }>(
      `SELECT version FROM account_administrator_versions WHERE agent_role='AGENT' AND ${AGENT_GATE_1}`, [accountId]);
    return result.rows[0] ? Number(result.rows[0].version) : null;
  }

  async hasPrimary(accountId: string): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM account_administrators WHERE agent_role='AGENT' AND role=$2 AND ${AGENT_GATE_1}`, [accountId, 'PRIMARY_ADMIN']);
    return result.rowCount === 1;
  }

  async isPrimaryAdministrator(accountId: string, chatId: string, userId: string): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM account_administrators
       WHERE agent_role='AGENT' AND chat_type='direct' AND chat_id=$2 AND user_id=$3 AND role='PRIMARY_ADMIN' AND ${AGENT_GATE_1}`,
      [accountId, chatId, userId],
    );
    return result.rowCount === 1;
  }

  async isPrimaryUser(accountId: string, userId: string): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM account_administrators WHERE agent_role='AGENT' AND user_id=$2 AND role='PRIMARY_ADMIN' AND ${AGENT_GATE_1}`,
      [accountId, userId],
    );
    return result.rowCount === 1;
  }

  async getPrimaryAdministrator(accountId: string): Promise<{ chatId: string; userId: string } | null> {
    const result = await this.pool.query<{ chat_id: string; user_id: string }>(
      `SELECT chat_id,user_id FROM account_administrators
       WHERE agent_role='AGENT' AND chat_type='direct' AND role='PRIMARY_ADMIN' AND ${AGENT_GATE_1}`, [accountId],
    );
    const row = result.rows[0];
    return row ? { chatId: row.chat_id, userId: row.user_id } : null;
  }

  async hasPrimaryAdministratorFriendConfirmation(accountId: string, userId: string, version: number): Promise<boolean> {
    // The friend confirmation is a fact of one LINE account (the friendship), so it keeps account_id.
    const result = await this.pool.query(
      `SELECT 1 FROM primary_administrator_friend_confirmations confirmation
       JOIN account_administrator_versions version_row ON version_row.agent_role='AGENT'
       JOIN account_administrators administrator ON administrator.agent_role='AGENT'
         AND administrator.user_id=confirmation.user_id AND administrator.role='PRIMARY_ADMIN'
       WHERE confirmation.account_id=$1 AND ${AGENT_GATE_1} AND confirmation.user_id=$2 AND confirmation.admin_version=$3
         AND version_row.version=$3`, [accountId, userId, version]);
    return result.rowCount === 1;
  }

  async confirmPrimaryAdministratorFriendship(accountId: string, userId: string, version: number): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO primary_administrator_friend_confirmations(account_id,user_id,admin_version,confirmed_at)
       SELECT $1,$2,$3,clock_timestamp()
       WHERE ${AGENT_GATE_1} AND EXISTS (SELECT 1 FROM account_administrators administrator
         JOIN account_administrator_versions version_row ON version_row.agent_role=administrator.agent_role
         WHERE administrator.agent_role='AGENT' AND administrator.user_id=$2 AND administrator.role='PRIMARY_ADMIN'
           AND version_row.version=$3)
       ON CONFLICT (account_id) DO UPDATE SET user_id=EXCLUDED.user_id,
         admin_version=EXCLUDED.admin_version, confirmed_at=EXCLUDED.confirmed_at
       RETURNING account_id`, [accountId, userId, version]);
    return result.rowCount === 1;
  }

  async bindPrimary(accountId: string, chatId: string, userId: string): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO account_administrators(agent_role,chat_type,chat_id,user_id,role)
       SELECT 'AGENT','direct',$2,$3,'PRIMARY_ADMIN' WHERE ${currentRoleAccountSql('$1', 'AGENT')}
       ON CONFLICT (agent_role,role) DO NOTHING RETURNING agent_role`,
      [accountId, chatId, userId],
    );
    return result.rowCount === 1;
  }
}
