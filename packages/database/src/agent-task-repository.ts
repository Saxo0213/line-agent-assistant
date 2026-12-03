import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { resolveAccountRefs, toAccountRefs } from './account-ref.js';
import { CONVERSATION_TITLE_SQL, PEER_CONTACT_JOIN, SENDER_CONTACT_JOIN, SENDER_NAME_SQL } from './name-resolution.js';
import {
  AGENT_SCHEDULE_DEFAULT_TIMEZONE,
  AGENT_TASK_LIMITS,
  AGENT_TASK_OPEN_STATUSES,
  AgentScheduleRecurrenceSchema,
  AgentTaskAskSchema,
  ChatTypeSchema,
  agentTaskAskText,
  nextFireAfter,
  type AgentProvider,
  type AgentScheduleRecurrence,
  type AgentTaskAsk,
  type AgentTaskErrorCode,
  type AgentTaskStatus,
} from '@line-agent/contracts';

/** LINEJS addition to the contract codes: the open-task limit is refused with its own code. */
export type AgentTaskRepositoryErrorCode = AgentTaskErrorCode | 'limit_reached';

export class AgentTaskError extends Error {
  constructor(readonly code: AgentTaskRepositoryErrorCode, message: string) {
    super(message);
    this.name = 'AgentTaskError';
  }
}

export const AGENT_TASK_MAX_OPEN = 20;
export const AGENT_TASK_MAX_WAKES = 200;
/** The most items that the payload of one open wake holds. */
export const AGENT_TASK_WAKE_PAYLOAD_MAX = 50;
/** The most entries of one task notebook. */
export const AGENT_TASK_NOTES_MAX = 50;
const NOTE_KEY_MAX = 80;
const NOTE_VALUE_MAX = 500;
export type AgentTaskNote = { key: string; value: string; updatedAt: string };
export const AGENT_TASK_DEADLINE_DEFAULT_DAYS = 30;
export const AGENT_TASK_DEADLINE_MAX_DAYS = 90;
export const AGENT_TASK_RECURRING_MIN_MINUTES = 30;
const DAY_MS = 86_400_000;
const GOAL_MAX = AGENT_TASK_LIMITS.title;
const REQUIREMENT_TEXT_MAX = AGENT_TASK_LIMITS.doneMeans;
const STAGE_NOTE_MAX = 2_000;
const NOTE_MAX = 200;
/** Serializes the open-task count check so two concurrent creates cannot both pass the limit. */
const TASK_LIMIT_LOCK = 0x5c4ed02;
/** How many following fires a recurrence is sampled for its minimum gap. */
const GAP_SAMPLE = 100;

export type AgentTaskActor = { kind: 'agent' | 'admin' | 'system'; id?: string };
export type AgentTaskTriggerKind = 'message' | 'timer' | 'recurring' | 'deadline';
export type AgentTaskWakeReason = 'created' | 'message' | 'timer' | 'recurring' | 'deadline' | 'answer' | 'requirement' | 'drift';
export type AgentTaskCloseOutcome = 'done' | 'refused' | 'blocked' | 'canceled';
export type AgentTaskReportState = 'none' | 'pending' | 'sent' | 'failed';
export type AgentTaskEventKind = 'made' | 'edited' | 'status' | 'stage' | 'asked' | 'answered' | 'trigger' | 'wake' | 'closed';

export interface AgentTask {
  taskId: string;
  number: number;
  status: AgentTaskStatus;
  goal: string;
  doneMeans: string | null;
  limits: string | null;
  requirementRev: number;
  stageNote: string | null;
  stageAt: string | null;
  statusLine: string | null;
  nextWakeAt: string | null;
  lastActivityAt: string;
  deadlineAt: string;
  closeOutcome: AgentTaskCloseOutcome | null;
  closeNote: string | null;
  closedAt: string | null;
  reportState: AgentTaskReportState;
  provider: AgentProvider;
  wakeCount: number;
  createdByJob: string | null;
  createdAt: string;
  updatedAt: string;
}

/** The index layer of a task: one line per task. */
export interface AgentTaskIndexRow {
  number: number;
  taskId: string;
  goal: string;
  status: AgentTaskStatus;
  statusLine: string | null;
  nextWakeAt: string | null;
  lastActivityAt: string;
  deadlineAt: string;
}

export interface AgentTaskEvent {
  eventId: number;
  taskId: string;
  kind: AgentTaskEventKind;
  actor: AgentTaskActor;
  data: Record<string, unknown>;
  createdAt: string;
}

export const AgentTaskMessageFilterSchema = z
  .strictObject({
    chats: z.array(z.strictObject({ accountId: z.string().min(1), chatType: ChatTypeSchema, chatId: z.string().min(1) })).min(1).max(20).optional(),
    senders: z.array(z.string().min(1).max(100)).min(1).max(50).optional(),
    mentionAgent: z.boolean().optional(),
    replyToAgent: z.boolean().optional(),
    keywords: z.array(z.string().min(1).max(50)).min(1).max(20).optional(),
  })
  .refine((filter) => Object.values(filter).some((value) => value !== undefined), 'A message filter needs at least one field.');
export type AgentTaskMessageFilter = z.infer<typeof AgentTaskMessageFilterSchema>;

export interface AgentTaskTrigger {
  triggerId: string;
  taskId: string;
  kind: AgentTaskTriggerKind;
  enabled: boolean;
  note: string | null;
  filter: AgentTaskMessageFilter | null;
  dueAt: string | null;
  recurrence: AgentScheduleRecurrence | null;
  nextFireAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentTaskWake {
  wakeId: string;
  taskId: string;
  triggerId: string | null;
  reason: AgentTaskWakeReason;
  payload: unknown[];
  state: 'open' | 'submitted' | 'done' | 'skipped_overlap' | 'failed';
  jobId: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

/** An ask of a task and the task fields that its admin notice needs. `data` is the data of the asked event. */
export interface AgentTaskAskNotice { eventId: number; taskId: string; number: number; goal: string; data: Record<string, unknown> }
interface AskNoticeRow { event_id: string; task_id: string; data: Record<string, unknown>; number: number; goal: string }
const toAskNotice = (row: AskNoticeRow): AgentTaskAskNotice => ({ eventId: Number(row.event_id), taskId: row.task_id, number: row.number, goal: row.goal, data: row.data });

/** One message that a wake item names. */
export interface AgentTaskMessageRef { accountId: string; chatType: string; chatId: string; messageId: string }
/** The key of a message in the map that loadWakeMessages returns. */
export const taskMessageKey = (ref: AgentTaskMessageRef): string => JSON.stringify([ref.accountId, ref.chatType, ref.chatId, ref.messageId]);
/** A message as the wake prompt shows it. `gone` is true for an unsent message or a deleted source: the text must not be shown. */
export interface AgentTaskWakeMessage { text: string; senderId: string; senderName: string; chatTitle: string; occurredAt: Date; gone: boolean }

/** An open task that waits for messages, as the Jev judge reads it (listJevCandidates). */
export interface AgentTaskJevCandidate {
  taskId: string;
  number: number;
  goal: string;
  stageNote: string | null;
  notes: Array<{ key: string; value: string }>;
  triggers: Array<{ note: string | null; chatTitles: string[]; senderNames: string[] }>;
}
/** The message that the Jev judge looks at. `before` is the time of the message; `messageId` is left out of the recent messages. */
export interface AgentTaskJevMessageInput { accountId: string; chatType: string; chatId: string; messageId?: string; senderId: string; replyToMessageId: string | null; before: Date; limit: number }
export interface AgentTaskJevMessageView { at: Date; senderName: string; isAgent: boolean; text: string }
export interface AgentTaskJevMessageContext { chatTitle: string; senderName: string; quoted: AgentTaskJevMessageView | null; recent: AgentTaskJevMessageView[] }

/** The state of the drift of a message trigger: none (no drift seen), pending (moved on, waits for a good moment), woken (a drift wake was added). */
export type AgentTaskDriftState = 'none' | 'pending' | 'woken';
/** One enabled message trigger of an open task that names a chat. `senders` is null when the trigger has no sender filter. */
export interface AgentTaskDriftTarget { taskId: string; triggerId: string; senders: string[] | null; driftState: AgentTaskDriftState }
export type AgentTaskJudgmentDecision = 'reply' | 'related_info' | 'forgot_pending' | 'forgot_woken' | 'unrelated';
/** One judgment row to store. `momentGood` is null when the judge gave no moment answer. */
export interface AgentTaskJudgmentInput {
  taskId: string; accountId: string; chatType: string; chatId: string; messageId: string; decision: AgentTaskJudgmentDecision;
  replyProbability: number; forgotProbability: number; momentGood: number | null;
}
/** The probabilities that a drift wake item carries. */
export interface AgentTaskDriftJudge { reply: number; forgot: number; momentGood: number | null }
/** One judged message of a task, as the task page lists it. `at` is the message time (the judgment time when the message is gone). */
export interface AgentTaskJudgmentView {
  judgmentId: number; chatType: string; chatId: string; messageId: string; at: string; senderName: string; decision: AgentTaskJudgmentDecision;
  replyProbability: number; forgotProbability: number; momentGood: number | null; consumed: boolean; createdAt: string;
}
/** A related_info judgment that the next run of the task shows. */
export interface AgentTaskRelatedInfo extends AgentTaskMessageRef { judgmentId: number }
/** A task keeps at most this many judgment rows. */
export const AGENT_TASK_JUDGMENTS_MAX = 200;

/** The dedicated provider session of a task (design 8-1). A null external id means the next turn starts a new session. */
export interface AgentTaskSession {
  taskId: string;
  provider: AgentProvider;
  externalSessionId: string | null;
  generation: number;
  updatedAt: string;
}

export interface CreateAgentTaskInput {
  goal: string;
  doneMeans?: string;
  limits?: string;
  deadlineAt?: Date;
  provider: AgentProvider;
  actor: AgentTaskActor;
  createdByJob?: string;
  now: Date;
}

export interface SetAgentTaskTriggerInput {
  triggerId?: string;
  kind: 'message' | 'timer' | 'recurring';
  filter?: unknown;
  dueAt?: Date;
  recurrence?: unknown;
  note?: string;
}

export type ClaimWakeResult =
  | { claimed: true; wake: AgentTaskWake }
  | { claimed: false; reason: 'not_open' | 'wake_limit' };

interface TaskRow {
  task_id: string; number: number; status: AgentTaskStatus; goal: string; done_means: string | null; limits: string | null;
  requirement_rev: number; stage_note: string | null; stage_at: Date | null; status_line: string | null; next_wake_at: Date | null;
  last_activity_at: Date; deadline_at: Date; close_outcome: AgentTaskCloseOutcome | null; close_note: string | null; closed_at: Date | null;
  report_state: AgentTaskReportState; provider: AgentProvider; wake_count: number; created_by_job: string | null; created_at: Date; updated_at: Date;
}
interface EventRow { event_id: string; task_id: string; kind: AgentTaskEventKind; actor: AgentTaskActor; data: Record<string, unknown>; created_at: Date }
interface TriggerRow {
  trigger_id: string; task_id: string; kind: AgentTaskTriggerKind; enabled: boolean; note: string | null; filter: AgentTaskMessageFilter | null;
  due_at: Date | null; recurrence: AgentScheduleRecurrence | null; next_fire_at: Date | null; created_at: Date; updated_at: Date;
}
interface WakeRow {
  wake_id: string; task_id: string; trigger_id: string | null; reason: AgentTaskWakeReason; payload: unknown[]; state: AgentTaskWake['state'];
  job_id: string | null; error: string | null; created_at: Date; updated_at: Date;
}

interface SessionRow { task_id: string; provider: AgentProvider; external_session_id: string | null; generation: number; updated_at: Date }
const SESSION_COLUMNS = 'task_id, provider, external_session_id, generation, updated_at';
const toSession = (row: SessionRow): AgentTaskSession => ({
  taskId: row.task_id, provider: row.provider, externalSessionId: row.external_session_id, generation: row.generation, updatedAt: row.updated_at.toISOString(),
});

const TASK_COLUMNS = `task_id, number, status, goal, done_means, limits, requirement_rev, stage_note, stage_at, status_line, next_wake_at, last_activity_at,
  deadline_at, close_outcome, close_note, closed_at, report_state, provider, wake_count, created_by_job, created_at, updated_at`;
const TRIGGER_COLUMNS = 'trigger_id, task_id, kind, enabled, note, filter, due_at, recurrence, next_fire_at, created_at, updated_at';
const WAKE_COLUMNS = 'wake_id, task_id, trigger_id, reason, payload, state, job_id, error, created_at, updated_at';

/** An interrupted wake (the app stopped during its run) runs again at most this many times. */
const AGENT_TASK_WAKE_MAX_RETRIES = 2;

const iso = (value: Date): string => value.toISOString();
const isoOrNull = (value: Date | null): string | null => (value ? iso(value) : null);
const toTask = (row: TaskRow): AgentTask => ({
  taskId: row.task_id, number: row.number, status: row.status, goal: row.goal, doneMeans: row.done_means, limits: row.limits,
  requirementRev: row.requirement_rev, stageNote: row.stage_note, stageAt: isoOrNull(row.stage_at), statusLine: row.status_line,
  nextWakeAt: isoOrNull(row.next_wake_at), lastActivityAt: iso(row.last_activity_at), deadlineAt: iso(row.deadline_at),
  closeOutcome: row.close_outcome, closeNote: row.close_note, closedAt: isoOrNull(row.closed_at), reportState: row.report_state,
  provider: row.provider, wakeCount: row.wake_count, createdByJob: row.created_by_job, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
});
const toEvent = (row: EventRow): AgentTaskEvent => ({
  eventId: Number(row.event_id), taskId: row.task_id, kind: row.kind, actor: row.actor, data: row.data, createdAt: iso(row.created_at),
});
const toTrigger = (row: TriggerRow): AgentTaskTrigger => ({
  triggerId: row.trigger_id, taskId: row.task_id, kind: row.kind, enabled: row.enabled, note: row.note, filter: row.filter,
  dueAt: isoOrNull(row.due_at), recurrence: row.recurrence, nextFireAt: isoOrNull(row.next_fire_at), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
});
const toWake = (row: WakeRow): AgentTaskWake => ({
  wakeId: row.wake_id, taskId: row.task_id, triggerId: row.trigger_id, reason: row.reason, payload: row.payload, state: row.state,
  jobId: row.job_id, error: row.error, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
});

const invalid = (message: string): AgentTaskError => new AgentTaskError('invalid_argument', message);
const isOpen = (status: AgentTaskStatus): boolean => AGENT_TASK_OPEN_STATUSES.includes(status);

function checkText(name: string, value: string, max: number, options: { required?: boolean } = {}): void {
  if (options.required && value.trim().length === 0) throw invalid(`${name} must not be empty.`);
  if (value.length > max) throw invalid(`${name} is longer than ${max} characters.`);
}

/** Refuses a recurrence that is not a task recurrence or fires more often than the minimum gap. */
function checkTaskRecurrence(input: unknown, now: Date): AgentScheduleRecurrence {
  const parsed = AgentScheduleRecurrenceSchema.safeParse(input);
  if (!parsed.success) throw invalid(`Invalid recurrence: ${parsed.error.issues[0]?.message ?? 'unknown'}`);
  const recurrence = parsed.data;
  if (recurrence.kind === 'message' || recurrence.kind === 'once') throw invalid('A task recurrence is interval, cron, daily or weekly.');
  if (recurrence.kind === 'interval' && recurrence.everyMinutes < AGENT_TASK_RECURRING_MIN_MINUTES) {
    throw invalid(`An interval is at least ${AGENT_TASK_RECURRING_MIN_MINUTES} minutes.`);
  }
  let previous = nextFireAfter(recurrence, AGENT_SCHEDULE_DEFAULT_TIMEZONE, now);
  for (let i = 0; i < GAP_SAMPLE && previous !== null; i++) {
    const next = nextFireAfter(recurrence, AGENT_SCHEDULE_DEFAULT_TIMEZONE, previous);
    if (next === null) break;
    if (next.getTime() - previous.getTime() < AGENT_TASK_RECURRING_MIN_MINUTES * 60_000) {
      throw invalid(`A recurrence fires at most once in ${AGENT_TASK_RECURRING_MIN_MINUTES} minutes.`);
    }
    previous = next;
  }
  return recurrence;
}

/**
 * Adds a wake for a task inside the caller's transaction. When the task already has an open wake, the item joins that wake's payload;
 * otherwise a new open wake is inserted. The task row lock serializes concurrent callers, so the open-wake index is never violated.
 * Returns null when the task does not exist or is closed.
 */
export async function addWake(
  client: PoolClient,
  taskId: string,
  wake: { reason: AgentTaskWakeReason; triggerId?: string | null; payloadItem: unknown },
  now: Date,
): Promise<AgentTaskWake | null> {
  const task = await client.query<{ status: AgentTaskStatus }>('SELECT status FROM agent_tasks WHERE task_id = $1 FOR UPDATE', [taskId]);
  const status = task.rows[0]?.status;
  if (status === undefined || !isOpen(status)) return null;
  // A wake payload holds at most AGENT_TASK_WAKE_PAYLOAD_MAX items: with a full payload the oldest item (index 0) goes first.
  const folded = await client.query<WakeRow>(
    `UPDATE agent_task_wakes
     SET payload = CASE WHEN jsonb_array_length(payload) >= $4 THEN payload - 0 ELSE payload END || jsonb_build_array($2::jsonb), updated_at = $3
     WHERE task_id = $1 AND state = 'open' RETURNING ${WAKE_COLUMNS}`,
    [taskId, JSON.stringify(wake.payloadItem ?? null), now, AGENT_TASK_WAKE_PAYLOAD_MAX],
  );
  if (folded.rows[0]) return toWake(folded.rows[0]);
  const wakeId = randomUUID();
  const inserted = await client.query<WakeRow>(
    `INSERT INTO agent_task_wakes (wake_id, task_id, trigger_id, reason, payload, state, created_at, updated_at)
     VALUES ($1, $2, $3, $4, jsonb_build_array($5::jsonb), 'open', $6, $6) RETURNING ${WAKE_COLUMNS}`,
    [wakeId, taskId, wake.triggerId ?? null, wake.reason, JSON.stringify(wake.payloadItem ?? null), now],
  );
  await writeEvent(client, taskId, 'wake', { kind: 'system' }, { wakeId, reason: wake.reason }, now);
  return toWake(inserted.rows[0]!);
}

async function writeEvent(client: PoolClient, taskId: string, kind: AgentTaskEventKind, actor: AgentTaskActor, data: Record<string, unknown>, now: Date): Promise<void> {
  await client.query('INSERT INTO agent_task_events (task_id, kind, actor, data, created_at) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5)',
    [taskId, kind, JSON.stringify(actor), JSON.stringify(data), now]);
}

/** Sets next_wake_at to the earliest enabled trigger time of the task. */
async function refreshNextWake(client: PoolClient, taskId: string, now: Date): Promise<void> {
  await client.query(
    `UPDATE agent_tasks SET updated_at = $2, next_wake_at = (
       SELECT min(CASE WHEN kind = 'recurring' THEN next_fire_at ELSE due_at END) FROM agent_task_triggers
       WHERE task_id = $1 AND enabled AND kind IN ('timer', 'deadline', 'recurring'))
     WHERE task_id = $1`,
    [taskId, now],
  );
}

export class AgentTaskRepository {
  constructor(private readonly pool: Pool) {}

  private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Locks the task row. Refuses with not_found when it is missing. */
  private async lockTask(client: PoolClient, by: { taskId: string } | { number: number }): Promise<TaskRow> {
    const result = 'taskId' in by
      ? await client.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM agent_tasks WHERE task_id = $1 FOR UPDATE`, [by.taskId])
      : await client.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM agent_tasks WHERE number = $1 FOR UPDATE`, [by.number]);
    const row = result.rows[0];
    if (!row) throw new AgentTaskError('not_found', 'The task does not exist.');
    return row;
  }

  private async lockOpenTask(client: PoolClient, by: { taskId: string } | { number: number }): Promise<TaskRow> {
    const row = await this.lockTask(client, by);
    if (!isOpen(row.status)) throw new AgentTaskError('item_closed', 'The task is closed.');
    return row;
  }

  async createTask(input: CreateAgentTaskInput): Promise<AgentTask> {
    checkText('goal', input.goal, GOAL_MAX, { required: true });
    if (input.doneMeans !== undefined) checkText('doneMeans', input.doneMeans, REQUIREMENT_TEXT_MAX);
    if (input.limits !== undefined) checkText('limits', input.limits, REQUIREMENT_TEXT_MAX);
    const { now } = input;
    const deadline = input.deadlineAt ?? new Date(now.getTime() + AGENT_TASK_DEADLINE_DEFAULT_DAYS * DAY_MS);
    if (!(deadline.getTime() > now.getTime())) throw invalid('The deadline must be after now.');
    if (deadline.getTime() > now.getTime() + AGENT_TASK_DEADLINE_MAX_DAYS * DAY_MS) throw invalid(`The deadline is at most ${AGENT_TASK_DEADLINE_MAX_DAYS} days away.`);
    return this.transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [TASK_LIMIT_LOCK]);
      const open = await client.query<{ count: string }>('SELECT count(*) AS count FROM agent_tasks WHERE status = ANY($1::text[])', [[...AGENT_TASK_OPEN_STATUSES]]);
      if (Number(open.rows[0]!.count) >= AGENT_TASK_MAX_OPEN) {
        throw new AgentTaskError('limit_reached', `At most ${AGENT_TASK_MAX_OPEN} tasks are open at one time.`);
      }
      const taskId = randomUUID();
      const inserted = await client.query<TaskRow>(
        `INSERT INTO agent_tasks (task_id, status, goal, done_means, limits, last_activity_at, deadline_at, provider, created_by_job, created_at, updated_at, next_wake_at)
         VALUES ($1, 'planned', $2, $3, $4, $5, $6, $7, $8, $5, $5, $6) RETURNING ${TASK_COLUMNS}`,
        [taskId, input.goal, input.doneMeans ?? null, input.limits ?? null, now, deadline, input.provider, input.createdByJob ?? null],
      );
      await writeEvent(client, taskId, 'made', input.actor, { goal: input.goal, deadlineAt: iso(deadline), provider: input.provider }, now);
      await client.query(
        `INSERT INTO agent_task_triggers (trigger_id, task_id, kind, due_at, created_at, updated_at) VALUES ($1, $2, 'deadline', $3, $4, $4)`,
        [randomUUID(), taskId, deadline, now],
      );
      await addWake(client, taskId, { reason: 'created', payloadItem: { reason: 'created' } }, now);
      return toTask(inserted.rows[0]!);
    });
  }

  async getTask(taskId: string): Promise<AgentTask | null> {
    const result = await this.pool.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM agent_tasks WHERE task_id = $1`, [taskId]);
    return result.rows[0] ? toTask(result.rows[0]) : null;
  }

  async getTaskByNumber(number: number): Promise<AgentTask | null> {
    const result = await this.pool.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM agent_tasks WHERE number = $1`, [number]);
    return result.rows[0] ? toTask(result.rows[0]) : null;
  }

  /** Index fields only, newest activity first. The cursor comes from the previous page. */
  async listTasks(options: { status: 'open' | 'all'; cursor?: string; limit?: number }): Promise<{ items: AgentTaskIndexRow[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? AGENT_TASK_LIMITS.listPage), 1), AGENT_TASK_LIMITS.listPage);
    let cursorAt: Date | null = null;
    let cursorId: string | null = null;
    if (options.cursor !== undefined) {
      const [at, id] = Buffer.from(options.cursor, 'base64url').toString('utf8').split('|');
      const parsedAt = new Date(at ?? '');
      if (!id || Number.isNaN(parsedAt.getTime()) || !z.uuid().safeParse(id).success) throw invalid('The cursor is not valid.');
      cursorAt = parsedAt;
      cursorId = id;
    }
    const result = await this.pool.query<TaskRow>(
      `SELECT task_id, number, goal, status, status_line, next_wake_at, last_activity_at, deadline_at FROM agent_tasks
       WHERE ($1::text = 'all' OR status = ANY($2::text[]))
         AND ($3::timestamptz IS NULL OR (last_activity_at, task_id) < ($3::timestamptz, $4::uuid))
       ORDER BY last_activity_at DESC, task_id DESC LIMIT $5`,
      [options.status, [...AGENT_TASK_OPEN_STATUSES], cursorAt, cursorId, limit + 1],
    );
    const page = result.rows.slice(0, limit);
    const last = page[page.length - 1];
    const nextCursor = result.rows.length > limit && last ? Buffer.from(`${iso(last.last_activity_at)}|${last.task_id}`).toString('base64url') : null;
    return {
      items: page.map((row) => ({
        number: row.number, taskId: row.task_id, goal: row.goal, status: row.status, statusLine: row.status_line,
        nextWakeAt: isoOrNull(row.next_wake_at), lastActivityAt: iso(row.last_activity_at), deadlineAt: iso(row.deadline_at),
      })),
      nextCursor,
    };
  }

  async listEvents(taskId: string, options: { after?: number; limit?: number } = {}): Promise<AgentTaskEvent[]> {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? AGENT_TASK_LIMITS.eventsPage), 1), AGENT_TASK_LIMITS.eventsPage);
    const result = await this.pool.query<EventRow>(
      `SELECT event_id, task_id, kind, actor, data, created_at FROM agent_task_events WHERE task_id = $1 AND event_id > $2 ORDER BY event_id ASC LIMIT $3`,
      [taskId, options.after ?? 0, limit],
    );
    return result.rows.map(toEvent);
  }

  /** The newest events of the task, newest first. The limit is clamped to 1..200. */
  async listRecentEvents(taskId: string, limit: number): Promise<AgentTaskEvent[]> {
    const bounded = Math.min(Math.max(Math.trunc(Number.isFinite(limit) ? limit : 1), 1), 200);
    const result = await this.pool.query<EventRow>(
      `SELECT event_id, task_id, kind, actor, data, created_at FROM agent_task_events WHERE task_id = $1 ORDER BY event_id DESC LIMIT $2`,
      [taskId, bounded],
    );
    return result.rows.map(toEvent);
  }

  /** The questions of the task that the admin has not answered: the asked events after the last answered event, oldest first. */
  async openAsks(taskId: string): Promise<Array<{ eventId: number; text: string; ask: AgentTaskAsk | null; createdAt: string }>> {
    const result = await this.pool.query<EventRow>(
      `SELECT event_id, task_id, kind, actor, data, created_at FROM agent_task_events
       WHERE task_id = $1 AND kind = 'asked'
         AND event_id > COALESCE((SELECT max(event_id) FROM agent_task_events WHERE task_id = $1 AND kind = 'answered'), 0)
       ORDER BY event_id ASC`, [taskId]);
    return result.rows.map((row) => {
      const parsed = AgentTaskAskSchema.safeParse(row.data.ask);
      const ask = parsed.success ? parsed.data : null;
      return { eventId: Number(row.event_id), text: ask ? agentTaskAskText(ask) : String(row.data.text ?? ''), ask, createdAt: iso(row.created_at) };
    });
  }

  async updateStage(taskId: string, input: { stageNote: string; statusLine?: string; status?: AgentTaskStatus }, actor: AgentTaskActor, now: Date): Promise<AgentTask> {
    checkText('stageNote', input.stageNote, STAGE_NOTE_MAX);
    if (input.statusLine !== undefined) checkText('statusLine', input.statusLine, AGENT_TASK_LIMITS.wait);
    if (input.status !== undefined && !isOpen(input.status)) throw invalid('The status is one of planned, working, waiting or needs_you.');
    return this.transaction(async (client) => {
      const before = await this.lockOpenTask(client, { taskId });
      const status = input.status ?? before.status;
      const updated = await client.query<TaskRow>(
        `UPDATE agent_tasks SET stage_note = $2, stage_at = $3, status = $4, status_line = COALESCE($5, status_line), last_activity_at = $3, updated_at = $3
         WHERE task_id = $1 RETURNING ${TASK_COLUMNS}`,
        [taskId, input.stageNote, now, status, input.statusLine ?? null],
      );
      const changed = status !== before.status;
      await writeEvent(client, taskId, changed ? 'status' : 'stage', actor,
        { stageNote: input.stageNote, ...(input.statusLine !== undefined ? { statusLine: input.statusLine } : {}), ...(changed ? { from: before.status, to: status } : {}) }, now);
      return toTask(updated.rows[0]!);
    });
  }

  async updateRequirement(taskId: string, input: { goal?: string; doneMeans?: string | null; limits?: string | null }, actor: AgentTaskActor, now: Date): Promise<AgentTask> {
    if (input.goal !== undefined) checkText('goal', input.goal, GOAL_MAX, { required: true });
    if (input.doneMeans) checkText('doneMeans', input.doneMeans, REQUIREMENT_TEXT_MAX);
    if (input.limits) checkText('limits', input.limits, REQUIREMENT_TEXT_MAX);
    const changed = (['goal', 'doneMeans', 'limits'] as const).filter((key) => input[key] !== undefined);
    if (changed.length === 0) throw invalid('A requirement change names at least one field.');
    return this.transaction(async (client) => {
      const before = await this.lockOpenTask(client, { taskId });
      const updated = await client.query<TaskRow>(
        `UPDATE agent_tasks SET goal = $2, done_means = $3, limits = $4, requirement_rev = requirement_rev + 1, last_activity_at = $5, updated_at = $5
         WHERE task_id = $1 RETURNING ${TASK_COLUMNS}`,
        [taskId, input.goal ?? before.goal, input.doneMeans === undefined ? before.done_means : input.doneMeans, input.limits === undefined ? before.limits : input.limits, now],
      );
      const task = toTask(updated.rows[0]!);
      await writeEvent(client, taskId, 'edited', actor, { changed, requirementRev: task.requirementRev }, now);
      await addWake(client, taskId, { reason: 'requirement', payloadItem: { reason: 'requirement', changed, requirementRev: task.requirementRev } }, now);
      return task;
    });
  }

  async answer(taskNumber: number, text: string, actor: AgentTaskActor, now: Date): Promise<AgentTask> {
    checkText('text', text, AGENT_TASK_LIMITS.text, { required: true });
    return this.transaction(async (client) => {
      const before = await this.lockOpenTask(client, { number: taskNumber });
      // The wake limit asks the admin whether to continue: the answer to that question approves another full set of wakes.
      let resetWakes = false;
      if (before.status === 'needs_you') {
        const latest = await client.query<{ data: Record<string, unknown> }>(
          `SELECT data FROM agent_task_events WHERE task_id = $1 AND kind = 'asked' ORDER BY event_id DESC LIMIT 1`, [before.task_id]);
        resetWakes = latest.rows[0]?.data.limit === 'wakes';
      }
      const updated = await client.query<TaskRow>(
        `UPDATE agent_tasks SET status = 'working', wake_count = CASE WHEN $3 THEN 0 ELSE wake_count END, last_activity_at = $2, updated_at = $2
         WHERE task_id = $1 RETURNING ${TASK_COLUMNS}`,
        [before.task_id, now, resetWakes],
      );
      await writeEvent(client, before.task_id, 'answered', actor, { text }, now);
      await addWake(client, before.task_id, { reason: 'answer', payloadItem: { reason: 'answer', text } }, now);
      return toTask(updated.rows[0]!);
    });
  }

  async listNotes(taskId: string): Promise<AgentTaskNote[]> {
    return this.readNotes(this.pool, taskId);
  }

  private async readNotes(db: Pick<PoolClient, 'query'>, taskId: string): Promise<AgentTaskNote[]> {
    const rows = await db.query<{ key: string; value: string; updated_at: Date }>(
      'SELECT key, value, updated_at FROM agent_task_notes WHERE task_id = $1 ORDER BY created_at, key', [taskId]);
    return rows.rows.map((row) => ({ key: row.key, value: row.value, updatedAt: iso(row.updated_at) }));
  }

  /** Writes one notebook entry; the same key replaces the entry. Notes write no events. */
  async setNote(taskId: string, key: string, value: string, _actor: AgentTaskActor, now: Date): Promise<AgentTaskNote[]> {
    const noteKey = key.trim();
    const noteValue = value.trim();
    checkText('key', noteKey, NOTE_KEY_MAX, { required: true });
    checkText('value', noteValue, NOTE_VALUE_MAX, { required: true });
    return this.transaction(async (client) => {
      await this.lockOpenTask(client, { taskId });
      const existing = await client.query('SELECT 1 FROM agent_task_notes WHERE task_id = $1 AND key = $2', [taskId, noteKey]);
      if (existing.rowCount === 0) {
        const count = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM agent_task_notes WHERE task_id = $1', [taskId]);
        if (count.rows[0]!.n >= AGENT_TASK_NOTES_MAX) {
          throw new AgentTaskError('limit_reached', `A task notebook has at most ${AGENT_TASK_NOTES_MAX} entries. Remove or merge entries first.`);
        }
      }
      await client.query(
        `INSERT INTO agent_task_notes (task_id, key, value, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)
         ON CONFLICT (task_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
        [taskId, noteKey, noteValue, now]);
      await client.query('UPDATE agent_tasks SET last_activity_at = $2 WHERE task_id = $1', [taskId, now]);
      return this.readNotes(client, taskId);
    });
  }

  async removeNote(taskId: string, key: string, _actor: AgentTaskActor, now: Date): Promise<AgentTaskNote[]> {
    return this.transaction(async (client) => {
      await this.lockOpenTask(client, { taskId });
      const removed = await client.query('DELETE FROM agent_task_notes WHERE task_id = $1 AND key = $2', [taskId, key.trim()]);
      if (removed.rowCount === 0) throw new AgentTaskError('not_found', 'The notebook entry does not exist.');
      await client.query('UPDATE agent_tasks SET last_activity_at = $2 WHERE task_id = $1', [taskId, now]);
      return this.readNotes(client, taskId);
    });
  }

  /** Moves the task to needs_you and returns the question as plain text for the admin. */
  async ask(taskId: string, ask: AgentTaskAsk, actor: AgentTaskActor, now: Date): Promise<{ task: AgentTask; text: string }> {
    const parsed = AgentTaskAskSchema.safeParse(ask);
    if (!parsed.success) throw invalid(`Invalid ask: ${parsed.error.issues[0]?.message ?? 'unknown'}`);
    return this.transaction(async (client) => {
      await this.lockOpenTask(client, { taskId });
      const updated = await client.query<TaskRow>(
        `UPDATE agent_tasks SET status = 'needs_you', last_activity_at = $2, updated_at = $2 WHERE task_id = $1 RETURNING ${TASK_COLUMNS}`,
        [taskId, now],
      );
      await writeEvent(client, taskId, 'asked', actor, { ask: parsed.data }, now);
      return { task: toTask(updated.rows[0]!), text: agentTaskAskText(parsed.data) };
    });
  }

  async closeTask(taskId: string, input: { outcome: AgentTaskCloseOutcome; closeNote: string }, actor: AgentTaskActor, now: Date): Promise<AgentTask> {
    if (!['done', 'refused', 'blocked', 'canceled'].includes(input.outcome)) throw invalid('The outcome is done, refused, blocked or canceled.');
    checkText('closeNote', input.closeNote, AGENT_TASK_LIMITS.text);
    return this.transaction(async (client) => {
      await this.lockOpenTask(client, { taskId });
      const updated = await client.query<TaskRow>(
        `UPDATE agent_tasks SET status = $2, close_outcome = $3, close_note = $4, closed_at = $5, report_state = 'pending', next_wake_at = NULL,
           last_activity_at = $5, updated_at = $5 WHERE task_id = $1 RETURNING ${TASK_COLUMNS}`,
        [taskId, input.outcome === 'done' ? 'done' : 'canceled', input.outcome, input.closeNote, now],
      );
      await client.query('UPDATE agent_task_triggers SET enabled = false, updated_at = $2 WHERE task_id = $1 AND enabled', [taskId, now]);
      await client.query(`UPDATE agent_task_wakes SET state = 'failed', error = 'task_closed', updated_at = $2 WHERE task_id = $1 AND state = 'open'`, [taskId, now]);
      await writeEvent(client, taskId, 'closed', actor, { outcome: input.outcome, closeNote: input.closeNote }, now);
      return toTask(updated.rows[0]!);
    });
  }

  async listTriggers(taskId: string): Promise<AgentTaskTrigger[]> {
    const result = await this.pool.query<TriggerRow>(`SELECT ${TRIGGER_COLUMNS} FROM agent_task_triggers WHERE task_id = $1 ORDER BY created_at ASC, trigger_id ASC`, [taskId]);
    return result.rows.map(toTrigger);
  }

  async setTrigger(taskId: string, input: SetAgentTaskTriggerInput, actor: AgentTaskActor, now: Date): Promise<AgentTaskTrigger> {
    if ((input.kind as string) === 'deadline') throw invalid('The deadline trigger is set by the system.');
    if (input.note !== undefined) checkText('note', input.note, NOTE_MAX);
    // Each kind takes only its own fields.
    const extra = (input.kind !== 'message' && input.filter !== undefined) || (input.kind !== 'timer' && input.dueAt !== undefined) || (input.kind !== 'recurring' && input.recurrence !== undefined);
    if (extra) throw invalid(`A ${input.kind} trigger does not take the fields of another kind.`);
    return this.transaction(async (client) => {
      const task = await this.lockOpenTask(client, { taskId });
      let filter: AgentTaskMessageFilter | null = null;
      let dueAt: Date | null = null;
      let recurrence: AgentScheduleRecurrence | null = null;
      let nextFireAt: Date | null = null;
      if (input.kind === 'message') {
        const parsed = AgentTaskMessageFilterSchema.safeParse(input.filter);
        if (!parsed.success) throw invalid(`Invalid filter: ${parsed.error.issues[0]?.message ?? 'unknown'}`);
        filter = await withChatAccountRefs(client, parsed.data);
      } else if (input.kind === 'timer') {
        if (!input.dueAt) throw invalid('A timer needs dueAt.');
        if (!(input.dueAt.getTime() > now.getTime())) throw invalid('The timer time must be after now.');
        if (input.dueAt.getTime() > task.deadline_at.getTime()) throw invalid('The timer time must not be after the task deadline.');
        dueAt = input.dueAt;
      } else {
        recurrence = checkTaskRecurrence(input.recurrence, now);
        nextFireAt = nextFireAfter(recurrence, AGENT_SCHEDULE_DEFAULT_TIMEZONE, now);
        if (nextFireAt === null || nextFireAt.getTime() > task.deadline_at.getTime()) throw invalid('The recurrence has no fire time before the task deadline.');
      }
      // A JSON null would be stored as a jsonb value, not as SQL NULL, so absent values are passed as plain null.
      const values = [filter === null ? null : JSON.stringify(filter), dueAt, recurrence === null ? null : JSON.stringify(recurrence), nextFireAt, input.note ?? null, now];
      let row: TriggerRow | undefined;
      if (input.triggerId !== undefined) {
        const existing = await client.query<{ kind: AgentTaskTriggerKind }>('SELECT kind FROM agent_task_triggers WHERE trigger_id = $1 AND task_id = $2 FOR UPDATE', [input.triggerId, taskId]);
        if (!existing.rows[0]) throw new AgentTaskError('not_found', 'The trigger does not exist.');
        if (existing.rows[0].kind === 'deadline') throw invalid('The deadline trigger is set by the system.');
        row = (await client.query<TriggerRow>(
          `UPDATE agent_task_triggers SET kind = $7, enabled = true, filter = $1::jsonb, due_at = $2, recurrence = $3::jsonb, next_fire_at = $4, note = $5, updated_at = $6,
             drift_state = 'none'
           WHERE trigger_id = $8 RETURNING ${TRIGGER_COLUMNS}`,
          [...values, input.kind, input.triggerId],
        )).rows[0];
      } else {
        row = (await client.query<TriggerRow>(
          `INSERT INTO agent_task_triggers (filter, due_at, recurrence, next_fire_at, note, created_at, updated_at, kind, trigger_id, task_id)
           VALUES ($1::jsonb, $2, $3::jsonb, $4, $5, $6, $6, $7, $8, $9) RETURNING ${TRIGGER_COLUMNS}`,
          [...values, input.kind, randomUUID(), taskId],
        )).rows[0];
      }
      const trigger = toTrigger(row!);
      await client.query('UPDATE agent_tasks SET last_activity_at = $2 WHERE task_id = $1', [taskId, now]);
      await refreshNextWake(client, taskId, now);
      await writeEvent(client, taskId, 'trigger', actor, { action: input.triggerId !== undefined ? 'updated' : 'added', triggerId: trigger.triggerId, kind: trigger.kind }, now);
      return trigger;
    });
  }

  async removeTrigger(triggerId: string, actor: AgentTaskActor, now: Date): Promise<AgentTaskTrigger> {
    return this.transaction(async (client) => {
      const owner = await client.query<{ task_id: string }>('SELECT task_id FROM agent_task_triggers WHERE trigger_id = $1', [triggerId]);
      if (!owner.rows[0]) throw new AgentTaskError('not_found', 'The trigger does not exist.');
      const taskId = owner.rows[0].task_id;
      await this.lockOpenTask(client, { taskId });
      const found = await client.query<TriggerRow>(`SELECT ${TRIGGER_COLUMNS} FROM agent_task_triggers WHERE trigger_id = $1 FOR UPDATE`, [triggerId]);
      if (!found.rows[0]) throw new AgentTaskError('not_found', 'The trigger does not exist.');
      if (found.rows[0].kind === 'deadline') throw invalid('The deadline trigger is removed by the system.');
      await client.query('DELETE FROM agent_task_triggers WHERE trigger_id = $1', [triggerId]);
      await client.query('UPDATE agent_tasks SET last_activity_at = $2 WHERE task_id = $1', [taskId, now]);
      await refreshNextWake(client, taskId, now);
      await writeEvent(client, taskId, 'trigger', actor, { action: 'removed', triggerId, kind: found.rows[0].kind }, now);
      return toTrigger(found.rows[0]);
    });
  }

  /** Submits an open wake to a job. At the wake limit the task goes to needs_you and the wake is not submitted. */
  async claimWake(wakeId: string, jobId: string, now: Date): Promise<ClaimWakeResult> {
    return this.transaction(async (client) => {
      const owner = await client.query<{ task_id: string }>('SELECT task_id FROM agent_task_wakes WHERE wake_id = $1', [wakeId]);
      if (!owner.rows[0]) return { claimed: false, reason: 'not_open' };
      // Lock order is task, then wake, as in addWake.
      const task = await this.lockTask(client, { taskId: owner.rows[0].task_id });
      const wake = await client.query<WakeRow>(`SELECT ${WAKE_COLUMNS} FROM agent_task_wakes WHERE wake_id = $1 FOR UPDATE`, [wakeId]);
      if (!wake.rows[0] || wake.rows[0].state !== 'open' || !isOpen(task.status)) return { claimed: false, reason: 'not_open' };
      if (task.wake_count >= AGENT_TASK_MAX_WAKES) {
        await client.query(`UPDATE agent_task_wakes SET state = 'failed', error = 'wake_limit', updated_at = $2 WHERE wake_id = $1`, [wakeId, now]);
        await client.query(`UPDATE agent_tasks SET status = 'needs_you', last_activity_at = $2, updated_at = $2 WHERE task_id = $1`, [task.task_id, now]);
        await writeEvent(client, task.task_id, 'asked', { kind: 'system' }, { text: 'wake limit reached', limit: 'wakes' }, now);
        return { claimed: false, reason: 'wake_limit' };
      }
      const claimed = await client.query<WakeRow>(
        `UPDATE agent_task_wakes SET state = 'submitted', job_id = $2, updated_at = $3 WHERE wake_id = $1 RETURNING ${WAKE_COLUMNS}`,
        [wakeId, jobId, now],
      );
      await client.query('UPDATE agent_tasks SET wake_count = wake_count + 1, last_activity_at = $2, updated_at = $2 WHERE task_id = $1', [task.task_id, now]);
      return { claimed: true, wake: toWake(claimed.rows[0]!) };
    });
  }

  /** Ends a submitted wake. Returns false when the wake is not submitted. */
  async finishWake(wakeId: string, state: 'done' | 'failed', error?: string, now: Date = new Date()): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE agent_task_wakes SET state = $2, error = $3, updated_at = $4 WHERE wake_id = $1 AND state = 'submitted'`,
      [wakeId, state, error ?? null, now],
    );
    const ended = (result.rowCount ?? 0) > 0;
    if (ended && state === 'failed' && error === 'interrupted') await this.retryInterruptedWake(wakeId, now);
    return ended;
  }

  /**
   * Runs the items of a wake again after the app stopped during its run. The wake must be failed with the error `interrupted`.
   * One new wake is added through addWake (the items join an open wake of the task when one exists). Each item carries `retry: n`
   * (previous retry + 1). A wake that was already retried twice gets no new wake. Returns the wake that holds the new items, or null.
   */
  async retryInterruptedWake(wakeId: string, now: Date = new Date()): Promise<AgentTaskWake | null> {
    return this.transaction(async (client) => {
      const found = await client.query<WakeRow>(`SELECT ${WAKE_COLUMNS} FROM agent_task_wakes WHERE wake_id = $1 AND state = 'failed' AND error = 'interrupted' FOR UPDATE`, [wakeId]);
      const original = found.rows[0];
      if (!original || !Array.isArray(original.payload) || original.payload.length === 0) return null;
      const retryOf = (item: unknown): number => {
        const value = typeof item === 'object' && item !== null ? (item as { retry?: unknown }).retry : undefined;
        return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0;
      };
      const next = Math.max(...original.payload.map(retryOf)) + 1;
      if (next > AGENT_TASK_WAKE_MAX_RETRIES) return null;
      let wake: AgentTaskWake | null = null;
      for (const item of original.payload) {
        const retried = typeof item === 'object' && item !== null && !Array.isArray(item) ? { ...(item as Record<string, unknown>), retry: next } : { item, retry: next };
        wake = await addWake(client, original.task_id, { reason: original.reason, triggerId: original.trigger_id, payloadItem: retried }, now) ?? wake;
      }
      return wake;
    });
  }

  /**
   * Ends the submitted wake that a task job serves. A completed job ends it as done; any other end is failed, with the job status as the error.
   * The wake id comes from the request id of the job (`task-wake:<wakeId>`, or `task-wake:<wakeId>:continue:<jobId>` for a continuation),
   * and the wake then names this job. Returns false when the job is no task job or its wake is not submitted.
   */
  async finishWakeForJob(jobId: string, state: 'done' | 'failed', error?: string, now: Date = new Date()): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE agent_task_wakes w SET state = $2, error = $3, updated_at = $4, job_id = $1
       FROM agent_jobs j
       WHERE j.job_id = $1 AND j.source_type = 'task' AND j.source_request_id LIKE 'task-wake:%'
         AND w.wake_id::text = split_part(substr(j.source_request_id, length('task-wake:') + 1), ':', 1)
         AND w.state = 'submitted' RETURNING w.wake_id`,
      [jobId, state, error ?? null, now],
    );
    const wakeId = result.rows[0]?.wake_id as string | undefined;
    if (wakeId && state === 'failed' && error === 'interrupted') await this.retryInterruptedWake(wakeId, now);
    return (result.rowCount ?? 0) > 0;
  }

  /** The provider session row of a task, or null when the task has none yet. */
  async getSession(taskId: string): Promise<AgentTaskSession | null> {
    const result = await this.pool.query<SessionRow>(`SELECT ${SESSION_COLUMNS} FROM agent_task_sessions WHERE task_id = $1`, [taskId]);
    return result.rows[0] ? toSession(result.rows[0]) : null;
  }

  /**
   * Stores the provider session id after a successful turn. The row is created when missing. It matches only when the provider and the
   * generation are current, so a session that a provider change reset in between is never overwritten. Returns true when the id is stored.
   */
  async bindSession(taskId: string, provider: AgentProvider, externalSessionId: string, generation: number, now: Date = new Date()): Promise<boolean> {
    await this.pool.query(
      `INSERT INTO agent_task_sessions (task_id, provider, updated_at) VALUES ($1, $2, $3) ON CONFLICT (task_id) DO NOTHING`, [taskId, provider, now]);
    const result = await this.pool.query(
      `UPDATE agent_task_sessions SET external_session_id = $3, updated_at = $5 WHERE task_id = $1 AND provider = $2 AND generation = $4`,
      [taskId, provider, externalSessionId, generation, now]);
    return (result.rowCount ?? 0) > 0;
  }

  /** Forgets the stored session id. It matches only the expected id, so a newer bound session is never cleared. Returns true when a row changed. */
  async clearSession(taskId: string, expectedExternalSessionId: string, now: Date = new Date()): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE agent_task_sessions SET external_session_id = NULL, updated_at = $3 WHERE task_id = $1 AND external_session_id = $2`,
      [taskId, expectedExternalSessionId, now]);
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Starts the session of a task again when the provider changes: new provider, no session id, next generation. A task without a session row
   * gets one. Returns true when the row was reset, false when the provider is the same.
   */
  async resetSessionForProvider(taskId: string, provider: AgentProvider, now: Date = new Date()): Promise<boolean> {
    await this.pool.query(
      `INSERT INTO agent_task_sessions (task_id, provider, updated_at) VALUES ($1, $2, $3) ON CONFLICT (task_id) DO NOTHING`, [taskId, provider, now]);
    const result = await this.pool.query(
      `UPDATE agent_task_sessions SET provider = $2, external_session_id = NULL, generation = generation + 1, updated_at = $3
       WHERE task_id = $1 AND provider <> $2`,
      [taskId, provider, now]);
    return (result.rowCount ?? 0) > 0;
  }

  async listWakes(taskId: string): Promise<AgentTaskWake[]> {
    const result = await this.pool.query<WakeRow>(`SELECT ${WAKE_COLUMNS} FROM agent_task_wakes WHERE task_id = $1 ORDER BY created_at ASC, wake_id ASC`, [taskId]);
    return result.rows.map(toWake);
  }

  /** Enabled triggers whose time has come, on open tasks, oldest first. */
  async dueTriggers(now: Date): Promise<AgentTaskTrigger[]> {
    const result = await this.pool.query<TriggerRow>(
      `SELECT ${TRIGGER_COLUMNS.split(', ').map((column) => `t.${column}`).join(', ')} FROM agent_task_triggers t JOIN agent_tasks k ON k.task_id = t.task_id
       WHERE t.enabled AND k.status = ANY($2::text[])
         AND ((t.kind IN ('timer', 'deadline') AND t.due_at <= $1) OR (t.kind = 'recurring' AND t.next_fire_at <= $1))
       ORDER BY COALESCE(t.due_at, t.next_fire_at) ASC, t.trigger_id ASC`,
      [now, [...AGENT_TASK_OPEN_STATUSES]],
    );
    return result.rows.map(toTrigger);
  }

  /**
   * Fires a due trigger: adds a wake, then disables a timer or deadline trigger, or moves a recurring trigger to its next time.
   * Returns null when the trigger is gone, not due, disabled, or its task is closed.
   */
  async fireTrigger(triggerId: string, now: Date): Promise<AgentTaskWake | null> {
    return this.transaction(async (client) => {
      const owner = await client.query<{ task_id: string }>('SELECT task_id FROM agent_task_triggers WHERE trigger_id = $1', [triggerId]);
      if (!owner.rows[0]) return null;
      const taskId = owner.rows[0].task_id;
      const task = await this.lockTask(client, { taskId });
      if (!isOpen(task.status)) return null;
      const found = await client.query<TriggerRow>(`SELECT ${TRIGGER_COLUMNS} FROM agent_task_triggers WHERE trigger_id = $1 FOR UPDATE`, [triggerId]);
      const trigger = found.rows[0];
      if (!trigger || !trigger.enabled) return null;
      const dueAt = trigger.kind === 'recurring' ? trigger.next_fire_at : trigger.due_at;
      if (trigger.kind === 'message' || !dueAt || dueAt.getTime() > now.getTime()) return null;
      let wake: AgentTaskWake | null;
      const overlap = trigger.kind === 'recurring' && (await client.query(
        `SELECT 1 FROM agent_task_wakes WHERE task_id = $1 AND state = 'open' AND payload @> jsonb_build_array(jsonb_build_object('triggerId', $2::text))`,
        [taskId, triggerId])).rowCount === 1;
      if (overlap) {
        // The open wake already holds an item of this recurring trigger: no second item. A skipped_overlap row is the record, and the trigger moves on.
        wake = toWake((await client.query<WakeRow>(
          `INSERT INTO agent_task_wakes (wake_id, task_id, trigger_id, reason, payload, state, created_at, updated_at)
           VALUES ($1, $2, $3, 'recurring', '[]'::jsonb, 'skipped_overlap', $4, $4) RETURNING ${WAKE_COLUMNS}`,
          [randomUUID(), taskId, triggerId, now])).rows[0]!);
      } else {
        wake = await addWake(client, taskId, { reason: trigger.kind, triggerId, payloadItem: { reason: trigger.kind, triggerId, dueAt: iso(dueAt) } }, now);
      }
      if (!wake) return null;
      if (trigger.kind === 'recurring' && trigger.recurrence) {
        const next = nextFireAfter(trigger.recurrence, AGENT_SCHEDULE_DEFAULT_TIMEZONE, now);
        const keep = next !== null && next.getTime() <= task.deadline_at.getTime();
        await client.query('UPDATE agent_task_triggers SET enabled = $2, next_fire_at = $3, updated_at = $4 WHERE trigger_id = $1', [triggerId, keep, keep ? next : null, now]);
      } else {
        await client.query('UPDATE agent_task_triggers SET enabled = false, updated_at = $2 WHERE trigger_id = $1', [triggerId, now]);
      }
      await refreshNextWake(client, taskId, now);
      await writeEvent(client, taskId, 'trigger', { kind: 'system' }, { action: 'fired', triggerId, kind: trigger.kind }, now);
      return wake;
    });
  }

  /** Open wakes of open tasks that have no submitted wake, oldest first. A task runs one wake at a time. */
  async openWakesToDispatch(limit: number): Promise<AgentTaskWake[]> {
    const result = await this.pool.query<WakeRow>(
      `SELECT ${WAKE_COLUMNS.split(', ').map((column) => `w.${column}`).join(', ')} FROM agent_task_wakes w JOIN agent_tasks k ON k.task_id = w.task_id
       WHERE w.state = 'open' AND k.status = ANY($1::text[])
         AND NOT EXISTS (SELECT 1 FROM agent_task_wakes s WHERE s.task_id = w.task_id AND s.state = 'submitted')
       ORDER BY w.created_at ASC, w.wake_id ASC LIMIT $2`,
      [[...AGENT_TASK_OPEN_STATUSES], Math.max(1, Math.trunc(limit))]);
    return result.rows.map(toWake);
  }

  /** Submitted wakes with the status of their job (null when the job row is missing), for the reconcile. */
  async submittedWakes(): Promise<Array<{ wake: AgentTaskWake; jobStatus: string | null }>> {
    const result = await this.pool.query<WakeRow & { job_status: string | null }>(
      `SELECT ${WAKE_COLUMNS.split(', ').map((column) => `w.${column}`).join(', ')}, j.status AS job_status FROM agent_task_wakes w
       LEFT JOIN agent_jobs j ON j.job_id = w.job_id WHERE w.state = 'submitted' ORDER BY w.created_at ASC, w.wake_id ASC`);
    return result.rows.map((row) => ({ wake: toWake(row), jobStatus: row.job_status }));
  }

  /** Open tasks past their deadline whose deadline trigger has fired and that have no open and no submitted wake. */
  async tasksPastDeadline(now: Date): Promise<AgentTask[]> {
    const result = await this.pool.query<TaskRow>(
      `SELECT ${TASK_COLUMNS} FROM agent_tasks k WHERE k.status = ANY($1::text[]) AND k.deadline_at <= $2
         AND EXISTS (SELECT 1 FROM agent_task_triggers t WHERE t.task_id = k.task_id AND t.kind = 'deadline' AND NOT t.enabled)
         AND NOT EXISTS (SELECT 1 FROM agent_task_wakes w WHERE w.task_id = k.task_id AND w.state IN ('open', 'submitted'))
       ORDER BY k.deadline_at ASC, k.task_id ASC`,
      [[...AGENT_TASK_OPEN_STATUSES], now]);
    return result.rows.map(toTask);
  }

  /** The messages that the message items of a wake name, read now. A message that does not exist is missing from the map. */
  async loadWakeMessages(refs: readonly AgentTaskMessageRef[]): Promise<Map<string, AgentTaskWakeMessage>> {
    const found = new Map<string, AgentTaskWakeMessage>();
    if (refs.length === 0) return found;
    // The sender name and the chat title come from the shared name resolution, as captureScheduleForward reads them (aliases m, la, c, cm).
    const result = await this.pool.query<{ account_id: string; chat_type: string; chat_id: string; message_id: string; text: string; occurred_at: Date;
      gone: boolean; sender_id: string; sender_name: string | null; title: string }>(
      `SELECT m.account_id, m.chat_type, m.chat_id, m.message_id, COALESCE(m.text_content, '') text, m.occurred_at, m.sender_id,
         (COALESCE(m.content->>'type', '') = 'unsent' OR m.raw ? 'sourceDeleted') gone,
         ${SENDER_NAME_SQL} sender_name, COALESCE(c.title, '') title
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS r(account_id, chat_type, chat_id, message_id)
       JOIN messages m ON m.account_id = r.account_id AND m.chat_type = r.chat_type AND m.chat_id = r.chat_id AND m.message_id = r.message_id
       JOIN line_accounts la ON la.account_id = m.account_id
       LEFT JOIN conversations c ON c.account_id = m.account_id AND c.chat_type = m.chat_type AND c.chat_id = m.chat_id
       LEFT JOIN conversation_members cm ON cm.account_id = m.account_id AND cm.chat_type = m.chat_type AND cm.chat_id = m.chat_id AND cm.member_id = m.sender_id
       ${SENDER_CONTACT_JOIN}
       ${PEER_CONTACT_JOIN}`,
      [refs.map((ref) => ref.accountId), refs.map((ref) => ref.chatType), refs.map((ref) => ref.chatId), refs.map((ref) => ref.messageId)]);
    for (const row of result.rows) {
      found.set(taskMessageKey({ accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id, messageId: row.message_id }),
        { text: row.text, senderId: row.sender_id, senderName: row.sender_name || row.sender_id, chatTitle: row.title, occurredAt: row.occurred_at, gone: row.gone });
    }
    return found;
  }

  /** Read-only: true when a message that is not stored yet matches an enabled message trigger of an open task. See matchesOpenTaskTrigger. */
  matchesOpenTaskTrigger(probe: TaskTriggerProbe): Promise<boolean> { return matchesOpenTaskTrigger(this.pool, probe); }

  /** Read-only: the open tasks (with the first matching trigger of each) that a message that is not stored yet matches by the rules. */
  matchOpenTaskTriggers(probe: TaskTriggerProbe): Promise<Array<{ taskId: string; triggerId: string }>> { return matchOpenTaskTriggers(this.pool, probe); }

  /** True when the account is the AGENT account (only its messages are watched). */
  async isAgentAccount(accountId: string): Promise<boolean> {
    return ((await this.pool.query(`SELECT 1 FROM line_accounts WHERE account_id = $1 AND product_role = 'AGENT'`, [accountId])).rowCount ?? 0) > 0;
  }

  /** Read-only rules match of one stored message. See matchStoredMessageTriggers. */
  matchStoredMessage(source: TaskCaptureSource, options?: { triggerNotAfterMessage?: boolean }): Promise<Array<{ taskId: string; triggerId: string }>> { return matchStoredMessageTriggers(this.pool, source, options); }

  /** Adds one message wake outside the ingress. See addMessageWake. */
  addMessageWake(taskId: string, source: TaskCaptureSource, options: { triggerId?: string; judge: TaskMessageJudge; triggerNotAfterMessage?: boolean; chatAnswered?: boolean }): Promise<AgentTaskWake | null> {
    return addMessageWake(this.pool, taskId, source, options);
  }

  /**
   * The enabled message triggers of open tasks whose filter names this chat (a trigger without a chat list names no chat). One entry for each
   * trigger, with its drift state. Read-only.
   */
  async driftTargets(chat: { accountId: string; chatType: string; chatId: string }): Promise<AgentTaskDriftTarget[]> {
    const rows = (await this.pool.query<{ trigger_id: string; task_id: string; filter: unknown; drift_state: AgentTaskDriftState }>(
      `SELECT t.trigger_id, t.task_id, t.filter, t.drift_state FROM agent_task_triggers t JOIN agent_tasks k ON k.task_id = t.task_id
       WHERE t.kind = 'message' AND t.enabled AND k.status = ANY($1::text[]) ORDER BY t.task_id, t.created_at, t.trigger_id`,
      [[...AGENT_TASK_OPEN_STATUSES]])).rows;
    const targets: AgentTaskDriftTarget[] = [];
    const refs = await refsResolvingTo(this.pool, rows.map((row) => row.filter), chat.accountId);
    for (const row of rows) {
      const filter = AgentTaskMessageFilterSchema.safeParse(row.filter);
      if (!filter.success || !filter.data.chats?.some((item) => refs.has(item.accountId) && item.chatType === chat.chatType && item.chatId === chat.chatId)) continue;
      targets.push({ taskId: row.task_id, triggerId: row.trigger_id, senders: filter.data.senders ?? null, driftState: row.drift_state });
    }
    return targets;
  }

  /** Moves the drift state of an enabled message trigger from `from` to `to` in one conditional update. Returns false when the state was not `from`. */
  async setDriftState(triggerId: string, from: AgentTaskDriftState, to: AgentTaskDriftState, now: Date = new Date()): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE agent_task_triggers SET drift_state = $3, updated_at = $4 WHERE trigger_id = $1 AND kind = 'message' AND enabled AND drift_state = $2`, [triggerId, from, to, now]);
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Adds a drift wake for the trigger and sets its drift state to woken, in one transaction. It works only when the state is one of `from`.
   * Returns null when the message is gone or is from the Agent, the trigger or task is gone or closed, the state is not in `from`, or the
   * message already sits in a wake item of the task.
   */
  async addDriftWake(triggerId: string, source: TaskCaptureSource, from: readonly AgentTaskDriftState[], judge: AgentTaskDriftJudge, now: Date = new Date()): Promise<AgentTaskWake | null> {
    return this.transaction(async (client) => {
      const owner = await client.query<{ task_id: string }>(`SELECT task_id FROM agent_task_triggers WHERE trigger_id = $1 AND kind = 'message'`, [triggerId]);
      if (!owner.rows[0]) return null;
      const taskId = owner.rows[0].task_id;
      // Lock order is task, then trigger, as in setTrigger.
      await client.query('SELECT 1 FROM agent_tasks WHERE task_id = $1 FOR UPDATE', [taskId]);
      const trigger = (await client.query<{ enabled: boolean; drift_state: AgentTaskDriftState }>(
        'SELECT enabled, drift_state FROM agent_task_triggers WHERE trigger_id = $1 FOR UPDATE', [triggerId])).rows[0];
      if (!trigger || !trigger.enabled || !from.includes(trigger.drift_state)) return null;
      const stored = await matchStoredMessage(client, source, []);
      if (!stored) return null;
      const duplicate = (await client.query(
        `SELECT 1 FROM agent_task_wakes WHERE task_id = $1 AND payload @> jsonb_build_array(jsonb_build_object(
           'accountId', $2::text, 'chatType', $3::text, 'chatId', $4::text, 'messageId', $5::text)) LIMIT 1`,
        [taskId, source.accountId, source.chatType, source.chatId, source.messageId])).rowCount === 1;
      if (duplicate) return null;
      const wake = await addWake(client, taskId, { reason: 'drift', triggerId, payloadItem: {
        reason: 'drift', triggerId, accountId: source.accountId, chatType: source.chatType, chatId: source.chatId, messageId: source.messageId,
        senderId: stored.sender, at: stored.occurredAt.toISOString(), judge: { by: 'jev', ...judge } } }, now);
      if (!wake) return null;
      await client.query(`UPDATE agent_task_triggers SET drift_state = 'woken', updated_at = $2 WHERE trigger_id = $1`, [triggerId, now]);
      return wake;
    });
  }

  /** Stores the judgment rows of one message, then deletes the older rows of each task beyond AGENT_TASK_JUDGMENTS_MAX. */
  async recordJudgments(entries: readonly AgentTaskJudgmentInput[], now: Date = new Date()): Promise<void> {
    if (entries.length === 0) return;
    await this.transaction(async (client) => {
      for (const entry of entries) {
        await client.query(
          `INSERT INTO agent_task_message_judgments (task_id, account_id, chat_type, chat_id, message_id, decision, reply_probability, forgot_probability, moment_good, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [entry.taskId, entry.accountId, entry.chatType, entry.chatId, entry.messageId, entry.decision, entry.replyProbability, entry.forgotProbability, entry.momentGood, now]);
      }
      for (const taskId of new Set(entries.map((entry) => entry.taskId))) {
        await client.query(
          `DELETE FROM agent_task_message_judgments WHERE task_id = $1 AND judgment_id NOT IN (
             SELECT judgment_id FROM agent_task_message_judgments WHERE task_id = $1 ORDER BY created_at DESC, judgment_id DESC LIMIT $2)`,
          [taskId, AGENT_TASK_JUDGMENTS_MAX]);
      }
    });
  }

  /** The latest judgments of one task, newest first, with the message time and the sender name. */
  async listJudgments(taskId: string, limit = 50): Promise<AgentTaskJudgmentView[]> {
    const result = await this.pool.query<{ judgment_id: string; chat_type: string; chat_id: string; message_id: string; at: Date; sender_name: string | null; decision: AgentTaskJudgmentDecision;
      reply_probability: number; forgot_probability: number; moment_good: number | null; consumed: boolean; created_at: Date }>(
      `SELECT j.judgment_id, j.chat_type, j.chat_id, j.message_id, COALESCE(m.occurred_at, j.created_at) AS at, ${SENDER_NAME_SQL} sender_name, j.decision,
         j.reply_probability, j.forgot_probability, j.moment_good, j.consumed, j.created_at
       FROM agent_task_message_judgments j
       LEFT JOIN messages m ON m.account_id = j.account_id AND m.chat_type = j.chat_type AND m.chat_id = j.chat_id AND m.message_id = j.message_id
       LEFT JOIN line_accounts la ON la.account_id = j.account_id
       LEFT JOIN conversations c ON c.account_id = j.account_id AND c.chat_type = j.chat_type AND c.chat_id = j.chat_id
       LEFT JOIN conversation_members cm ON cm.account_id = m.account_id AND cm.chat_type = m.chat_type AND cm.chat_id = m.chat_id AND cm.member_id = m.sender_id
       ${SENDER_CONTACT_JOIN}
       ${PEER_CONTACT_JOIN}
       WHERE j.task_id = $1 ORDER BY j.created_at DESC, j.judgment_id DESC LIMIT $2`,
      [taskId, Math.min(Math.max(Math.trunc(limit), 1), 50)]);
    return result.rows.map((row) => ({ judgmentId: Number(row.judgment_id), chatType: row.chat_type, chatId: row.chat_id, messageId: row.message_id, at: iso(row.at),
      senderName: row.sender_name ?? '', decision: row.decision, replyProbability: row.reply_probability, forgotProbability: row.forgot_probability,
      momentGood: row.moment_good, consumed: row.consumed, createdAt: iso(row.created_at) }));
  }

  /** The related_info judgments of a task that no run showed yet, oldest first. */
  async listRelatedInfo(taskId: string, limit = 20): Promise<AgentTaskRelatedInfo[]> {
    const result = await this.pool.query<{ judgment_id: string; account_id: string; chat_type: string; chat_id: string; message_id: string }>(
      `SELECT judgment_id, account_id, chat_type, chat_id, message_id FROM agent_task_message_judgments
       WHERE task_id = $1 AND decision = 'related_info' AND NOT consumed ORDER BY created_at ASC, judgment_id ASC LIMIT $2`, [taskId, Math.max(1, Math.trunc(limit))]);
    return result.rows.map((row) => ({ judgmentId: Number(row.judgment_id), accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id, messageId: row.message_id }));
  }

  /** Marks judgment rows as shown to a run. */
  async markJudgmentsConsumed(judgmentIds: readonly number[]): Promise<void> {
    if (judgmentIds.length === 0) return;
    await this.pool.query('UPDATE agent_task_message_judgments SET consumed = true WHERE judgment_id = ANY($1::bigint[])', [judgmentIds]);
  }

  /**
   * The open tasks that wait for messages (at least one enabled message trigger), by task number, with what the Jev judge reads:
   * the stage note, up to 10 notebook entries (the latest) and, for each enabled message trigger, its note and its filter with the chat
   * titles and sender names. Read-only.
   */
  async listJevCandidates(): Promise<AgentTaskJevCandidate[]> {
    const tasks = (await this.pool.query<{ task_id: string; number: number; goal: string; stage_note: string | null }>(
      `SELECT k.task_id, k.number, k.goal, k.stage_note FROM agent_tasks k
       WHERE k.status = ANY($1::text[]) AND EXISTS (SELECT 1 FROM agent_task_triggers t WHERE t.task_id = k.task_id AND t.kind = 'message' AND t.enabled)
       ORDER BY k.number ASC`, [[...AGENT_TASK_OPEN_STATUSES]])).rows;
    if (tasks.length === 0) return [];
    const ids = tasks.map((task) => task.task_id);
    const [triggers, notes] = await Promise.all([
      this.pool.query<{ task_id: string; note: string | null; filter: unknown }>(
        `SELECT task_id, note, filter FROM agent_task_triggers WHERE task_id = ANY($1::uuid[]) AND kind = 'message' AND enabled ORDER BY task_id, created_at, trigger_id`, [ids]),
      this.pool.query<{ task_id: string; key: string; value: string }>(
        `SELECT task_id, key, value FROM (SELECT task_id, key, value, row_number() OVER (PARTITION BY task_id ORDER BY updated_at DESC, key) rn
           FROM agent_task_notes WHERE task_id = ANY($1::uuid[])) n WHERE rn <= 10 ORDER BY task_id, rn`, [ids]),
    ]);
    const filters = triggers.rows.map((row) => ({ row, filter: AgentTaskMessageFilterSchema.safeParse(row.filter) }));
    const chats = new Map<string, { accountId: string; chatType: string; chatId: string }>();
    const senderIds = new Set<string>();
    for (const { filter } of filters) {
      if (!filter.success) continue;
      for (const chat of filter.data.chats ?? []) chats.set(JSON.stringify([chat.accountId, chat.chatType, chat.chatId]), chat);
      for (const sender of filter.data.senders ?? []) senderIds.add(sender);
    }
    // A stored chat names an account reference. The title lookup uses the account that the reference resolves to now.
    const resolved = await resolveAccountRefs(this.pool, [...chats.values()].map((chat) => chat.accountId));
    const chatList = [...chats.values()].flatMap((chat) => {
      const accountId = resolved.get(chat.accountId);
      return accountId ? [{ ...chat, accountId }] : [];
    });
    const [titleRows, nameRows] = await Promise.all([
      chatList.length === 0 ? { rows: [] as Array<{ account_id: string; chat_type: string; chat_id: string; title: string | null }> } : this.pool.query<{ account_id: string; chat_type: string; chat_id: string; title: string | null }>(
        `SELECT r.account_id, r.chat_type, r.chat_id, ${CONVERSATION_TITLE_SQL} title
         FROM unnest($1::text[], $2::text[], $3::text[]) AS r(account_id, chat_type, chat_id)
         LEFT JOIN conversations c ON c.account_id = r.account_id AND c.chat_type = r.chat_type AND c.chat_id = r.chat_id
         ${PEER_CONTACT_JOIN}`,
        [chatList.map((chat) => chat.accountId), chatList.map((chat) => chat.chatType), chatList.map((chat) => chat.chatId)]),
      senderIds.size === 0 ? { rows: [] as Array<{ mid: string; name: string | null }> } : this.pool.query<{ mid: string; name: string | null }>(
        `SELECT DISTINCT ON (mid) mid, name FROM (
           SELECT mid, COALESCE(NULLIF(nickname, ''), NULLIF(display_name, '')) name FROM line_contacts WHERE mid = ANY($1::text[])
           UNION ALL SELECT member_id mid, NULLIF(display_name, '') name FROM conversation_members WHERE member_id = ANY($1::text[])) names
         WHERE name IS NOT NULL ORDER BY mid, name`, [[...senderIds]]),
    ]);
    const titles = new Map(titleRows.rows.map((row) => [JSON.stringify([row.account_id, row.chat_type, row.chat_id]), row.title ?? ''] as const));
    const names = new Map(nameRows.rows.map((row) => [row.mid, row.name ?? ''] as const));
    return tasks.map((task) => ({
      taskId: task.task_id, number: task.number, goal: task.goal, stageNote: task.stage_note,
      notes: notes.rows.filter((note) => note.task_id === task.task_id).map((note) => ({ key: note.key, value: note.value })),
      triggers: filters.filter(({ row }) => row.task_id === task.task_id).map(({ row, filter }) => ({
        note: row.note,
        chatTitles: filter.success ? (filter.data.chats ?? []).map((chat) => titles.get(JSON.stringify([resolved.get(chat.accountId) ?? null, chat.chatType, chat.chatId])) || chat.chatType).slice(0, 20) : [],
        senderNames: filter.success ? (filter.data.senders ?? []).map((sender) => names.get(sender) || 'unknown') : [],
      })),
    }));
  }

  /**
   * What the Jev judge reads around one message (stored or not): the chat title, the sender display name, the text of the quoted message
   * and the latest messages of the chat at or before `before` (the message itself is left out). Read-only.
   */
  async jevMessageContext(input: AgentTaskJevMessageInput): Promise<AgentTaskJevMessageContext> {
    const head = (await this.pool.query<{ title: string | null; sender_name: string | null }>(
      `SELECT ${CONVERSATION_TITLE_SQL} title,
         CASE WHEN $2::text IN ('community', 'thread') THEN NULLIF(cm.display_name, '')
           ELSE COALESCE(NULLIF(sc.nickname, ''), NULLIF(sc.display_name, ''), NULLIF(cm.display_name, ''), CASE WHEN $2::text = 'direct' THEN ${CONVERSATION_TITLE_SQL} END) END sender_name
       FROM line_accounts la
       LEFT JOIN conversations c ON c.account_id = la.account_id AND c.chat_type = $2::text AND c.chat_id = $3::text
       ${PEER_CONTACT_JOIN}
       LEFT JOIN line_contacts sc ON sc.account_id = la.account_id AND sc.mid = $4::text
       LEFT JOIN conversation_members cm ON cm.account_id = la.account_id AND cm.chat_type = $2::text AND cm.chat_id = $3::text AND cm.member_id = $4::text
       WHERE la.account_id = $1`,
      [input.accountId, input.chatType, input.chatId, input.senderId])).rows[0];
    const quoted = input.replyToMessageId === null ? null : (await this.pool.query<{ text: string; at: Date; sender_name: string | null; is_agent: boolean }>(
      `SELECT COALESCE(m.text_content, '') text, m.occurred_at at, ${SENDER_NAME_SQL} sender_name, (la.own_mid IS NOT NULL AND m.sender_id = la.own_mid) is_agent
       FROM messages m JOIN line_accounts la ON la.account_id = m.account_id
       LEFT JOIN conversations c ON c.account_id = m.account_id AND c.chat_type = m.chat_type AND c.chat_id = m.chat_id
       LEFT JOIN conversation_members cm ON cm.account_id = m.account_id AND cm.chat_type = m.chat_type AND cm.chat_id = m.chat_id AND cm.member_id = m.sender_id
       ${SENDER_CONTACT_JOIN} ${PEER_CONTACT_JOIN}
       WHERE m.account_id = $1 AND m.chat_type = $2 AND m.chat_id = $3 AND m.message_id = $4
         AND COALESCE(m.content->>'type', '') <> 'unsent' AND NOT (m.raw ? 'sourceDeleted')`,
      [input.accountId, input.chatType, input.chatId, input.replyToMessageId])).rows[0] ?? null;
    const recent = (await this.pool.query<{ text: string; at: Date; sender_name: string | null; is_agent: boolean }>(
      `SELECT COALESCE(m.text_content, '') text, m.occurred_at at, ${SENDER_NAME_SQL} sender_name, (la.own_mid IS NOT NULL AND m.sender_id = la.own_mid) is_agent
       FROM messages m JOIN line_accounts la ON la.account_id = m.account_id
       LEFT JOIN conversations c ON c.account_id = m.account_id AND c.chat_type = m.chat_type AND c.chat_id = m.chat_id
       LEFT JOIN conversation_members cm ON cm.account_id = m.account_id AND cm.chat_type = m.chat_type AND cm.chat_id = m.chat_id AND cm.member_id = m.sender_id
       ${SENDER_CONTACT_JOIN} ${PEER_CONTACT_JOIN}
       WHERE m.account_id = $1 AND m.chat_type = $2 AND m.chat_id = $3 AND m.occurred_at <= $4 AND m.message_id IS DISTINCT FROM $5::text
         AND COALESCE(m.content->>'type', '') <> 'unsent' AND NOT (m.raw ? 'sourceDeleted') AND COALESCE(m.text_content, '') <> ''
       ORDER BY m.occurred_at DESC, m.message_id DESC LIMIT $6`,
      [input.accountId, input.chatType, input.chatId, input.before, input.messageId ?? null, Math.min(Math.max(Math.trunc(input.limit), 1), 50)])).rows;
    const view = (row: { text: string; at: Date; sender_name: string | null; is_agent: boolean }) => ({ at: row.at, senderName: row.sender_name ?? '', isAgent: row.is_agent, text: row.text });
    return { chatTitle: head?.title ?? '', senderName: head?.sender_name ?? '', quoted: quoted ? view(quoted) : null, recent: recent.reverse().map(view) };
  }

  /** The MID of the Primary Admin of the AGENT account, or null. */
  async primaryAdminMid(): Promise<string | null> {
    const result = await this.pool.query<{ mid: string }>(
      `SELECT admin.user_id mid FROM account_administrators admin
       WHERE admin.agent_role = 'AGENT' AND admin.role = 'PRIMARY_ADMIN' LIMIT 1`);
    return result.rows[0]?.mid ?? null;
  }

  /** Closed tasks whose result the admin has not received yet, oldest first. */
  async pendingReports(): Promise<AgentTask[]> {
    const result = await this.pool.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM agent_tasks WHERE report_state = 'pending' ORDER BY closed_at ASC, task_id ASC`);
    return result.rows.map(toTask);
  }

  /**
   * Ask notices that nobody sent yet: asked events of open tasks with no `notice` key and no later answer, oldest first.
   * The state of a notice is the `notice` key of the event data: absent (pending), sending, sent, failed or unknown.
   */
  async pendingAskNotices(limit = 20): Promise<AgentTaskAskNotice[]> {
    const result = await this.pool.query<AskNoticeRow>(
      `SELECT e.event_id, e.task_id, e.data, k.number, k.goal FROM agent_task_events e JOIN agent_tasks k ON k.task_id = e.task_id
       WHERE e.kind = 'asked' AND NOT (e.data ? 'notice') AND k.status = ANY($1::text[])
         AND NOT EXISTS (SELECT 1 FROM agent_task_events a WHERE a.task_id = e.task_id AND a.kind = 'answered' AND a.event_id > e.event_id)
       ORDER BY e.event_id ASC LIMIT $2`,
      [[...AGENT_TASK_OPEN_STATUSES], Math.max(1, Math.trunc(limit))]);
    return result.rows.map(toAskNotice);
  }

  /** Marks one ask notice as sending, only when it has no state yet (one sender wins). Returns null when it is taken or no longer pending. */
  async claimAskNotice(eventId: number): Promise<AgentTaskAskNotice | null> {
    const result = await this.pool.query<AskNoticeRow>(
      `UPDATE agent_task_events e SET data = e.data || '{"notice":"sending"}'::jsonb FROM agent_tasks k
       WHERE e.event_id = $1 AND e.kind = 'asked' AND NOT (e.data ? 'notice') AND k.task_id = e.task_id AND k.status = ANY($2::text[])
         AND NOT EXISTS (SELECT 1 FROM agent_task_events a WHERE a.task_id = e.task_id AND a.kind = 'answered' AND a.event_id > e.event_id)
       RETURNING e.event_id, e.task_id, e.data, k.number, k.goal`,
      [eventId, [...AGENT_TASK_OPEN_STATUSES]]);
    return result.rows[0] ? toAskNotice(result.rows[0]) : null;
  }

  /** Ends a claimed ask notice as sent, failed or unknown. It changes only a notice that is sending. */
  async finishAskNotice(eventId: number, state: 'sent' | 'failed' | 'unknown'): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE agent_task_events SET data = data || jsonb_build_object('notice', $2::text) WHERE event_id = $1 AND kind = 'asked' AND data->>'notice' = 'sending'`,
      [eventId, state]);
    return (result.rowCount ?? 0) > 0;
  }

  /** Claims the close report of a task: pending becomes sent in one conditional update. Returns null when it is not pending. */
  async claimReport(taskId: string): Promise<AgentTask | null> {
    const result = await this.pool.query<TaskRow>(
      `UPDATE agent_tasks SET report_state = 'sent' WHERE task_id = $1 AND report_state = 'pending' RETURNING ${TASK_COLUMNS}`, [taskId]);
    return result.rows[0] ? toTask(result.rows[0]) : null;
  }

  /** A claimed report whose send failed: sent becomes failed. Returns false when the report is not sent. */
  async failReport(taskId: string): Promise<boolean> {
    const result = await this.pool.query(`UPDATE agent_tasks SET report_state = 'failed' WHERE task_id = $1 AND report_state = 'sent'`, [taskId]);
    return (result.rowCount ?? 0) > 0;
  }

  /** Returns false when the report is not pending. */
  async markReport(taskId: string, state: 'sent' | 'failed'): Promise<boolean> {
    const result = await this.pool.query(`UPDATE agent_tasks SET report_state = $2 WHERE task_id = $1 AND report_state = 'pending'`, [taskId, state]);
    return (result.rowCount ?? 0) > 0;
  }
}

/** The message that an ingress path stored and that the message triggers of the tasks look at. */
export interface TaskCaptureSource { accountId: string; chatType: string; chatId: string; messageId: string }

/** The fields of a message that the message triggers look at. `sender` and `agentMid` are the non-empty MIDs of the sender and of the AGENT account. */
interface TaskTriggerMessage { accountId: string; chatType: string; chatId: string; sender: string; agentMid: string; mentionIds: unknown; text: string; repliesToAgent: boolean }

type TaskTriggerCandidate = { trigger_id: string; task_id: string; filter: unknown; created_at: Date };

/** The filter with each chat account id converted to an account reference (duplicates after the conversion are dropped). */
async function withChatAccountRefs(db: Pick<Pool, 'query'>, filter: AgentTaskMessageFilter): Promise<AgentTaskMessageFilter> {
  if (!filter.chats) return filter;
  const refs = await toAccountRefs(db, filter.chats.map((chat) => chat.accountId));
  const seen = new Set<string>();
  const chats = filter.chats.flatMap((chat) => {
    const item = { ...chat, accountId: refs.get(chat.accountId) ?? chat.accountId };
    const key = JSON.stringify([item.accountId, item.chatType, item.chatId]);
    if (seen.has(key)) return [];
    seen.add(key);
    return [item];
  });
  return { ...filter, chats };
}

/**
 * The stored account references of the chat lists in `filters` that resolve to `accountId` now. A `role:AGENT` reference is in the
 * set only when the account holds the AGENT role now. Use it in place of a comparison of a stored id with an account id.
 */
async function refsResolvingTo(db: Pick<Pool, 'query'>, filters: readonly unknown[], accountId: string): Promise<ReadonlySet<string>> {
  const all = new Set<string>();
  for (const value of filters) {
    const filter = AgentTaskMessageFilterSchema.safeParse(value);
    if (filter.success) for (const chat of filter.data.chats ?? []) all.add(chat.accountId);
  }
  const resolved = await resolveAccountRefs(db, [...all]);
  return new Set([...resolved].filter(([, id]) => id === accountId).map(([ref]) => ref));
}

async function loadMessageTriggerCandidates(db: Pick<Pool, 'query'>): Promise<TaskTriggerCandidate[]> {
  return (await db.query<TaskTriggerCandidate>(
    `SELECT t.trigger_id, t.task_id, t.filter, t.created_at FROM agent_task_triggers t JOIN agent_tasks k ON k.task_id = t.task_id
     WHERE t.kind = 'message' AND t.enabled AND k.status = ANY($1::text[]) ORDER BY t.task_id, t.created_at, t.trigger_id`,
    [[...AGENT_TASK_OPEN_STATUSES]])).rows;
}

/**
 * The one match of message triggers, shared by the wake capture and the auto-reply check. It gives one trigger per task: the first
 * matching trigger in the stable order. A stored filter that no longer parses matches nothing.
 */
function matchMessageTriggers(candidates: readonly TaskTriggerCandidate[], message: TaskTriggerMessage, accountRefs: ReadonlySet<string>): Map<string, string> {
  const mentionIds = Array.isArray(message.mentionIds) ? message.mentionIds.filter((id): id is string => typeof id === 'string') : [];
  const lowerText = message.text.toLowerCase();
  const matches = (filter: AgentTaskMessageFilter): boolean =>
    (filter.chats === undefined || filter.chats.some((chat) => accountRefs.has(chat.accountId) && chat.chatType === message.chatType && chat.chatId === message.chatId))
    && (filter.senders === undefined || filter.senders.includes(message.sender))
    && (filter.mentionAgent !== true || mentionIds.includes(message.agentMid))
    && (filter.replyToAgent !== true || message.repliesToAgent)
    && (filter.keywords === undefined || filter.keywords.some((keyword) => lowerText.includes(keyword.toLowerCase())));
  const firstMatch = new Map<string, string>();
  for (const row of candidates) {
    if (firstMatch.has(row.task_id)) continue;
    const filter = AgentTaskMessageFilterSchema.safeParse(row.filter);
    if (filter.success && matches(filter.data)) firstMatch.set(row.task_id, row.trigger_id);
  }
  return firstMatch;
}

/** A message that is not stored yet, as the auto-reply check reads it from the inbound envelope. */
export interface TaskTriggerProbe { accountId: string; chatType: string; chatId: string; senderId: string; mentionIds: readonly string[]; replyToMessageId: string | null; text: string;
  /** Only the Jev judge reads these: the message id (cache key) and the message kind. */
  messageId?: string; kind?: string }

/**
 * Read-only: true when the message would match an enabled message trigger of an open task (same match as captureTaskTriggers).
 * Only the AGENT account counts, and a message of the Agent itself never matches.
 */
export async function matchesOpenTaskTrigger(db: Pick<Pool, 'query'>, probe: TaskTriggerProbe): Promise<boolean> {
  return (await matchOpenTaskTriggers(db, probe)).length > 0;
}

/** Read-only: the open tasks that the message would match by the rules, with the first matching trigger of each. See matchesOpenTaskTrigger. */
export async function matchOpenTaskTriggers(db: Pick<Pool, 'query'>, probe: TaskTriggerProbe): Promise<Array<{ taskId: string; triggerId: string }>> {
  const candidates = await loadMessageTriggerCandidates(db);
  if (candidates.length === 0) return [];
  const agent = (await db.query<{ agent_mid: string; replies_to_agent: boolean }>(
    `SELECT la.own_mid agent_mid,
       ($4::text IS NOT NULL AND EXISTS (SELECT 1 FROM messages r WHERE r.account_id = la.account_id AND r.chat_type = $2::text AND r.chat_id = $3::text
         AND r.message_id = $4::text AND r.sender_id = la.own_mid)) replies_to_agent
     FROM line_accounts la WHERE la.account_id = $1 AND la.product_role = 'AGENT' AND la.own_mid IS NOT NULL`,
    [probe.accountId, probe.chatType, probe.chatId, probe.replyToMessageId])).rows[0];
  if (!agent || !probe.senderId || probe.senderId === agent.agent_mid) return [];
  return [...matchMessageTriggers(candidates, { accountId: probe.accountId, chatType: probe.chatType, chatId: probe.chatId, sender: probe.senderId,
    agentMid: agent.agent_mid, mentionIds: probe.mentionIds, text: probe.text, repliesToAgent: agent.replies_to_agent },
    await refsResolvingTo(db, candidates.map((row) => row.filter), probe.accountId))]
    .map(([taskId, triggerId]) => ({ taskId, triggerId }));
}

/**
 * Message watch (design section 3 item 3). Called inside a fresh, authorized ingress transaction after the message row is stored.
 * Only messages of the AGENT account count (design 8-8). A task with at least one matching enabled message trigger gets one wake item
 * (the first matching trigger names it); a later item joins the open wake of the task. The message text is not stored in the payload.
 * Returns the number of tasks woken.
 */
export async function captureTaskTriggers(client: PoolClient, source: TaskCaptureSource, options: TaskCaptureOptions = {}): Promise<number> {
  const candidates = await loadMessageTriggerCandidates(client);
  if (candidates.length === 0) return 0;
  // Jev mode: the main process judges the stored message after the commit and wakes the task itself. Only a caller that forces rules (the external monitor) matches here.
  if (options.forceRules !== true && await jevModeOn(client)) return 0;
  const matched = await matchStoredMessage(client, source, candidates);
  if (!matched) return 0;
  let woken = 0;
  const now = new Date();
  for (const [taskId, triggerId] of matched.firstMatch) {
    const wake = await addWake(client, taskId, { reason: 'message', triggerId, payloadItem: messageWakeItem(source, triggerId, matched.sender, matched.occurredAt) }, now);
    if (wake) woken++;
  }
  return woken;
}

/** Options of captureTaskTriggers. `forceRules` matches by rules also when Jev mode is on (the external monitor path). */
export interface TaskCaptureOptions { forceRules?: boolean }

/** True when the `jev_settings` row of app_settings says enabled. A missing or malformed row means rules mode. */
async function jevModeOn(db: Pick<Pool, 'query'>): Promise<boolean> {
  const value = (await db.query<{ value: unknown }>(`SELECT value FROM app_settings WHERE key = 'jev_settings'`)).rows[0]?.value;
  return typeof value === 'object' && value !== null && (value as { enabled?: unknown }).enabled === true;
}

/** How a message wake was decided. A Jev wake carries the probability. A fallback wake names the code that made Jev unavailable. */
export type TaskMessageJudge = { by: 'jev'; probability: number } | { by: 'rules'; fallback: string } | { by: 'rules' };

function messageWakeItem(source: TaskCaptureSource, triggerId: string | null, sender: string, occurredAt: Date, judge?: TaskMessageJudge, chatAnswered?: boolean): Record<string, unknown> {
  return { reason: 'message', triggerId, accountId: source.accountId, chatType: source.chatType, chatId: source.chatId, messageId: source.messageId,
    senderId: sender, at: occurredAt.toISOString(), ...(judge ? { judge } : {}), ...(chatAnswered === true ? { chatAnswered: true } : {}) };
}

/**
 * The one rules match of a stored message (shared by the ingress capture and the Jev fallback). Null when the message is not stored, is
 * unsent or deleted, has no sender, or is a message of the Agent itself. One trigger per task: the first matching trigger in the stable order.
 */
async function matchStoredMessage(db: Pick<Pool, 'query'>, source: TaskCaptureSource, candidates: readonly TaskTriggerCandidate[], triggerNotAfterMessage = false):
  Promise<{ sender: string; occurredAt: Date; firstMatch: Map<string, string> } | null> {
  const message = (await db.query<{ sender: string | null; agent_mid: string; mention_ids: unknown; occurred_at: Date; text: string; replies_to_agent: boolean }>(
    `SELECT m.sender_id sender, la.own_mid agent_mid, m.mention_ids, m.occurred_at, COALESCE(m.text_content, '') text,
       EXISTS (SELECT 1 FROM messages r WHERE r.account_id = m.account_id AND r.chat_type = m.chat_type AND r.chat_id = m.chat_id
         AND r.message_id = m.reply_to_message_id AND r.sender_id = la.own_mid) replies_to_agent
     FROM messages m JOIN line_accounts la ON la.account_id = m.account_id AND la.product_role = 'AGENT' AND la.own_mid IS NOT NULL
     WHERE m.account_id = $1 AND m.chat_type = $2 AND m.chat_id = $3 AND m.message_id = $4
       AND COALESCE(m.content->>'type', '') <> 'unsent' AND NOT (m.raw ? 'sourceDeleted')`,
    [source.accountId, source.chatType, source.chatId, source.messageId])).rows[0];
  if (!message || !message.sender || message.sender === message.agent_mid) return null;
  // With `triggerNotAfterMessage` a trigger counts only when it was created at or before the message time (the stored-message paths: startup sync, Jev fallback).
  const eligible = triggerNotAfterMessage ? candidates.filter((row) => row.created_at.getTime() <= message.occurred_at.getTime()) : candidates;
  const firstMatch = matchMessageTriggers(eligible, { accountId: source.accountId, chatType: source.chatType, chatId: source.chatId,
    sender: message.sender, agentMid: message.agent_mid, mentionIds: message.mention_ids, text: message.text, repliesToAgent: message.replies_to_agent },
    await refsResolvingTo(db, eligible.map((row) => row.filter), source.accountId));
  return { sender: message.sender, occurredAt: message.occurred_at, firstMatch };
}

/** Read-only rules match of one stored message: the tasks that the ingress capture would have woken, with the trigger of each. */
export async function matchStoredMessageTriggers(db: Pick<Pool, 'query'>, source: TaskCaptureSource, options: { triggerNotAfterMessage?: boolean } = {}): Promise<Array<{ taskId: string; triggerId: string }>> {
  const candidates = await loadMessageTriggerCandidates(db);
  if (candidates.length === 0) return [];
  const matched = await matchStoredMessage(db, source, candidates, options.triggerNotAfterMessage === true);
  return matched ? [...matched.firstMatch].map(([taskId, triggerId]) => ({ taskId, triggerId })) : [];
}

/**
 * Adds one message wake to an open task outside the ingress, in its own transaction (design: the Jev judge and its rules fallback).
 * Without `triggerId` the first enabled message trigger of the task names the wake. Returns null when the message is gone, the sender is the
 * Agent, the task is closed, or the task has no enabled message trigger.
 */
export async function addMessageWake(pool: Pool, taskId: string, source: TaskCaptureSource, options: { triggerId?: string; judge: TaskMessageJudge; triggerNotAfterMessage?: boolean;
  /** True when the normal chat job already answered the message: the item carries `chatAnswered`. */
  chatAnswered?: boolean }): Promise<AgentTaskWake | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const stored = await matchStoredMessage(client, source, []);
    let triggerId = options.triggerId ?? null;
    if (stored && triggerId === null) {
      // With `triggerNotAfterMessage` (startup messages) only a trigger created at or before the message time can name the wake.
      triggerId = (await client.query<{ trigger_id: string }>(
        `SELECT trigger_id FROM agent_task_triggers WHERE task_id = $1 AND kind = 'message' AND enabled AND ($2::timestamptz IS NULL OR created_at <= $2) ORDER BY created_at, trigger_id LIMIT 1`,
        [taskId, options.triggerNotAfterMessage === true ? stored.occurredAt : null])).rows[0]?.trigger_id ?? null;
    }
    // A message that already sits in a wake item of this task never wakes it again (any wake state).
    const duplicate = stored !== null && triggerId !== null && (await client.query(
      `SELECT 1 FROM agent_task_wakes WHERE task_id = $1 AND payload @> jsonb_build_array(jsonb_build_object(
         'accountId', $2::text, 'chatType', $3::text, 'chatId', $4::text, 'messageId', $5::text)) LIMIT 1`,
      [taskId, source.accountId, source.chatType, source.chatId, source.messageId])).rowCount === 1;
    const wake = stored && triggerId !== null && !duplicate
      ? await addWake(client, taskId, { reason: 'message', triggerId, payloadItem: messageWakeItem(source, triggerId, stored.sender, stored.occurredAt, options.judge, options.chatAnswered) }, new Date())
      : null;
    await client.query('COMMIT');
    return wake;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Runs captureTaskTriggers under a SAVEPOINT, so a capture failure never aborts the ingress transaction: the savepoint rolls back and
 * the ingress goes on. The error is dropped (it can name message data) and the result is 0.
 */
export async function captureTaskTriggersSafely(client: PoolClient, source: TaskCaptureSource, options: TaskCaptureOptions = {}): Promise<number> {
  await client.query('SAVEPOINT task_capture');
  try {
    const woken = await captureTaskTriggers(client, source, options);
    await client.query('RELEASE SAVEPOINT task_capture');
    return woken;
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT task_capture').catch(() => undefined);
    await client.query('RELEASE SAVEPOINT task_capture').catch(() => undefined);
    return 0;
  }
}
