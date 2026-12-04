import type { Pool, PoolClient } from 'pg';
import { currentRoleAccountSql } from './account-ref.js';

import { AgentProviderSchema, type AgentProvider } from '@line-agent/contracts';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/**
 * THE GLOBAL LOCK ORDER of every transaction that takes more than one of these locks (a path never takes an earlier lock while it holds a later one):
 *   1. the account source row (`agent_account_sources`: FOR UPDATE by the removal, FOR KEY SHARE by a path that writes a source id into a job or
 *      session row; see lockAccountSourceShared)
 *   2. the queue advisory lock of the chat (a shared room job: the room queue lock, then the queue lock of the shared admin chat)
 *   3. the conversation Session row
 *   4. the provider session rows (`agent_sessions`), in PROVIDER_LOCK_ORDER
 *   5. the job rows (`agent_jobs`)
 *   6. the pending turn rows (`agent_pending_turns`)
 * PROVIDER_LOCK_ORDER is the order in which a transaction takes more than one provider session row of one chat or room: the order of
 * AgentProviderSchema.options. applyRoute, the stop and `/new` locks (lockChatProviderSessions), the generation resets and the source removal all
 * use it. Two transactions that take the rows in two orders can wait for each other (a deadlock); never write another provider order.
 */
export const PROVIDER_LOCK_ORDER: readonly AgentProvider[] = AgentProviderSchema.options;

/** Compares two providers in the lock order (for Array.sort). */
export function compareProviderLockOrder(a: AgentProvider, b: AgentProvider): number {
  return PROVIDER_LOCK_ORDER.indexOf(a) - PROVIDER_LOCK_ORDER.indexOf(b);
}

/** The ORDER BY expression of a statement that locks provider session rows: the lock order with the options array as bind value `$n`. */
export const providerLockOrderSql = (placeholder: string): string => `array_position(${placeholder}::text[], provider)`;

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

/**
 * The text of the queue advisory lock of one direct chat. It is the same text as the lock that `claimNext` takes for the chat queue
 * (agent-repository `queueLockKey` of the key [accountId, 'direct', chatId]), so a path that takes this lock and `claimNext` exclude each other.
 *
 * LOCK ORDER of every path that takes two or more of these locks (a later lock is never taken while a path waits for an earlier one):
 *   1. the queue advisory lock of the chat (this key, `pg_advisory_xact_lock`)
 *   2. the Session row (`conversation_sessions`, FOR UPDATE)
 *   3. the provider session rows (`agent_sessions`)
 *   4. the job rows (`agent_jobs`)
 */
export const chatQueueLockKey = (accountId: string, chatId: string): string => JSON.stringify([accountId, 'direct', chatId]);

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
