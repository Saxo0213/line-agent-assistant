import { AGENT_WORKER_LIMIT_ERROR, AGENT_WORKER_QUEUE_KEY, type WritableConversationKey } from '@line-agent/contracts';
import type { AgentJob, AgentJobStatusProjection, AgentQueueKey, AgentRepository, AgentWorker, AgentWorkerRepository } from '@line-agent/database';
import type { AgentWorkerRunHooks } from './agent-service.js';

/** The part of AgentRepository that the worker service uses. */
export type AgentWorkerJobs = Pick<AgentRepository, 'attachmentChainTail' | 'failoverWaiting' | 'getJob' | 'enqueueContinuation' | 'cancelWorker' | 'cancelWorkersOfChat'>;
/** The part of AgentWorkerRepository that the worker service uses. */
export type AgentWorkerRows = Pick<AgentWorkerRepository, 'createAppWorker' | 'finish' | 'get' | 'getByJobId' | 'markRunningByJob' | 'readJobResult'
  | 'listOpenWithEndedJob' | 'listPendingReports' | 'markReportFailed' | 'listByChat'>;

export interface AgentWorkerServiceOptions {
  agents: AgentWorkerJobs;
  workers: AgentWorkerRows;
  /** Publishes the projection of a job that this service queued (the report continuation). */
  publish: (projection: AgentJobStatusProjection) => void;
  /** Starts the pump of a queue: the worker queue after start, the chat queue after a report. */
  kick: (key: AgentQueueKey) => void;
  /** Stops the worker jobs that run now (the database cancelled them already). */
  stopJobs: (jobIds: readonly string[]) => Promise<void>;
  /** The app.log line writer of the `[worker]` lines. Default console.info. A line never has task text, a MID or a chat id. */
  log?: (line: string) => void;
}

export type StartWorkerResult = { ok: true; workerId: string } | { ok: false; code: typeof AGENT_WORKER_LIMIT_ERROR };
export type StopWorkerResult = { ok: true; workerId: string; status: string } | { ok: false; code: 'not_found' };

const shortId = (id: string): string => id.slice(0, 8);

/** The first line of the prompt of a worker report job. */
export const workerReportLine = (title: string, status: string): string =>
  `[LINEJS: worker "${title.replace(/\s+/g, ' ').replace(/"/g, "'").trim()}" ${status}]`;

/**
 * The prompt of a worker report job: the marker line, then the result in a code fence. The fence is longer than any backtick run of the text.
 * The text has no fixed wording for the person: the main Agent writes the reply from the result.
 */
export function workerReportPrompt(worker: Pick<AgentWorker, 'title' | 'status' | 'resultText' | 'failureCode'>): string {
  const text = worker.resultText ?? worker.failureCode ?? '';
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  return `${workerReportLine(worker.title, worker.status)}\n${fence}\n${text === '' ? '(empty result)' : text}\n${fence}`;
}

/**
 * The app workers of the Codex main Agent (docs/architecture/agent-workers.md, kind app_worker). It starts a worker (a row and a worker job),
 * closes the row when the worker job ends, and reports the result to the main Agent in ONE continuation job of the chat of the parent job.
 * A worker never sends to LINE: only the continuation job of the main Agent does.
 */
export class AgentWorkerService implements AgentWorkerRunHooks {
  private settling: Promise<void> | null = null;
  private settleAgain = false;

  constructor(private readonly options: AgentWorkerServiceOptions) {}

  private log(line: string): void {
    try { (this.options.log ?? ((text: string) => console.info(text)))(line); } catch { /* A log failure changes nothing. */ }
  }

  /** Starts a worker for the main Agent job: the row and the worker job (queued), then the worker queue. Over a limit: `worker_limit`. */
  async start(parentJobId: string, title: string, task: string): Promise<StartWorkerResult> {
    const created = await this.options.workers.createAppWorker({ parentJobId, title, task });
    if (!created.ok) return { ok: false, code: created.code };
    this.log(`[worker] start id=${shortId(created.worker.workerId)} kind=app_worker status=queued chars=${created.worker.task.length}`);
    this.options.kick(AGENT_WORKER_QUEUE_KEY);
    return { ok: true, workerId: created.worker.workerId };
  }

  /** The workers of a chat, newest first. */
  list(chat: WritableConversationKey): Promise<AgentWorker[]> {
    return this.options.workers.listByChat(chat);
  }

  /** Cancels one worker of the chat (row and job in one transaction), then stops its process. `not_found`: no such worker in this chat. */
  async stop(chat: WritableConversationKey, workerId: string): Promise<StopWorkerResult> {
    const worker = await this.options.workers.get(workerId);
    if (!worker || worker.kind !== 'app_worker' || worker.accountId !== chat.accountId || worker.chatType !== chat.chatType || worker.chatId !== chat.chatId) {
      return { ok: false, code: 'not_found' };
    }
    const cancelled = await this.options.agents.cancelWorker(chat, workerId);
    if (cancelled.cancelled) {
      this.log(`[worker] end id=${shortId(workerId)} kind=app_worker status=cancelled chars=0`);
      for (const projection of cancelled.jobs) this.options.publish(projection);
      await this.options.stopJobs(cancelled.jobs.map((projection) => projection.jobId));
      return { ok: true, workerId, status: 'cancelled' };
    }
    return { ok: true, workerId, status: (await this.options.workers.get(workerId))?.status ?? worker.status };
  }

  /** Cancels the worker that owns this worker job (the Agent record Stop). False when the job is no worker job. */
  async stopByJobId(jobId: string): Promise<boolean> {
    const worker = await this.options.workers.getByJobId(jobId);
    if (!worker) return false;
    await this.stop({ accountId: worker.accountId, chatType: worker.chatType, chatId: worker.chatId }, worker.workerId);
    return true;
  }

  /** Cancels every open worker of a chat (rows and jobs in one transaction), then stops their processes. */
  async stopChatWorkers(chat: WritableConversationKey): Promise<void> {
    const jobs = await this.options.agents.cancelWorkersOfChat(chat);
    for (const projection of jobs) this.options.publish(projection);
    if (jobs.length > 0) {
      this.log(`[worker] end kind=app_worker status=cancelled count=${jobs.length}`);
      await this.options.stopJobs(jobs.map((projection) => projection.jobId));
    }
  }

  /** The worker job was claimed: its row becomes running. */
  async started(jobId: string): Promise<void> {
    await this.options.workers.markRunningByJob(jobId);
  }

  /** ANY job ended. A worker job closes its row from the final status of the job; any other job changes nothing. */
  async ended(jobId: string, status: AgentJob['status']): Promise<void> {
    if (status === 'queued' || status === 'running') return;
    const worker = await this.options.workers.getByJobId(jobId);
    if (worker) await this.close(worker, status);
  }

  /** Writes the end of a worker from the final status of its job. A row that is closed already (cancelled by a stop) is not changed. */
  private async close(worker: AgentWorker, jobStatus: Exclude<AgentJob['status'], 'queued' | 'running'>): Promise<void> {
    let closed: AgentWorker | null;
    if (jobStatus === 'completed') {
      const { finalText } = await this.options.workers.readJobResult(worker.jobId!);
      closed = await this.options.workers.finish(worker.workerId, 'completed', finalText ?? '', null);
    } else if (jobStatus === 'failed') {
      // The real failure code of the job stays in the row: it is the result text of a failed worker.
      const { failureCode } = await this.options.workers.readJobResult(worker.jobId!);
      const code = failureCode ?? 'failed';
      closed = await this.options.workers.finish(worker.workerId, 'failed', code, code);
    } else if (jobStatus === 'interrupted') {
      closed = await this.options.workers.finish(worker.workerId, 'interrupted', 'interrupted', 'interrupted');
    } else {
      closed = await this.options.workers.finish(worker.workerId, 'cancelled', null, null);
    }
    if (closed) this.log(`[worker] end id=${shortId(closed.workerId)} kind=app_worker status=${closed.status} chars=${closed.resultText?.length ?? 0}`);
  }

  /**
   * The start of the app: the open workers whose job ended (a job that the restart interrupted, an end that no process wrote) are closed from the
   * job status, then every report that waits is settled. A worker job that is running when the app stops becomes `interrupted` and is reported
   * once; it never runs again (a job that is not queued is not claimed).
   */
  async recover(): Promise<void> {
    for (const { worker, jobStatus } of await this.options.workers.listOpenWithEndedJob()) await this.close(worker, jobStatus);
    await this.settle();
  }

  /**
   * Settles every worker report that waits: ONE continuation job of the chain of the parent job for each report (the chain rule of the file
   * follow-up). It runs after the end of any job and at the start of the app. Calls are serialized; a call that comes while one runs makes it run again.
   */
  settle(): Promise<void> {
    if (this.settling) { this.settleAgain = true; return this.settling; }
    this.settling = (async () => {
      do {
        this.settleAgain = false;
        for (const worker of await this.options.workers.listPendingReports()) {
          // An error leaves the report pending: the next settle tries again.
          try { await this.report(worker); } catch { this.log(`[worker] report id=${shortId(worker.workerId)} kind=app_worker status=error chars=0`); }
        }
      } while (this.settleAgain);
    })().finally(() => { this.settling = null; });
    return this.settling;
  }

  /**
   * One report: the last job of the continuation chain of the parent job decides.
   * - The last job is completed or failed: ONE continuation job after it (enqueueContinuation, kind 'worker'; the job and report_state 'sent' are one transaction).
   * - The last job has not ended (queued, running, interrupted): the report waits and settles when a job ends.
   * - The last job is cancelled: no report (report_state 'failed').
   * - A failed last job with failover work that waits keeps its slot: the report waits.
   * When the queue refuses the continuation (authority, a new job in the chain) the report is dropped, unless the chain grew meanwhile (three tries at most).
   */
  private async report(worker: AgentWorker): Promise<void> {
    const drop = async (reason: string): Promise<void> => {
      if (await this.options.workers.markReportFailed(worker.workerId)) {
        this.log(`[worker] report id=${shortId(worker.workerId)} kind=app_worker status=${reason} chars=0`);
      }
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const tail = await this.options.agents.attachmentChainTail(worker.parentJobId);
      if (!tail || tail.status === 'cancelled') { await drop('chain_cancelled'); return; }
      if (tail.status !== 'completed' && tail.status !== 'failed') return;
      if (tail.status === 'failed' && await this.options.agents.failoverWaiting(tail.jobId)) return;
      const target = await this.options.agents.getJob(tail.jobId);
      if (!target || target.sourceType !== 'line') { await drop('no_chat'); return; }
      const queued = await this.options.agents.enqueueContinuation({ originJobId: tail.jobId, prompt: workerReportPrompt(worker), kind: 'worker',
        workerReport: { workerId: worker.workerId } });
      if (queued) {
        this.log(`[worker] report id=${shortId(worker.workerId)} kind=app_worker status=${worker.status} chars=${worker.resultText?.length ?? 0}`);
        this.options.publish(queued);
        this.options.kick({ accountId: target.accountId, chatType: target.chatType, chatId: target.chatId });
        return;
      }
      const again = await this.options.agents.attachmentChainTail(worker.parentJobId);
      if (again && again.jobId !== tail.jobId) continue;
      if (tail.status === 'failed' && await this.options.agents.failoverWaiting(tail.jobId)) return;
      await drop('refused');
      return;
    }
  }
}
