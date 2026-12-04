import type { Pool, PoolClient } from 'pg';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/**
 * The "applied" record of a LINE `/stop` or `/new` message (command_scopes, migration 156). The row exists only after the command was applied: the
 * application (one transaction under the locks) cancels the jobs of the chat, changes the Session state, and inserts this row with the cancelled job ids.
 * A retry of a command that has a row only stops those jobs physically and acknowledges.
 */
export interface CommandRecord {
  accountId: string;
  messageId: string;
  command: 'stop' | 'new';
  /** The jobs that the application cancelled in the database. */
  jobIds: string[];
  appliedAt: Date;
}

/** The applied record of a command message, or null when the command was not applied (it is pending, or it is from before the upgrade). */
export async function readCommandRecord(db: Queryable, accountId: string, messageId: string): Promise<CommandRecord | null> {
  const row = (await db.query<{ account_id: string; message_id: string; command: 'stop' | 'new'; job_ids: string[]; applied_at: Date }>(
    'SELECT account_id, message_id, command, job_ids, applied_at FROM command_scopes WHERE account_id = $1 AND message_id = $2', [accountId, messageId])).rows[0];
  return row ? { accountId: row.account_id, messageId: row.message_id, command: row.command, jobIds: row.job_ids, appliedAt: row.applied_at } : null;
}

/**
 * Writes the applied record in the transaction of the application. A second call for the same message changes nothing. Nothing is written when the
 * message row does not exist (a UI action has no message).
 */
export async function insertCommandRecord(client: Queryable, input: { accountId: string; chatType: string; chatId: string; messageId: string;
  command: 'stop' | 'new'; jobIds: readonly string[] }): Promise<void> {
  await client.query(
    `INSERT INTO command_scopes (account_id, message_id, chat_type, chat_id, command, job_ids)
     SELECT $1, $2, $3, $4, $5, $6::uuid[] WHERE EXISTS (SELECT 1 FROM messages WHERE account_id = $1 AND message_id = $2)
     ON CONFLICT (account_id, message_id) DO NOTHING`,
    [input.accountId, input.messageId, input.chatType, input.chatId, input.command, [...input.jobIds]]);
}
