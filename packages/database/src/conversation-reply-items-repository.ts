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
  /** The seq values of the points that this point waits for (migration 157). */
  dependsOn: number[];
  /** The Turn message that a supplement added this point for (migration 160). NULL for a point of reply_plan. */
  sourceMessageId: string | null;
}

/**
 * A point to add to a plan. dependsOn holds seq values of points of the same job.
 * sourceMessageId is the message_id of the Turn message that the point answers.
 */
export interface AppendReplyItem { text: string; dependsOn?: readonly number[]; sourceMessageId?: string }

/** A dependency of a point that is skipped or dropped. `reason` is NULL for a dropped point. */
export interface ReplyItemDependencyResult { seq: number; status: 'skipped' | 'dropped'; reason: string | null }

/** The next point to run in segment mode, with the results of its dependencies that did not get an answer. */
export interface RunnableReplyItem { item: ReplyItemRow; dependencyReasons: ReplyItemDependencyResult[] }

interface Row {
  id: string; job_id: string; account_id: string; chat_id: string; seq: number; text: string; status: ReplyItemStatus;
  reason: string | null; send_tried_at: Date | null; answered_at: Date | null; depends_on: number[]; source_message_id: string | null;
}

const COLUMNS = 'id, job_id, account_id, chat_id, seq, text, status, reason, send_tried_at, answered_at, depends_on, source_message_id';

const toItem = (row: Row): ReplyItemRow => ({
  itemId: row.id, jobId: row.job_id, accountId: row.account_id, chatId: row.chat_id, seq: row.seq, text: row.text, status: row.status,
  reason: row.reason, sendTriedAt: row.send_tried_at, answeredAt: row.answered_at, dependsOn: row.depends_on, sourceMessageId: row.source_message_id,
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
   * `dependsOn[i]` holds the 1-based positions (in the new list) of the earlier points that the point `texts[i]` waits for.
   * They are stored as seq values. A position that is not an earlier position is an error.
   */
  async replacePlan(input: {
    jobId: string; accountId: string; chatId: string; texts: readonly string[];
    dependsOn?: ReadonlyArray<readonly number[] | undefined>;
  }): Promise<ReplyItemRow[]> {
    if (input.texts.length < 1 || input.texts.length > REPLY_PLAN_LIMITS.items) throw new RangeError('A reply plan has 1 to 8 points.');
    for (let index = 0; index < input.texts.length; index += 1) {
      if ((input.dependsOn?.[index] ?? []).some((value) => !Number.isInteger(value) || value < 1 || value >= index + 1)) {
        throw new RangeError('A point depends only on an earlier point.');
      }
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM agent_jobs WHERE job_id = $1 FOR UPDATE', [input.jobId]);
      await client.query("DELETE FROM conversation_reply_items WHERE job_id = $1 AND status = 'open'", [input.jobId]);
      const next = Number((await client.query<{ n: string | null }>('SELECT max(seq) AS n FROM conversation_reply_items WHERE job_id = $1', [input.jobId])).rows[0]?.n ?? 0);
      for (const [index, text] of input.texts.entries()) {
        const dependsOn = (input.dependsOn?.[index] ?? []).map((position) => next + position);
        await client.query('INSERT INTO conversation_reply_items (job_id, account_id, chat_id, seq, text, depends_on) VALUES ($1, $2, $3, $4, $5, $6)',
          [input.jobId, input.accountId, input.chatId, next + index + 1, text, dependsOn]);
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

  /**
   * Adds points after the last sequence number of the job. Open points stay. Returns every point of the job in order.
   * Each dependsOn value must be the seq of a point that exists before the new point (an earlier seq of the job or an earlier new point).
   */
  async appendItems(input: { jobId: string; accountId: string; chatId: string; items: readonly AppendReplyItem[] }): Promise<ReplyItemRow[]> {
    if (input.items.length < 1) throw new RangeError('Append at least one point.');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM agent_jobs WHERE job_id = $1 FOR UPDATE', [input.jobId]);
      const next = Number((await client.query<{ n: string | null }>('SELECT max(seq) AS n FROM conversation_reply_items WHERE job_id = $1', [input.jobId])).rows[0]?.n ?? 0);
      for (const [index, item] of input.items.entries()) {
        const seq = next + index + 1;
        const dependsOn = [...(item.dependsOn ?? [])];
        if (dependsOn.some((value) => !Number.isInteger(value) || value < 1 || value >= seq)) throw new RangeError('A point depends only on an earlier point.');
        await client.query('INSERT INTO conversation_reply_items (job_id, account_id, chat_id, seq, text, depends_on, source_message_id) VALUES ($1, $2, $3, $4, $5, $6, $7)',
          [input.jobId, input.accountId, input.chatId, seq, item.text, dependsOn, item.sourceMessageId ?? null]);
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

  /** Sets the open points of the job to dropped. Returns the number of points that changed. */
  async dropOpen(jobId: string): Promise<number> {
    const result = await this.pool.query("UPDATE conversation_reply_items SET status = 'dropped' WHERE job_id = $1 AND status = 'open'", [jobId]);
    return result.rowCount ?? 0;
  }

  /** Sets the open points of the job with the given seq values to dropped. Returns the number of points that changed. */
  async dropMany(jobId: string, seqs: readonly number[]): Promise<number> {
    if (seqs.length === 0) return 0;
    const result = await this.pool.query("UPDATE conversation_reply_items SET status = 'dropped' WHERE job_id = $1 AND status = 'open' AND seq = ANY($2::int[])", [jobId, seqs]);
    return result.rowCount ?? 0;
  }

  /**
   * The open point of the job with the lowest seq whose dependencies are all answered, skipped or dropped. Null when no point can run.
   * A dependency that is skipped or dropped is listed in `dependencyReasons` (the reason is NULL for a dropped point).
   * `excludeItemIds`: points that the caller tried already. They stay open and are not returned; a point that waits for one of them does not run.
   */
  async nextRunnable(jobId: string, excludeItemIds: readonly string[] = []): Promise<RunnableReplyItem | null> {
    const rows = (await this.pool.query<Row>(`SELECT ${COLUMNS} FROM conversation_reply_items WHERE job_id = $1 ORDER BY seq`, [jobId])).rows.map(toItem);
    const bySeq = new Map(rows.map((row) => [row.seq, row] as const));
    const finished = (status: ReplyItemStatus) => status === 'answered' || status === 'skipped' || status === 'dropped';
    for (const item of rows) {
      if (item.status !== 'open' || excludeItemIds.includes(item.itemId)) continue;
      const dependencies = item.dependsOn.map((seq) => bySeq.get(seq));
      if (!dependencies.every((dependency) => dependency !== undefined && finished(dependency.status))) continue;
      const dependencyReasons: ReplyItemDependencyResult[] = [];
      for (const dependency of dependencies) {
        if (dependency && (dependency.status === 'skipped' || dependency.status === 'dropped')) {
          dependencyReasons.push({ seq: dependency.seq, status: dependency.status, reason: dependency.reason });
        }
      }
      return { item, dependencyReasons };
    }
    return null;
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

  /**
   * Marks an open point dropped because the Output Gate refused its text: the text never went to LINE, so the send marker is cleared
   * (one UPDATE). Returns false when the point is not open.
   */
  async markDropped(itemId: string): Promise<boolean> {
    const result = await this.pool.query("UPDATE conversation_reply_items SET status = 'dropped', send_tried_at = NULL WHERE id = $1 AND status = 'open'", [itemId]);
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
