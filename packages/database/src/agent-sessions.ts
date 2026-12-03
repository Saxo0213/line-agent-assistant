import type { Pool, PoolClient } from 'pg';
import { currentRoleAccountSql } from './account-ref.js';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/**
 * The provider session of a LINE chat belongs to the Agent role (docs/design/agent-role-binding.md, migration 140).
 * The key of a row is (chat_type, chat_id, provider, source_type). The account id of a live message only passes the gate:
 * the row is used only when that account holds the AGENT role now, so Primary Admin monitor traffic never reads or writes it.
 */
export interface AgentSessionKey {
  accountId: string;
  chatType: string;
  chatId: string;
  provider: string;
  sourceType?: 'line' | 'ui';
}

/**
 * The WHERE condition of one LINE session row, with the live-account gate. The bind parameters are
 * $first = accountId, then chatType, chatId, provider and sourceType.
 */
export function agentSessionWhere(first: number): string {
  return `chat_type = $${first + 1} AND chat_id = $${first + 2} AND provider = $${first + 3} AND source_type = $${first + 4}`
    + ` AND ${currentRoleAccountSql(`$${first}`, 'AGENT')}`;
}

/** The bind values of agentSessionWhere, in order. */
export function agentSessionParams(key: AgentSessionKey): unknown[] {
  return [key.accountId, key.chatType, key.chatId, key.provider, key.sourceType ?? 'line'];
}

/** Creates the session row of a LINE chat when it is missing. An account that does not hold the AGENT role now creates nothing. */
export async function ensureAgentSessionRow(queryable: Queryable, key: AgentSessionKey): Promise<void> {
  await queryable.query(
    `INSERT INTO agent_sessions (chat_type, chat_id, provider, source_type)
     SELECT $2, $3, $4, $5 WHERE ${currentRoleAccountSql('$1', 'AGENT')}
     ON CONFLICT (chat_type, chat_id, provider, source_type) DO NOTHING`, agentSessionParams(key));
}

/**
 * Creates the session row when missing, locks it and returns its generation. Null when the account does not hold the AGENT role now:
 * that account has no Agent session and its message must not create an Agent job.
 */
export async function lockAgentSession(queryable: Queryable, key: AgentSessionKey): Promise<number | null> {
  await ensureAgentSessionRow(queryable, key);
  const result = await queryable.query<{ generation: number }>(
    `SELECT generation FROM agent_sessions WHERE ${agentSessionWhere(1)} FOR UPDATE`, agentSessionParams(key));
  return result.rows[0]?.generation ?? null;
}
