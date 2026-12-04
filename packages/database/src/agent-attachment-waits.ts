import type { Pool, PoolClient } from 'pg';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/**
 * The attachments that an Agent job still waits for (agent_attachment_waits, migration 158). A row is made when the file is not ready at the
 * start of the job, or when read_message_attachment starts its download. A row is settled when its attachment is ready, expired, or failed with
 * the automatic retries used up. A settled row goes to ONE continuation job, queued after the last job of the continuation chain of the job
 * (enqueueContinuation, kind 'attachment', which also marks the rows handled in its own transaction).
 */
export interface SettledAttachmentWait {
  jobId: string;
  attachmentId: string;
  /** Status of the attachment: ready, expired or failed (failed: retries used up). */
  status: 'ready' | 'failed' | 'expired';
  error: string | null;
  name: string | null;
  kind: string;
  sizeBytes: number | null;
  /** Status of the job that holds the row. */
  jobStatus: string;
}

interface SettledRow {
  job_id: string; attachment_id: string; status: SettledAttachmentWait['status']; error: string | null; name: string | null; kind: string;
  size_bytes: string | number | null; job_status: string;
}

const toSettled = (row: SettledRow): SettledAttachmentWait => ({
  jobId: row.job_id, attachmentId: row.attachment_id, status: row.status, error: row.error, name: row.name, kind: row.kind,
  sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes), jobStatus: row.job_status,
});

/**
 * True when the job has failover work that waits: the pending turn row of the job (origin or active job, the same query as the superseded check of
 * enqueueContinuation) is pending, replaying or needs_confirmation. The file follow-up does not take the continuation slot of such a failed job.
 */
export async function failoverWaiting(db: Queryable, jobId: string): Promise<boolean> {
  const result = await db.query<{ status: string }>(
    'SELECT status FROM agent_pending_turns WHERE origin_job_id = $1 OR active_job_id = $1 ORDER BY (origin_job_id = $1) DESC LIMIT 1', [jobId]);
  const status = result.rows[0]?.status;
  return status === 'pending' || status === 'replaying' || status === 'needs_confirmation';
}

/** Registers the attachments that the job waits for. A second call for the same job and attachment changes nothing (once per attachment and job). */
export async function registerAttachmentWaits(db: Queryable, jobId: string, attachmentIds: readonly string[]): Promise<void> {
  if (attachmentIds.length === 0) return;
  await db.query(
    `INSERT INTO agent_attachment_waits (job_id, attachment_id)
     SELECT $1::uuid, a.attachment_id FROM attachments a WHERE a.attachment_id = ANY($2::uuid[])
     ON CONFLICT (job_id, attachment_id) DO NOTHING`,
    [jobId, [...attachmentIds]]);
}

/**
 * The open rows whose attachment is settled: `ready`, `expired`, or `failed` with `retry_count >= automaticAttemptLimit` or `retry_after = infinity`
 * (a failed row with retries left stays open). The job status can be anything: the caller decides from the continuation chain. Nothing is marked here.
 * `jobId` and `attachmentId` narrow the list.
 */
export async function listSettledAttachmentWaits(db: Queryable, filter: { jobId?: string; attachmentId?: string } = {}, automaticAttemptLimit = 3): Promise<SettledAttachmentWait[]> {
  const result = await db.query<SettledRow>(
    `SELECT w.job_id, w.attachment_id, a.status, a.error, a.name, a.kind, a.size_bytes, j.status AS job_status
       FROM agent_attachment_waits w JOIN attachments a ON a.attachment_id = w.attachment_id JOIN agent_jobs j ON j.job_id = w.job_id
      WHERE w.handled_at IS NULL
        AND (a.status IN ('ready', 'expired') OR (a.status = 'failed' AND (a.retry_count >= $3::integer OR a.retry_after = 'infinity'::timestamptz)))
        AND ($1::uuid IS NULL OR w.job_id = $1::uuid) AND ($2::uuid IS NULL OR w.attachment_id = $2::uuid)
      ORDER BY w.registered_at, w.attachment_id`,
    [filter.jobId ?? null, filter.attachmentId ?? null, automaticAttemptLimit]);
  return result.rows.map(toSettled);
}

/**
 * The last job of the continuation chain of a job: the job, then the job with retry_of_job_id = it, and so on (the unique index on retry_of_job_id
 * makes the chain a line). The job itself is the answer when it has no continuation. Null when the job does not exist.
 */
export async function attachmentChainTail(db: Queryable, jobId: string): Promise<{ jobId: string; status: string } | null> {
  const result = await db.query<{ job_id: string; status: string }>(
    `WITH RECURSIVE chain(job_id, status, depth) AS (
       SELECT job_id, status, 0 FROM agent_jobs WHERE job_id = $1::uuid
       UNION ALL
       SELECT j.job_id, j.status, c.depth + 1 FROM agent_jobs j JOIN chain c ON j.retry_of_job_id = c.job_id WHERE c.depth < 1000)
     SELECT job_id, status FROM chain ORDER BY depth DESC LIMIT 1`, [jobId]);
  const row = result.rows[0];
  return row ? { jobId: row.job_id, status: row.status } : null;
}

/** Marks open rows handled without a continuation (the chain was cancelled, or the queue refused the continuation). */
export async function markAttachmentWaitsHandled(db: Queryable, jobId: string, attachmentIds: readonly string[]): Promise<void> {
  await db.query(
    'UPDATE agent_attachment_waits SET handled_at = now() WHERE job_id = $1::uuid AND attachment_id = ANY($2::uuid[]) AND handled_at IS NULL',
    [jobId, [...attachmentIds]]);
}

/**
 * Moves open rows to another job (the last job of the chain, which has not ended). One statement: the old rows are marked handled and new rows are
 * inserted for the target job with handled_at NULL. A target row that exists already is not changed.
 */
export async function moveAttachmentWaits(db: Queryable, fromJobId: string, toJobId: string, attachmentIds: readonly string[]): Promise<void> {
  await db.query(
    `WITH moved AS (
       UPDATE agent_attachment_waits SET handled_at = now()
        WHERE job_id = $1::uuid AND attachment_id = ANY($3::uuid[]) AND handled_at IS NULL RETURNING attachment_id)
     INSERT INTO agent_attachment_waits (job_id, attachment_id) SELECT $2::uuid, attachment_id FROM moved
     ON CONFLICT (job_id, attachment_id) DO NOTHING`,
    [fromJobId, toJobId, [...attachmentIds]]);
}
