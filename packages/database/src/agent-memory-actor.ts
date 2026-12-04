import type { Pool, PoolClient } from 'pg';
import { findRoomPrincipalChat } from './agent-repository.js';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/**
 * Who calls a memory tool. principalId has one text form: `<accountId>:<mid>`. The app derives it from the job row; a tool input never
 * names it. turnId is the Turn of the job (null for a job without a Turn).
 */
export interface AgentMemoryActor { principalId: string; accountId: string; jobId: string; turnId: string | null }

/** The one text form of a principal. */
export const memoryPrincipalId = (accountId: string, mid: string): string => `${accountId}:${mid}`;

/**
 * The principal of a job, or null when the job has none.
 * - A LINE job in a direct chat that is not a free-mode job: the LINE account and the chat partner.
 * - An Agent room job (source ui): the Primary Admin of the account that the room shares (the admin direct chat).
 * - Every other job (task, schedule, group, room, free mode) and an unknown job: none. A distill run is a schedule job: the app saves its
 *   facts itself, the run has no MCP tool.
 */
export async function resolveAgentMemoryActor(db: Queryable, jobId: string): Promise<AgentMemoryActor | null> {
  const row = (await db.query<{ account_id: string | null; chat_type: string | null; chat_id: string | null; source_type: string; free_mode: boolean; turn_id: string | null }>(
    'SELECT account_id, chat_type, chat_id, source_type, free_mode, turn_id FROM agent_jobs WHERE job_id = $1', [jobId])).rows[0];
  if (!row) return null;
  if (row.source_type === 'line' && row.chat_type === 'direct' && !row.free_mode && row.account_id !== null && row.chat_id !== null) {
    return { principalId: memoryPrincipalId(row.account_id, row.chat_id), accountId: row.account_id, jobId, turnId: row.turn_id };
  }
  if (row.source_type === 'ui') {
    // No mode condition: the principal of a room job is the Primary Admin also while the Agent account is PAUSED.
    const shared = await findRoomPrincipalChat(db);
    if (shared) return { principalId: memoryPrincipalId(shared.accountId, shared.adminMid), accountId: shared.accountId, jobId, turnId: row.turn_id };
  }
  return null;
}
