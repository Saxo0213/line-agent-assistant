import type { Pool, PoolClient } from 'pg';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/**
 * Reads and clears the suspend request of the Session (set by the tool set_session_state). Returns true when a request was set.
 * The caller holds the lock of the Session row (ConversationRepository.withSessionLock); the statement is atomic in any case.
 * The end-of-turn code moves the Session to suspended when no message is pending, and to collecting when messages are pending.
 */
export async function consumeSuspendRequest(client: Queryable, sessionId: string): Promise<boolean> {
  const result = await client.query(
    'UPDATE conversation_sessions SET suspend_requested = false WHERE session_id = $1 AND suspend_requested', [sessionId]);
  return (result.rowCount ?? 0) > 0;
}
