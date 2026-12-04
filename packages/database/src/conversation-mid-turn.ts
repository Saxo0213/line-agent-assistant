import type { Pool, PoolClient } from 'pg';
import type { MidTurnVerdict } from './conversation-repository.js';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/** A message that the Interrupt Controller has to judge (no judge verdict yet). */
export interface UnjudgedMessage { messageId: string; version: number }

/**
 * The batch of one mid-turn judgment: messages of the Session with a version above `version` (the `absorbed_version` of the active generation),
 * state `pending`, and no judge verdict yet. These are the blockers of send condition 3 (outputBlockersAfter) that no judgment has seen. The order is the version.
 */
export async function listUnjudgedBlockers(db: Queryable, sessionId: string, version: number): Promise<UnjudgedMessage[]> {
  const rows = (await db.query<{ message_id: string; version: string }>(
    `SELECT message_id, version FROM conversation_messages
      WHERE session_id = $1 AND version > $2 AND state = 'pending' AND mid_turn_verdict IS NULL ORDER BY version, message_id`,
    [sessionId, version])).rows;
  return rows.map((row) => ({ messageId: row.message_id, version: Number(row.version) }));
}

/**
 * Writes the judge result of messages that are still `pending` and have no verdict (a message that another path changed is skipped).
 * `state` moves the message at the same time: `ignored` (IGNORE, stop) or `in_turn` with `turnId` (REPLAN). Returns the ids that changed, in the order of `messageIds`.
 * The caller holds the Session lock.
 */
export async function recordMidTurnDecision(client: PoolClient, sessionId: string, messageIds: readonly string[],
  change: { verdict: MidTurnVerdict; state?: 'ignored' | 'in_turn'; turnId?: string }): Promise<string[]> {
  if (messageIds.length === 0) return [];
  if (change.state === 'in_turn' && !change.turnId) throw new Error('A message that joins the Turn needs the turn id.');
  const rows = (await client.query<{ message_id: string }>(
    `UPDATE conversation_messages SET mid_turn_verdict = $3, state = COALESCE($4, state), turn_id = COALESCE($5::uuid, turn_id)
      WHERE session_id = $1 AND message_id = ANY($2::text[]) AND state = 'pending' AND mid_turn_verdict IS NULL RETURNING message_id`,
    [sessionId, messageIds, change.verdict, change.state ?? null, change.turnId ?? null])).rows;
  const changed = new Set(rows.map((row) => row.message_id));
  return messageIds.filter((id) => changed.has(id));
}

/**
 * Writes verdict `queue` for messages that are still `pending` (the QUEUE action, a timeout, a steer that was not accepted). A message that is no longer
 * pending (it joined the Turn through its steer echo) does not change. Returns the ids that changed. The caller holds the Session lock.
 */
export async function queueMidTurnMessages(client: PoolClient, sessionId: string, messageIds: readonly string[]): Promise<string[]> {
  if (messageIds.length === 0) return [];
  const rows = (await client.query<{ message_id: string }>(
    `UPDATE conversation_messages SET mid_turn_verdict = 'queue'
      WHERE session_id = $1 AND message_id = ANY($2::text[]) AND state = 'pending' AND mid_turn_verdict IS DISTINCT FROM 'queue' RETURNING message_id`,
    [sessionId, messageIds])).rows;
  const changed = new Set(rows.map((row) => row.message_id));
  return messageIds.filter((id) => changed.has(id));
}

/**
 * The text of the interim segments that the job sent, oldest first (the last `limit`). Every confirmed interim text and every reply_item answer
 * is stored as an `interim_text` event of the job (agent_events). Read only.
 */
export async function listSentSegments(db: Queryable, jobId: string, limit: number): Promise<string[]> {
  const rows = (await db.query<{ text: string | null }>(
    `SELECT event->>'text' AS text FROM (
       SELECT event_id, event FROM agent_events WHERE job_id = $1 AND event->>'type' = 'interim_text' ORDER BY event_id DESC LIMIT $2) recent
     ORDER BY event_id`, [jobId, limit])).rows;
  return rows.flatMap((row) => row.text ? [row.text] : []);
}
