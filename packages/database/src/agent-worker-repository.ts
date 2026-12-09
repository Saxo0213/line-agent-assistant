import { randomUUID } from 'node:crypto';
import {
  AGENT_WORKER_LIMIT_ERROR, AGENT_WORKER_LIMITS,
  type AgentProvider, type AgentWorkerKind, type AgentWorkerReportState, type AgentWorkerStatus, type WritableChatType,
} from '@line-agent/contracts';
import type { Pool, PoolClient } from 'pg';
import { lockAccountSourceShared } from './agent-repository.js';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/** The chat that a worker reports to: the same key as its parent job. */
export interface AgentWorkerChatKey { accountId: string; chatType: WritableChatType; chatId: string }

export interface AgentWorker extends AgentWorkerChatKey {
  workerId: string;
  kind: AgentWorkerKind;
  parentJobId: string;
  jobId: string | null;
  externalId: string | null;
  title: string;
  task: string;
  status: AgentWorkerStatus;
  resultText: string | null;
  failureCode: string | null;
  reportState: AgentWorkerReportState | null;
  reportJobId: string | null;
  createdAt: Date;
  startedAt: Date | null;
  endedAt: Date | null;
}

interface WorkerRow {
  worker_id: string; kind: AgentWorkerKind; parent_job_id: string; job_id: string | null; external_id: string | null;
  account_id: string; chat_type: AgentWorkerChatKey['chatType']; chat_id: string; title: string; task: string;
  status: AgentWorkerStatus; result_text: string | null; failure_code: string | null;
  report_state: AgentWorkerReportState | null; report_job_id: string | null;
  created_at: Date; started_at: Date | null; ended_at: Date | null;
}

const toWorker = (row: WorkerRow): AgentWorker => ({
  workerId: row.worker_id, kind: row.kind, parentJobId: row.parent_job_id, jobId: row.job_id, externalId: row.external_id,
  accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id, title: row.title, task: row.task, status: row.status,
  resultText: row.result_text, failureCode: row.failure_code, reportState: row.report_state, reportJobId: row.report_job_id,
  createdAt: row.created_at, startedAt: row.started_at, endedAt: row.ended_at,
});

/** The queue advisory lock of a chat: the same text as queueLockKey in agent-repository, so a worker insert and a job cancel exclude each other. */
const chatLockKey = (key: AgentWorkerChatKey): string => JSON.stringify([key.accountId, key.chatType, key.chatId]);

/** A worker that cancelOpenByChat closed. The caller cancels the worker job (jobId) in the same transaction. */
export interface CancelledWorker { workerId: string; kind: AgentWorkerKind; jobId: string | null }

export type CreateAppWorkerResult = { ok: true; worker: AgentWorker } | { ok: false; code: typeof AGENT_WORKER_LIMIT_ERROR };

const OPEN = "status IN ('queued', 'running')";

/** The data of the sub-agents (workers) of a main Agent job (agent_workers, migration 159). */
export class AgentWorkerRepository {
  constructor(private readonly pool: Pool) {}

  /** Registers a Claude CLI sub-agent that runs now. The row is idempotent on (parent job, external id). */
  async register(input: { parentJobId: string; externalId: string; title: string; task: string }): Promise<AgentWorker> {
    const inserted = await this.pool.query<WorkerRow>(
      `INSERT INTO agent_workers (worker_id, kind, parent_job_id, external_id, account_id, chat_type, chat_id, title, task, status, started_at)
       SELECT $1, 'claude_subagent', j.job_id, $3, j.account_id, j.chat_type, j.chat_id, $4, $5, 'running', now()
       FROM agent_jobs j
       WHERE j.job_id = $2 AND j.source_type = 'line'
         AND NOT EXISTS (SELECT 1 FROM agent_workers w WHERE w.parent_job_id = j.job_id AND w.external_id = $3)
       RETURNING *`,
      [randomUUID(), input.parentJobId, input.externalId, input.title.slice(0, AGENT_WORKER_LIMITS.title), input.task.slice(0, AGENT_WORKER_LIMITS.task)]);
    const row = inserted.rows[0] ?? (await this.pool.query<WorkerRow>(
      'SELECT * FROM agent_workers WHERE parent_job_id = $1 AND external_id = $2', [input.parentJobId, input.externalId])).rows[0];
    if (!row) throw new Error('The parent job is not a LINE job.');
    return toWorker(row);
  }

  /**
   * Creates an app worker: in one transaction it takes the queue lock of the chat, checks that the chat has fewer than 3 open workers, and
   * inserts the agent_workers row (queued) and the worker agent_jobs row. The worker job has no account and no chat (migration 072/126 checks);
   * it copies workspace and MCP account scope from the parent job. The provider is always 'codex' and the account source is NULL (the run takes
   * the default Codex source; no provider switch for a worker job). The queue claim is not part of this method.
   */
  async createAppWorker(input: { parentJobId: string; title: string; task: string }): Promise<CreateAppWorkerResult> {
    const parent = (await this.pool.query<{
      account_id: string; chat_type: AgentWorkerChatKey['chatType']; chat_id: string; provider: AgentProvider; workspace_path: string;
      account_source_id: string | null; mcp_account_scope: string[] | null;
    }>(
      `SELECT account_id, chat_type, chat_id, provider, workspace_path, account_source_id, mcp_account_scope
       FROM agent_jobs WHERE job_id = $1 AND source_type = 'line'`, [input.parentJobId])).rows[0];
    if (!parent) throw new Error('The parent job is not a LINE job.');
    const key: AgentWorkerChatKey = { accountId: parent.account_id, chatType: parent.chat_type, chatId: parent.chat_id };
    const workerId = randomUUID();
    const jobId = randomUUID();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Lock order (PROVIDER_LOCK_ORDER in agent-repository.ts): the account source row first, then the queue lock of the chat.
      // The worker job names no source (the run takes the default Codex source), so the source of the parent is locked as the order asks only.
      await lockAccountSourceShared(client, parent.account_source_id);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [chatLockKey(key)]);
      // The limit counts the app workers only (a Claude sub-agent row does not use a slot).
      const open = (await client.query<{ n: string }>(
        `SELECT count(*) AS n FROM agent_workers WHERE kind = 'app_worker' AND account_id = $1 AND chat_type = $2 AND chat_id = $3 AND ${OPEN}`,
        [key.accountId, key.chatType, key.chatId])).rows[0];
      if (Number(open?.n ?? 0) >= AGENT_WORKER_LIMITS.openPerChat) {
        await client.query('ROLLBACK');
        return { ok: false, code: AGENT_WORKER_LIMIT_ERROR };
      }
      const title = input.title.slice(0, AGENT_WORKER_LIMITS.title);
      const task = input.task.slice(0, AGENT_WORKER_LIMITS.task);
      await client.query(
        `INSERT INTO agent_jobs (job_id, provider, source_type, source_request_id, prompt, workspace_path, generation, account_source_id, mcp_account_scope)
         VALUES ($1, 'codex', 'worker', $2, $3, $4, 0, NULL, $5)`,
        [jobId, `worker:${workerId}`, task, parent.workspace_path, parent.mcp_account_scope]);
      const inserted = await client.query<WorkerRow>(
        `INSERT INTO agent_workers (worker_id, kind, parent_job_id, job_id, account_id, chat_type, chat_id, title, task, status)
         VALUES ($1, 'app_worker', $2, $3, $4, $5, $6, $7, $8, 'queued') RETURNING *`,
        [workerId, input.parentJobId, jobId, key.accountId, key.chatType, key.chatId, title, task]);
      await client.query('COMMIT');
      return { ok: true, worker: toWorker(inserted.rows[0]!) };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Ends an open worker. result_text is cut to 8000 characters and only an app_worker keeps it. report_state becomes 'pending' for an app_worker
   * that was not cancelled (a cancelled worker is not reported). A worker that is already closed is not changed: the result is null.
   */
  async finish(workerId: string, status: Exclude<AgentWorkerStatus, 'queued' | 'running'>, resultText: string | null, failureCode: string | null): Promise<AgentWorker | null> {
    const result = await this.pool.query<WorkerRow>(
      `UPDATE agent_workers SET status = $2,
         result_text = CASE WHEN kind = 'app_worker' THEN left($3::text, ${AGENT_WORKER_LIMITS.resultText}) ELSE NULL END,
         failure_code = $4, ended_at = now(),
         report_state = CASE WHEN kind = 'app_worker' AND $2 <> 'cancelled' THEN 'pending' ELSE NULL END
       WHERE worker_id = $1 AND ${OPEN} RETURNING *`,
      [workerId, status, resultText, failureCode]);
    return result.rows[0] ? toWorker(result.rows[0]) : null;
  }

  /** Ends the open claude_subagent row of a parent job by the task id of the CLI. A closed or unknown row gives null. */
  async finishByExternalId(parentJobId: string, externalId: string, status: Exclude<AgentWorkerStatus, 'queued' | 'running'>, failureCode: string | null): Promise<AgentWorker | null> {
    const result = await this.pool.query<WorkerRow>(
      `UPDATE agent_workers SET status = $3, failure_code = $4, ended_at = now()
       WHERE parent_job_id = $1 AND external_id = $2 AND kind = 'claude_subagent' AND ${OPEN} RETURNING *`,
      [parentJobId, externalId, status, failureCode]);
    return result.rows[0] ? toWorker(result.rows[0]) : null;
  }

  /** The workers of a chat, newest first. */
  async listByChat(key: AgentWorkerChatKey, limit = 50): Promise<AgentWorker[]> {
    const result = await this.pool.query<WorkerRow>(
      `SELECT * FROM agent_workers WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3
       ORDER BY created_at DESC, worker_id DESC LIMIT $4`,
      [key.accountId, key.chatType, key.chatId, limit]);
    return result.rows.map(toWorker);
  }

  async get(workerId: string): Promise<AgentWorker | null> {
    const result = await this.pool.query<WorkerRow>('SELECT * FROM agent_workers WHERE worker_id = $1', [workerId]);
    return result.rows[0] ? toWorker(result.rows[0]) : null;
  }

  /** The app worker of a worker job, or null. */
  async getByJobId(jobId: string): Promise<AgentWorker | null> {
    const result = await this.pool.query<WorkerRow>("SELECT * FROM agent_workers WHERE job_id = $1 AND kind = 'app_worker'", [jobId]);
    return result.rows[0] ? toWorker(result.rows[0]) : null;
  }

  /** A queued app worker whose job was claimed becomes running. A row in any other status is not changed. */
  async markRunningByJob(jobId: string): Promise<AgentWorker | null> {
    const result = await this.pool.query<WorkerRow>(
      "UPDATE agent_workers SET status = 'running', started_at = now() WHERE job_id = $1 AND kind = 'app_worker' AND status = 'queued' RETURNING *", [jobId]);
    return result.rows[0] ? toWorker(result.rows[0]) : null;
  }

  /**
   * The final text and the failure code of a worker job, from its stored output and its last `failed` event. Both are null when the job has
   * neither (the job did not end with a result).
   */
  async readJobResult(jobId: string): Promise<{ finalText: string | null; failureCode: string | null }> {
    const output = (await this.pool.query<{ final_text: string }>('SELECT final_text FROM agent_outputs WHERE job_id = $1', [jobId])).rows[0];
    const failed = (await this.pool.query<{ code: string | null }>(
      "SELECT event->>'code' AS code FROM agent_events WHERE job_id = $1 AND event->>'type' = 'failed' ORDER BY event_id DESC LIMIT 1", [jobId])).rows[0];
    return { finalText: output?.final_text ?? null, failureCode: failed?.code ?? null };
  }

  /**
   * The open app workers whose worker job has ended (any final job status). The normal end of a job closes its worker at once; this list is for
   * the start of the app (a job that the restart interrupted, or an end that no process wrote). It never changes a row.
   */
  async listOpenWithEndedJob(): Promise<Array<{ worker: AgentWorker; jobStatus: 'completed' | 'failed' | 'cancelled' | 'interrupted' }>> {
    const result = await this.pool.query<WorkerRow & { job_status: 'completed' | 'failed' | 'cancelled' | 'interrupted' }>(
      `SELECT w.*, j.status AS job_status FROM agent_workers w JOIN agent_jobs j ON j.job_id = w.job_id
        WHERE w.kind = 'app_worker' AND w.status IN ('queued', 'running') AND j.status IN ('completed', 'failed', 'cancelled', 'interrupted')
        ORDER BY w.created_at, w.worker_id`);
    return result.rows.map((row) => ({ worker: toWorker(row), jobStatus: row.job_status }));
  }

  /** The ended app workers that wait for their report (report_state 'pending'), oldest end first. */
  async listPendingReports(limit = 50): Promise<AgentWorker[]> {
    const result = await this.pool.query<WorkerRow>(
      `SELECT * FROM agent_workers WHERE kind = 'app_worker' AND report_state = 'pending' AND status IN ('completed', 'failed', 'interrupted')
       ORDER BY ended_at, worker_id LIMIT $1`, [limit]);
    return result.rows.map(toWorker);
  }

  /** The report of a worker will not be sent (the chain was cancelled, or the queue refused it). pending becomes failed. */
  async markReportFailed(workerId: string): Promise<boolean> {
    const result = await this.pool.query("UPDATE agent_workers SET report_state = 'failed' WHERE worker_id = $1 AND report_state = 'pending'", [workerId]);
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Sets the queued and running workers of a chat to cancelled (no report). The caller owns the transaction and holds the queue lock of the chat
   * (the job-cancel transaction). The result names the closed workers so the caller can cancel their worker jobs in the same transaction.
   */
  async cancelOpenByChat(client: Queryable, key: AgentWorkerChatKey): Promise<CancelledWorker[]> {
    const result = await client.query<{ worker_id: string; kind: AgentWorkerKind; job_id: string | null }>(
      `UPDATE agent_workers SET status = 'cancelled', ended_at = now(), report_state = NULL
       WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3 AND ${OPEN} RETURNING worker_id, kind, job_id`,
      [key.accountId, key.chatType, key.chatId]);
    return result.rows.map((row) => ({ workerId: row.worker_id, kind: row.kind, jobId: row.job_id }));
  }

  /**
   * Sets ONE open worker of a chat to cancelled (no report). Same rules as cancelOpenByChat: the caller owns the transaction and holds the queue lock
   * of the chat, and cancels the worker job (jobId) in the same transaction. Null when the worker is not open or belongs to another chat.
   */
  async cancelOpenOne(client: Queryable, key: AgentWorkerChatKey, workerId: string): Promise<CancelledWorker | null> {
    const result = await client.query<{ worker_id: string; kind: AgentWorkerKind; job_id: string | null }>(
      `UPDATE agent_workers SET status = 'cancelled', ended_at = now(), report_state = NULL
       WHERE worker_id = $4 AND account_id = $1 AND chat_type = $2 AND chat_id = $3 AND ${OPEN} RETURNING worker_id, kind, job_id`,
      [key.accountId, key.chatType, key.chatId, workerId]);
    const row = result.rows[0];
    return row ? { workerId: row.worker_id, kind: row.kind, jobId: row.job_id } : null;
  }

  /**
   * App start: every claude_subagent row that is still running becomes interrupted (the CLI process of the last run is gone). It runs before the
   * start gate opens, so no live sub-agent can be hit. Returns the count.
   */
  async interruptRunningSubagents(): Promise<number> {
    const result = await this.pool.query(
      "UPDATE agent_workers SET status = 'interrupted', ended_at = now() WHERE kind = 'claude_subagent' AND status = 'running'");
    return result.rowCount ?? 0;
  }

  /** Sets the running claude_subagent workers of a parent job to interrupted (the main Agent process was reset or the job ended). */
  async interruptOpenByParent(parentJobId: string): Promise<number> {
    const result = await this.pool.query(
      `UPDATE agent_workers SET status = 'interrupted', ended_at = now()
       WHERE parent_job_id = $1 AND kind = 'claude_subagent' AND status = 'running'`, [parentJobId]);
    return result.rowCount ?? 0;
  }
}
