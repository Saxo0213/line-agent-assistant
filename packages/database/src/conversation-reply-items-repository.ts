import { REPLY_PLAN_LIMITS, type ReplyItemStatus, type ReplyPlanItem } from '@line-agent/contracts';
import type { Pool } from 'pg';

/** One stored point of a reply plan. */
export interface ReplyItemRow extends ReplyPlanItem {
  jobId: string;
  accountId: string;
  chatId: string;
  reason: string | null;
  sendTriedAt: Date | null;
  answeredAt: Date | null;
}

interface Row {
  id: string; job_id: string; account_id: string; chat_id: string; seq: number; text: string; status: ReplyItemStatus;
  reason: string | null; send_tried_at: Date | null; answered_at: Date | null;
}

const COLUMNS = 'id, job_id, account_id, chat_id, seq, text, status, reason, send_tried_at, answered_at';

const toItem = (row: Row): ReplyItemRow => ({
  itemId: row.id, jobId: row.job_id, accountId: row.account_id, chatId: row.chat_id, seq: row.seq, text: row.text, status: row.status,
  reason: row.reason, sendTriedAt: row.send_tried_at, answeredAt: row.answered_at,
});

/**
 * The reply plan of a direct-chat Agent job (migration 137). A job reads and changes the points of its own plan and the points of the
 * job that it continues (retry_of_job_id): the follow-up turn of a job answers the open points of that job.
 */
export class ConversationReplyItemsRepository {
  constructor(private readonly pool: Pool) {}

  /**
   * The ids of the jobs whose points the job may read: the job itself and the job that it continues. Empty when the job does not exist.
   */
  async scopeJobIds(jobId: string): Promise<string[]> {
    const row = (await this.pool.query<{ retry_of_job_id: string | null }>('SELECT retry_of_job_id FROM agent_jobs WHERE job_id = $1', [jobId])).rows[0];
    if (!row) return [];
    return row.retry_of_job_id ? [jobId, row.retry_of_job_id] : [jobId];
  }

  /** True when the job continues another job (a follow-up turn or a failover continuation). */
  async isContinuation(jobId: string): Promise<boolean> {
    const row = (await this.pool.query<{ retry_of_job_id: string | null }>('SELECT retry_of_job_id FROM agent_jobs WHERE job_id = $1', [jobId])).rows[0];
    return !!row?.retry_of_job_id;
  }

  /**
   * Replaces the open points of the job with the new points. Answered, skipped and carried points stay. The new points get the next
   * sequence numbers. Returns every point of the job in order.
   */
  async replacePlan(input: { jobId: string; accountId: string; chatId: string; texts: readonly string[] }): Promise<ReplyItemRow[]> {
    if (input.texts.length < 1 || input.texts.length > REPLY_PLAN_LIMITS.items) throw new RangeError('A reply plan has 1 to 8 points.');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM agent_jobs WHERE job_id = $1 FOR UPDATE', [input.jobId]);
      await client.query("DELETE FROM conversation_reply_items WHERE job_id = $1 AND status = 'open'", [input.jobId]);
      const next = Number((await client.query<{ n: string | null }>('SELECT max(seq) AS n FROM conversation_reply_items WHERE job_id = $1', [input.jobId])).rows[0]?.n ?? 0);
      for (const [index, text] of input.texts.entries()) {
        await client.query('INSERT INTO conversation_reply_items (job_id, account_id, chat_id, seq, text) VALUES ($1, $2, $3, $4, $5)',
          [input.jobId, input.accountId, input.chatId, next + index + 1, text]);
      }
      const rows = (await client.query<Row>(`SELECT ${COLUMNS} FROM conversation_reply_items WHERE job_id = $1 ORDER BY seq`, [input.jobId])).rows;
      await client.query('COMMIT');
      return rows.map(toItem);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async get(itemId: string): Promise<ReplyItemRow | null> {
    const row = (await this.pool.query<Row>(`SELECT ${COLUMNS} FROM conversation_reply_items WHERE id = $1`, [itemId])).rows[0];
    return row ? toItem(row) : null;
  }

  /** The points of the jobs, ordered by job position in the list and then by sequence number. */
  async list(jobIds: readonly string[]): Promise<ReplyItemRow[]> {
    if (jobIds.length === 0) return [];
    const rows = (await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM conversation_reply_items WHERE job_id = ANY($1::uuid[]) ORDER BY array_position($1::uuid[], job_id), seq`, [jobIds])).rows;
    return rows.map(toItem);
  }

  /** Sets the send marker of an open point before its answer goes out. Returns false when the point is not open. */
  async markSendTried(itemId: string): Promise<boolean> {
    const result = await this.pool.query("UPDATE conversation_reply_items SET send_tried_at = now() WHERE id = $1 AND status = 'open'", [itemId]);
    return (result.rowCount ?? 0) > 0;
  }

  /** Marks an open point answered. Returns false when the point is not open. */
  async markAnswered(itemId: string): Promise<boolean> {
    const result = await this.pool.query("UPDATE conversation_reply_items SET status = 'answered', answered_at = now() WHERE id = $1 AND status = 'open'", [itemId]);
    return (result.rowCount ?? 0) > 0;
  }

  /** Marks an open point skipped with a reason. Returns false when the point is not open. */
  async markSkipped(itemId: string, reason: string): Promise<boolean> {
    const result = await this.pool.query("UPDATE conversation_reply_items SET status = 'skipped', reason = $2 WHERE id = $1 AND status = 'open'", [itemId, reason]);
    return (result.rowCount ?? 0) > 0;
  }

  /** Marks the open points of the jobs carried. Returns the number of points that changed. */
  async markCarried(jobIds: readonly string[]): Promise<number> {
    if (jobIds.length === 0) return 0;
    const result = await this.pool.query("UPDATE conversation_reply_items SET status = 'carried' WHERE job_id = ANY($1::uuid[]) AND status = 'open'", [jobIds]);
    return result.rowCount ?? 0;
  }

  /** The number of points of the job whose answer was sent or may have been sent. A job with such a point has a LINE side effect. */
  async countSendTried(jobId: string): Promise<number> {
    const row = (await this.pool.query<{ n: string }>('SELECT count(*) AS n FROM conversation_reply_items WHERE job_id = $1 AND send_tried_at IS NOT NULL', [jobId])).rows[0];
    return Number(row?.n ?? 0);
  }
}
