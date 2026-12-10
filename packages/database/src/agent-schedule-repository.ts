import type { Pool, PoolClient } from 'pg';
import {
  AGENT_SCHEDULE_JITTER_MAX_MINUTES,
  AGENT_SCHEDULE_MAX_ENABLED,
  AGENT_SCHEDULE_MAX_RESIDENT,
  AGENT_SCHEDULE_REQUEST_PREFIX,
  AGENT_SCHEDULE_RESIDENT_RESTART_DEFAULT_HOURS,
  agentScheduleShapeError,
  clearIneligibleResident,
  nextFireAfter,
  scheduleExecutionKind,
  scheduleTargetKey,
  scheduleMayUseLlm,
  type AgentProvider,
  type AgentSchedule,
  type AgentScheduleCreateInput,
  type AgentScheduleDelivery,
  type AgentScheduleTarget,
  type AgentScheduleTask,
  type AgentScheduleWindow,
  type AgentScheduleRecurrence,
  type AgentScheduleRun,
  type AgentScheduleRunOutcome,
  type AgentScheduleUpdatePatch,
} from '@line-agent/contracts';

import { toAccountRefs } from './account-ref.js';

export type AgentScheduleErrorCode = 'SCHEDULE_NOT_FOUND' | 'SCHEDULE_LIMIT' | 'SCHEDULE_RESIDENT_LIMIT' | 'SCHEDULE_NO_FUTURE_TIME' | 'SCHEDULE_INVALID' | 'SCHEDULE_INVALID_TARGET';

/** Message of an external update or delete that names a schedule created in the app. */
const APP_SCHEDULE_MESSAGE = 'This schedule was created in the app. The external client can change only the schedules it created.';

export class AgentScheduleError extends Error {
  constructor(readonly code: AgentScheduleErrorCode, message: string) {
    super(message);
    this.name = 'AgentScheduleError';
  }
}

/**
 * An account id in a stored schedule is an account reference (docs/design/agent-role-binding.md). A caller can give a live account id;
 * the repository stores its reference. A reference is not a row of line_accounts, so it stays as it is and the conversion can run again.
 */
type ScheduleAccountShape = { targets?: AgentScheduleTarget[] | undefined; task?: AgentScheduleTask | undefined; delivery?: AgentScheduleDelivery | undefined };
type ForwardTask = Extract<AgentScheduleTask, { type: 'message_forward' }>;

function scheduleAccountIds(shape: ScheduleAccountShape): string[] {
  const ids = (shape.targets ?? []).map((target) => target.accountId);
  if (shape.delivery?.mode === 'line_target') ids.push(shape.delivery.target.accountId);
  const task = shape.task;
  if (task?.type === 'message_forward') {
    if (task.actions?.agent) ids.push(task.actions.agent.target.accountId);
    if (task.sender) ids.push(task.sender.accountId);
    if (task.match.mode === 'mention') ids.push(...task.match.members.map((member) => member.accountId));
  }
  return ids;
}

function forwardTaskWithRefs(task: ForwardTask, ref: (accountId: string) => string): ForwardTask {
  let out = task;
  if (task.actions?.agent) {
    out = { ...out, actions: { ...task.actions, agent: { ...task.actions.agent, target: { ...task.actions.agent.target, accountId: ref(task.actions.agent.target.accountId) } } } };
  }
  if (task.sender) out = { ...out, sender: { ...task.sender, accountId: ref(task.sender.accountId) } };
  if (task.match.mode === 'mention') {
    const seen = new Set<string>();
    const members = task.match.members.map((member) => ({ ...member, accountId: ref(member.accountId) }))
      .filter((member) => (seen.has(member.mid) ? false : (seen.add(member.mid), true)));
    out = { ...out, match: { ...task.match, members } };
  }
  return out;
}

async function withAccountRefs<S extends ScheduleAccountShape>(client: Pick<PoolClient, 'query'>, shape: S): Promise<S> {
  const refs = await toAccountRefs(client, scheduleAccountIds(shape));
  const ref = (accountId: string): string => refs.get(accountId) ?? accountId;
  const out: S = { ...shape };
  if (shape.targets) {
    const seen = new Set<string>();
    out.targets = shape.targets.map((target) => ({ ...target, accountId: ref(target.accountId) }))
      .filter((target) => (seen.has(scheduleTargetKey(target)) ? false : (seen.add(scheduleTargetKey(target)), true)));
  }
  if (shape.delivery?.mode === 'line_target') {
    out.delivery = { ...shape.delivery, target: { ...shape.delivery.target, accountId: ref(shape.delivery.target.accountId) } };
  }
  if (shape.task?.type === 'message_forward') out.task = forwardTaskWithRefs(shape.task, ref);
  return out;
}

/** The references of live account ids, without duplicates, in input order. */
async function scopeRefs(client: Pick<PoolClient, 'query'>, accountIds: readonly string[]): Promise<string[]> {
  const refs = await toAccountRefs(client, accountIds);
  return [...new Set(accountIds.map((accountId) => refs.get(accountId) ?? accountId))];
}

export const AGENT_SCHEDULE_CLAIM_GRACE_MS = 60_000;
const CLAIM_BATCH = 100;

/**
 * Next occurrence strictly after `after`: `nominal` is the recurrence time, `fireAt` is when it becomes due (nominal plus a random
 * whole-second delay of 0..jitterMinutes minutes). The delay is clamped to stay strictly below the gap to the following nominal
 * occurrence, so occurrences never skip or reorder. One draw per call.
 */
export function planNextFire(recurrence: AgentScheduleRecurrence, timezone: string, after: Date, jitterMinutes: number, random: () => number = Math.random): { nominal: Date; fireAt: Date } | null {
  const nominal = nextFireAfter(recurrence, timezone, after);
  if (nominal === null) return null;
  const jitter = Number.isFinite(jitterMinutes) ? Math.max(0, Math.min(AGENT_SCHEDULE_JITTER_MAX_MINUTES, Math.floor(jitterMinutes))) : 0;
  let maxSeconds = jitter * 60;
  if (maxSeconds > 0) {
    const following = nextFireAfter(recurrence, timezone, nominal);
    if (following !== null) maxSeconds = Math.min(maxSeconds, Math.floor((following.getTime() - nominal.getTime()) / 1000) - 1);
  }
  maxSeconds = Math.max(0, maxSeconds);
  const draw = maxSeconds > 0 ? Math.min(Math.max(random(), 0), 0.999999999) : 0;
  return { nominal, fireAt: new Date(nominal.getTime() + Math.floor(draw * (maxSeconds + 1)) * 1000) };
}
/** Serializes enabled-count checks so two concurrent creates cannot both pass the limit. */
const SCHEDULE_LIMIT_LOCK = 0x5c4ed01;

export interface AgentScheduleClaim {
  runId: string;
  scheduleId: string;
  scheduledFor: Date;
  title: string;
  prompt: string;
  provider: AgentProvider;
  recurrence: AgentScheduleRecurrence;
  timezone: string;
  targets: AgentScheduleTarget[];
  task: AgentScheduleTask;
  window: AgentScheduleWindow;
  delivery: AgentScheduleDelivery;
  /** Null means an internal operator schedule with the legacy full scope; arrays restrict the scheduled MCP job. */
  externalAccountScope: string[] | null;
  /** scheduled_for of the schedule's latest earlier run that counts for the since_last_run window (see COUNTED_OUTCOMES_SQL); null when none. */
  previousSubmittedFor: Date | null;
}

export interface AgentScheduleClaimResult {
  claims: AgentScheduleClaim[];
  /** Runs recorded as missed or skipped_overlap, plus claims; true when any schedule row changed. */
  changed: boolean;
}

interface ScheduleRow {
  schedule_id: string; title: string; prompt: string; provider: AgentProvider; recurrence: AgentScheduleRecurrence; timezone: string;
  targets: AgentScheduleTarget[]; task: AgentScheduleTask; task_window: AgentScheduleWindow; delivery: AgentScheduleDelivery;
  external_account_scope: string[] | null;
  enabled: boolean; jitter_minutes: number; next_fire_at: Date | null; next_nominal_at: Date | null; last_fire_at: Date | null; last_outcome: AgentScheduleRunOutcome | null;
  created_at: Date; updated_at: Date;
  resident: boolean; resident_restart_hours: number | null;
}
interface RunRow { run_id: string; schedule_id: string; scheduled_for: Date; outcome: AgentScheduleRunOutcome; job_id: string | null; reply_preview: string | null; created_at: Date; forwarding?:AgentScheduleRun['forwarding'] }

const COLUMNS = `schedule_id, title, prompt, provider, recurrence, timezone, targets, task, task_window, delivery, enabled, jitter_minutes, next_fire_at, next_nominal_at, last_fire_at, last_outcome, created_at, updated_at, external_account_scope, resident, resident_restart_hours`;

/**
 * Runs that move the since_last_run window forward. Every task counts 'submitted'. A new_messages task also counts the outcomes of a run
 * that did its work without an Agent job (sent, no_messages, send_unknown); otherwise the window would grow and messages would repeat.
 * The other task types never end a run with those outcomes, so their window does not change. send_failed and failed do not count:
 * the next window then covers the messages again. `taskType` is an SQL expression for the current task type of the schedule.
 */
const countedOutcomesSql = (taskType: string): string =>
  `(outcome = 'submitted' OR (${taskType} = 'new_messages' AND outcome IN ('sent', 'no_messages', 'send_unknown')))`;

const iso = (value: Date): string => value.toISOString();
const toSchedule = (row: ScheduleRow): AgentSchedule => ({
  scheduleId: row.schedule_id, title: row.title, prompt: row.prompt, provider: row.provider, recurrence: row.recurrence,
  timezone: row.timezone, targets: row.targets, task: row.task, window: row.task_window, delivery: row.delivery, enabled: row.enabled, jitterMinutes: row.jitter_minutes,
  execution: scheduleExecutionKind(row.task), mayUseLlm: scheduleMayUseLlm(row.task), nextFireAt: row.next_fire_at ? iso(row.next_fire_at) : null,
  lastFireAt: row.last_fire_at ? iso(row.last_fire_at) : null, lastOutcome: row.last_outcome,
  createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
  resident: row.resident, residentRestartHours: row.resident_restart_hours,
});
const toRun = (row: RunRow): AgentScheduleRun => ({
  runId: row.run_id, scheduleId: row.schedule_id, scheduledFor: iso(row.scheduled_for), outcome: row.outcome,
  jobId: row.job_id, replyPreview: row.reply_preview, createdAt: iso(row.created_at),
  ...(row.forwarding?{forwarding:row.forwarding}:{}),
});

export class AgentScheduleRepository {
  constructor(private readonly pool: Pool, private readonly options: { random?: () => number } = {}) {}

  private random(): number { return (this.options.random ?? Math.random)(); }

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

  async list(): Promise<AgentSchedule[]> {
    const result = await this.pool.query<ScheduleRow>(`SELECT ${COLUMNS} FROM agent_schedules ORDER BY created_at ASC, schedule_id ASC`);
    return result.rows.map(toSchedule);
  }

  async listExternalScoped(accountIds: readonly string[]): Promise<AgentSchedule[]> {
    return this.transaction(async (client) => {
      // The stored scope and targets are account references. The allowed live ids are converted to references before the compare,
      // so a former Agent account id never matches.
      const allowed = await scopeRefs(client, await this.assertExternalAccountAuthority(client, accountIds));
      // An external schedule is listed when its scope is inside the allowed accounts.
      // An app schedule (scope NULL) is listed when its targets, delivery and Agent action use only the allowed accounts.
      const result = await client.query<ScheduleRow>(`SELECT ${COLUMNS} FROM agent_schedules
        WHERE (external_account_scope IS NOT NULL AND external_account_scope <@ $1::text[])
          OR (external_account_scope IS NULL
            AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(targets) AS target WHERE NOT (target->>'accountId' = ANY($1::text[])))
            AND (delivery->>'mode' <> 'line_target' OR delivery->'target'->>'accountId' = ANY($1::text[]))
            AND COALESCE(task->'actions'->'agent'->'target'->>'accountId' = ANY($1::text[]), true))
        ORDER BY created_at ASC, schedule_id ASC`, [allowed]);
      return result.rows.map((row) => ({ ...toSchedule(row), managedBy: row.external_account_scope === null ? 'app' as const : 'external' as const }));
    });
  }

  /** Rechecks role and pause state in the same transaction as external schedule CRUD, closing the post-MCP-auth race. */
  private async assertExternalAccountAuthority(client: PoolClient, accountIds: readonly string[]): Promise<string[]> {
    const expected = [...new Set(accountIds)].sort();
    const current = (await client.query<{ account_id: string }>(`SELECT account_id FROM line_accounts
      WHERE account_id = ANY($1::text[]) AND product_role = ANY($2::text[]) AND mode <> 'PAUSED'
      ORDER BY account_id ASC FOR SHARE`, [expected, ['AGENT', 'PRIMARY_ADMIN']])).rows.map((row) => row.account_id);
    if (current.length !== expected.length || current.some((accountId, index) => accountId !== expected[index])) {
      throw new AgentScheduleError('SCHEDULE_INVALID_TARGET', 'An authorized LINE account changed before the schedule operation started.');
    }
    return expected;
  }

  async get(scheduleId: string): Promise<AgentSchedule | null> {
    const result = await this.pool.query<ScheduleRow>(`SELECT ${COLUMNS} FROM agent_schedules WHERE schedule_id = $1`, [scheduleId]);
    return result.rows[0] ? toSchedule(result.rows[0]) : null;
  }

  private async assertEnabledRoom(client: PoolClient, excludeScheduleId: string | null): Promise<void> {
    await client.query('SELECT pg_advisory_xact_lock($1)', [SCHEDULE_LIMIT_LOCK]);
    const count = await client.query<{ count: string }>(
      'SELECT count(*) AS count FROM agent_schedules WHERE enabled AND ($1::uuid IS NULL OR schedule_id <> $1)', [excludeScheduleId]);
    if (Number(count.rows[0]!.count) >= AGENT_SCHEDULE_MAX_ENABLED) {
      throw new AgentScheduleError('SCHEDULE_LIMIT', `At most ${AGENT_SCHEDULE_MAX_ENABLED} schedules can be enabled at once.`);
    }
  }

  /** At most AGENT_SCHEDULE_MAX_RESIDENT enabled resident schedules; the same advisory lock as the enabled count serializes the check. */
  private async assertResidentRoom(client: PoolClient, excludeScheduleId: string | null): Promise<void> {
    await client.query('SELECT pg_advisory_xact_lock($1)', [SCHEDULE_LIMIT_LOCK]);
    const count = await client.query<{ count: string }>(
      'SELECT count(*) AS count FROM agent_schedules WHERE enabled AND resident AND ($1::uuid IS NULL OR schedule_id <> $1)', [excludeScheduleId]);
    if (Number(count.rows[0]!.count) >= AGENT_SCHEDULE_MAX_RESIDENT) {
      throw new AgentScheduleError('SCHEDULE_RESIDENT_LIMIT', `At most ${AGENT_SCHEDULE_MAX_RESIDENT} resident schedules can be enabled at once.`);
    }
  }

  async create(rawInput: AgentScheduleCreateInput, now: Date = new Date(), externalAccountScope: readonly string[] | null = null): Promise<AgentSchedule> {
    const invalid = agentScheduleShapeError(rawInput);
    if (invalid) throw new AgentScheduleError('SCHEDULE_INVALID', invalid);
    const resident = rawInput.resident === true;
    const residentRestartHours = resident ? rawInput.residentRestartHours ?? AGENT_SCHEDULE_RESIDENT_RESTART_DEFAULT_HOURS : null;
    const next = rawInput.enabled ? planNextFire(rawInput.recurrence, rawInput.timezone, now, rawInput.jitterMinutes, () => this.random()) : null;
    if (rawInput.enabled && next === null && rawInput.recurrence.kind !== 'message') throw new AgentScheduleError('SCHEDULE_NO_FUTURE_TIME', 'The schedule has no future fire time.');
    return this.transaction(async (client) => {
      if (externalAccountScope !== null) await this.assertExternalAccountAuthority(client, externalAccountScope);
      if (rawInput.enabled) await this.assertEnabledRoom(client, null);
      if (rawInput.enabled && resident) await this.assertResidentRoom(client, null);
      // Store account references, never live account ids.
      const input = await withAccountRefs(client, rawInput);
      const result = await client.query<ScheduleRow>(
        `INSERT INTO agent_schedules (title, prompt, provider, recurrence_kind, recurrence, timezone, targets, task, task_window, delivery, enabled, next_fire_at, next_nominal_at, jitter_minutes, external_account_scope, resident, resident_restart_hours)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb, $11, $12, $13, $14, $15, $16, $17) RETURNING ${COLUMNS}`,
        [input.title, input.prompt, input.provider, input.recurrence.kind, JSON.stringify(input.recurrence), input.timezone,
          JSON.stringify(input.targets), JSON.stringify(input.task), JSON.stringify(input.window), JSON.stringify(input.delivery), input.enabled, next?.fireAt ?? null, next?.nominal ?? null, input.jitterMinutes,
          externalAccountScope === null ? null : await scopeRefs(client, externalAccountScope), resident, residentRestartHours]);
      return toSchedule(result.rows[0]!);
    });
  }

  async update(scheduleId: string, patch: AgentScheduleUpdatePatch, now: Date = new Date(), externalAccountScope?: readonly string[] | null): Promise<AgentSchedule> {
    return this.transaction(async (client) => {
      const current = (await client.query<ScheduleRow>(`SELECT ${COLUMNS} FROM agent_schedules WHERE schedule_id = $1 FOR UPDATE`, [scheduleId])).rows[0];
      if (!current) throw new AgentScheduleError('SCHEDULE_NOT_FOUND', 'Schedule not found.');
      return this.updateRow(client, scheduleId, patch, now, externalAccountScope === undefined ? current.external_account_scope ?? null : externalAccountScope, current);
    });
  }

  private async updateRow(client: PoolClient, scheduleId: string, rawPatch: AgentScheduleUpdatePatch, now: Date,
    rawExternalAccountScope: readonly string[] | null, current: ScheduleRow): Promise<AgentSchedule> {
    // The stored row holds account references. A patch can hold live account ids; they become references first.
    // A patch that does not name `resident` and makes the stored resident option not eligible (Codex, a program task, `once`) clears the option.
    const patch = await withAccountRefs(client, clearIneligibleResident(
      { provider: current.provider, task: current.task, recurrence: current.recurrence, resident: current.resident }, rawPatch));
    const externalAccountScope = rawExternalAccountScope === null ? null : await scopeRefs(client, rawExternalAccountScope);
    const recurrence = patch.recurrence ?? current.recurrence;
    // The resident option is checked on the merged row. A patch without the two fields keeps the stored values (the MCP tools never set them).
    const resident = patch.resident ?? current.resident;
    const residentRestartHours = resident ? patch.residentRestartHours ?? current.resident_restart_hours ?? AGENT_SCHEDULE_RESIDENT_RESTART_DEFAULT_HOURS : null;
    const invalid = agentScheduleShapeError({ prompt: patch.prompt ?? current.prompt, targets: patch.targets ?? current.targets,
      task: patch.task ?? current.task, delivery: patch.delivery ?? current.delivery, recurrence,
      provider: patch.provider ?? current.provider, resident, residentRestartHours: resident ? residentRestartHours : patch.residentRestartHours ?? null });
    if (invalid) throw new AgentScheduleError('SCHEDULE_INVALID', invalid);
    const timezone = patch.timezone ?? current.timezone;
    const enabled = patch.enabled ?? current.enabled;
    const jitterMinutes = patch.jitterMinutes ?? current.jitter_minutes;
    if (enabled && !current.enabled) await this.assertEnabledRoom(client, scheduleId);
    if (enabled && resident && !(current.enabled && current.resident)) await this.assertResidentRoom(client, scheduleId);
    const retime = patch.recurrence !== undefined || patch.timezone !== undefined || jitterMinutes !== current.jitter_minutes || (enabled && !current.enabled) || (enabled && current.next_fire_at === null);
    let next: { nominal: Date | null; fireAt: Date | null } | null = enabled ? { nominal: current.next_nominal_at ?? current.next_fire_at, fireAt: current.next_fire_at } : null;
    if (enabled && retime) {
      next = planNextFire(recurrence, timezone, now, jitterMinutes, () => this.random());
      if (next === null && recurrence.kind !== 'message') throw new AgentScheduleError('SCHEDULE_NO_FUTURE_TIME', 'The schedule has no future fire time.');
    }
    const result = await client.query<ScheduleRow>(
      `UPDATE agent_schedules SET title = $2, prompt = $3, provider = $4, recurrence_kind = $5, recurrence = $6::jsonb, timezone = $7,
         targets = $8::jsonb, task = $9::jsonb, task_window = $10::jsonb, delivery = $11::jsonb,
         enabled = $12, next_fire_at = $13, next_nominal_at = $14, jitter_minutes = $15, external_account_scope = $16,
         resident = $17, resident_restart_hours = $18,
         rule_revision = rule_revision + 1, receipt_baseline_at = clock_timestamp(),
         updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 microsecond')
       WHERE schedule_id = $1 RETURNING ${COLUMNS}`,
      [scheduleId, patch.title ?? current.title, patch.prompt ?? current.prompt, patch.provider ?? current.provider, recurrence.kind,
        JSON.stringify(recurrence), timezone, JSON.stringify(patch.targets ?? current.targets), JSON.stringify(patch.task ?? current.task),
        JSON.stringify(patch.window ?? current.task_window), JSON.stringify(patch.delivery ?? current.delivery), enabled, next?.fireAt ?? null, next?.nominal ?? null, jitterMinutes,
        externalAccountScope === null ? null : [...new Set(externalAccountScope)], resident, residentRestartHours]);
    return toSchedule(result.rows[0]!);
  }

  async delete(scheduleId: string): Promise<boolean> {
    const result = await this.pool.query('DELETE FROM agent_schedules WHERE schedule_id = $1', [scheduleId]);
    return (result.rowCount ?? 0) > 0;
  }

  async updateExternalScoped(scheduleId: string, patch: AgentScheduleUpdatePatch, allowedAccountIds: readonly string[], requiredAccountIds: readonly string[], now: Date = new Date()): Promise<AgentSchedule> {
    return this.transaction(async (client) => {
      // The stored scope is a list of account references; the allowed and required live ids are converted before the compare.
      const currentAuthority = await scopeRefs(client, await this.assertExternalAccountAuthority(client, allowedAccountIds));
      const current = (await client.query<ScheduleRow>(`SELECT ${COLUMNS} FROM agent_schedules WHERE schedule_id = $1 FOR UPDATE`, [scheduleId])).rows[0];
      const scope = current?.external_account_scope;
      if (current && scope === null) throw new AgentScheduleError('SCHEDULE_NOT_FOUND', APP_SCHEDULE_MESSAGE);
      if (!current || scope === undefined || scope === null || scope.some((accountRef) => !currentAuthority.includes(accountRef))) {
        throw new AgentScheduleError('SCHEDULE_NOT_FOUND', 'Schedule not found.');
      }
      const requiredRefs = await scopeRefs(client, requiredAccountIds);
      if (requiredRefs.some((accountRef) => !scope.includes(accountRef))) {
        throw new AgentScheduleError('SCHEDULE_INVALID_TARGET', 'Schedule target is outside its authorized account scope.');
      }
      const refPatch = await withAccountRefs(client, patch);
      const invalid = agentScheduleShapeError({ prompt: refPatch.prompt ?? current.prompt, targets: refPatch.targets ?? current.targets,
        task: refPatch.task ?? current.task, delivery: refPatch.delivery ?? current.delivery });
      if (invalid) throw new AgentScheduleError('SCHEDULE_INVALID', invalid);
      // Reuse the existing schedule update rules while keeping this row locked; retain the original scope.
      return this.updateRow(client, scheduleId, patch, now, scope, current);
    });
  }

  async deleteExternalScoped(scheduleId: string, allowedAccountIds: readonly string[]): Promise<boolean> {
    return this.transaction(async (client) => {
      const currentAuthority = await scopeRefs(client, await this.assertExternalAccountAuthority(client, allowedAccountIds));
      const app = await client.query('SELECT 1 FROM agent_schedules WHERE schedule_id = $1 AND external_account_scope IS NULL', [scheduleId]);
      if ((app.rowCount ?? 0) > 0) throw new AgentScheduleError('SCHEDULE_NOT_FOUND', APP_SCHEDULE_MESSAGE);
      const result = await client.query(`DELETE FROM agent_schedules WHERE schedule_id = $1 AND external_account_scope IS NOT NULL
        AND external_account_scope <@ $2::text[]`, [scheduleId, currentAuthority]);
      return (result.rowCount ?? 0) > 0;
    });
  }

  /**
   * Claims every due schedule in ONE transaction (FOR UPDATE SKIP LOCKED). Per due row it records exactly one run:
   * missed (older than the grace window), skipped_overlap (the previous job has not finished) or submitting. The next fire
   * time always moves past max(scheduled_for, now): missed slots are never caught up. Only the `submitting` claims are returned;
   * the caller submits them after this transaction commits.
   */
  async claimDue(now: Date, graceMs: number = AGENT_SCHEDULE_CLAIM_GRACE_MS): Promise<AgentScheduleClaimResult> {
    return this.transaction(async (client) => {
      const due = await client.query<ScheduleRow>(
        `SELECT ${COLUMNS} FROM agent_schedules WHERE enabled AND next_fire_at IS NOT NULL AND next_fire_at <= $1
         ORDER BY next_fire_at ASC, schedule_id ASC LIMIT ${CLAIM_BATCH} FOR UPDATE SKIP LOCKED`, [now]);
      const claims: AgentScheduleClaim[] = [];
      let changed = false;
      for (const row of due.rows) {
        const dueAt = row.next_fire_at!;
        const scheduledFor = row.next_nominal_at ?? dueAt;
        let outcome: AgentScheduleRunOutcome;
        if (dueAt.getTime() < now.getTime() - graceMs) outcome = 'missed';
        else {
          const busy = await client.query(
            `SELECT 1 FROM agent_jobs WHERE source_type IN ('schedule', 'ui') AND status IN ('queued', 'running') AND starts_with(source_request_id, $1)
             UNION ALL SELECT 1 FROM agent_schedule_runs WHERE schedule_id = $2 AND outcome = 'submitting' LIMIT 1`,
            [`${AGENT_SCHEDULE_REQUEST_PREFIX}${row.schedule_id}:`, row.schedule_id]);
          outcome = (busy.rowCount ?? 0) > 0 ? 'skipped_overlap' : 'submitting';
        }
        const inserted = await client.query<{ run_id: string }>(
          `INSERT INTO agent_schedule_runs (schedule_id, scheduled_for, outcome) VALUES ($1, $2, $3)
           ON CONFLICT (schedule_id, scheduled_for) DO NOTHING RETURNING run_id`, [row.schedule_id, scheduledFor, outcome]);
        // Plan from max(scheduled_for, now - grace): a following occurrence that has only just passed (a delayed claim) is kept, while stale ones after long downtime are still skipped.
        const next = planNextFire(row.recurrence, row.timezone, new Date(Math.max(scheduledFor.getTime(), now.getTime() - graceMs)), row.jitter_minutes, () => this.random());
        await client.query(
          `UPDATE agent_schedules SET next_fire_at = $2, next_nominal_at = $6, enabled = $3, last_fire_at = $4, last_outcome = $5,
             updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 microsecond') WHERE schedule_id = $1`,
          [row.schedule_id, next?.fireAt ?? null, next !== null, scheduledFor, outcome, next?.nominal ?? null]);
        changed = true;
        const runId = inserted.rows[0]?.run_id;
        if (runId && outcome === 'submitting') {
          const previous = await client.query<{ previous: Date | null }>(
            `SELECT max(scheduled_for) AS previous FROM agent_schedule_runs WHERE schedule_id = $1 AND ${countedOutcomesSql('$3::text')} AND scheduled_for < $2`,
            [row.schedule_id, scheduledFor, row.task.type]);
          claims.push({ runId, scheduleId: row.schedule_id, scheduledFor, title: row.title, prompt: row.prompt, provider: row.provider,
            recurrence: row.recurrence, timezone: row.timezone, targets: row.targets, task: row.task, window: row.task_window, delivery: row.delivery,
            externalAccountScope: row.external_account_scope,
            previousSubmittedFor: previous.rows[0]?.previous ?? null });
        }
      }
      return { claims, changed };
    });
  }

  private async settle(runId: string, outcome: 'submitted' | 'failed' | 'sent' | 'send_failed' | 'send_unknown' | 'no_messages', jobId: string | null): Promise<boolean> {
    return this.transaction(async (client) => {
      const run = await client.query<{ schedule_id: string; scheduled_for: Date }>(
        `UPDATE agent_schedule_runs SET outcome = $2, job_id = $3 WHERE run_id = $1 AND outcome = 'submitting' RETURNING schedule_id, scheduled_for`,
        [runId, outcome, jobId]);
      const row = run.rows[0];
      if (!row) return false;
      await client.query('UPDATE agent_schedules SET last_outcome = $3 WHERE schedule_id = $1 AND last_fire_at = $2', [row.schedule_id, row.scheduled_for, outcome]);
      return true;
    });
  }

  markSubmitted(runId: string, jobId: string): Promise<boolean> { return this.settle(runId, 'submitted', jobId); }
  markFailed(runId: string): Promise<boolean> { return this.settle(runId, 'failed', null); }
  /** System message runs (no Agent job). `send_unknown` is final: the message may have reached LINE and is never retried. */
  markSent(runId: string): Promise<boolean> { return this.settle(runId, 'sent', null); }
  markSendFailed(runId: string): Promise<boolean> { return this.settle(runId, 'send_failed', null); }
  markSendUnknown(runId: string): Promise<boolean> { return this.settle(runId, 'send_unknown', null); }
  /** A new_messages run that found nothing to list: nothing was sent and no job was created. */
  markNoMessages(runId: string): Promise<boolean> { return this.settle(runId, 'no_messages', null); }

  /**
   * Startup recovery: a run left in `submitting` is never retried. An Agent run becomes `missed`; a system message run or a
   * new_messages run may already have reached LINE (or created its job), so it becomes `send_unknown`. Returns how many runs changed.
   */
  async recoverStale(): Promise<number> {
    return this.transaction(async (client) => {
      const stale = await client.query<{ schedule_id: string; scheduled_for: Date; outcome: AgentScheduleRunOutcome }>(
        `UPDATE agent_schedule_runs r SET outcome = CASE WHEN COALESCE((SELECT s.task->>'type' FROM agent_schedules s WHERE s.schedule_id = r.schedule_id), '') IN ('message', 'new_messages')
             THEN 'send_unknown' ELSE 'missed' END
         WHERE r.outcome = 'submitting' AND NOT EXISTS(SELECT 1 FROM agent_schedule_forward_work w WHERE w.run_id=r.run_id)
         RETURNING r.schedule_id, r.scheduled_for, r.outcome`);
      for (const row of stale.rows) {
        await client.query(`UPDATE agent_schedules SET last_outcome = $3 WHERE schedule_id = $1 AND last_fire_at = $2 AND last_outcome = 'submitting'`,
          [row.schedule_id, row.scheduled_for, row.outcome]);
      }
      return stale.rowCount ?? 0;
    });
  }

  /** scheduled_for of the schedule's latest counted run before `scheduledFor`, for the since_last_run window; null when none. */
  async previousSubmittedFor(scheduleId: string, scheduledFor: Date): Promise<Date | null> {
    const result = await this.pool.query<{ previous: Date | null }>(
      `SELECT max(scheduled_for) AS previous FROM agent_schedule_runs WHERE schedule_id = $1 AND scheduled_for < $2
         AND ${countedOutcomesSql("(SELECT task->>'type' FROM agent_schedules WHERE schedule_id = $1)")}`, [scheduleId, scheduledFor]);
    return result.rows[0]?.previous ?? null;
  }

  async listRuns(scheduleId: string, limit = 20): Promise<AgentScheduleRun[]> {
    const bounded = Math.max(1, Math.min(50, Math.floor(limit)));
    // A forward run has no job of its own; the Agent job of a mention rule is stored on its work row, so that job is the job of the run.
    const result = await this.pool.query<RunRow>(
      `SELECT r.run_id, r.schedule_id, r.scheduled_for, r.outcome, COALESCE(r.job_id, f.agent_job_id) AS job_id, r.created_at,
         CASE WHEN char_length(o.final_text) > 200 THEN left(o.final_text, 199) || '…' ELSE o.final_text END AS reply_preview,
         CASE WHEN f.work_id IS NULL THEN NULL ELSE jsonb_build_object('sourceTitle',f.source_title,'accountId',f.account_id,'senderName',f.sender_name,'senderId',f.sender_id,
           'notifyState',f.notify_state,'agentState',f.agent_state,'agentError',f.agent_error,
           'parts',COALESCE((SELECT jsonb_agg(jsonb_build_object('kind',p.kind,'filename',p.filename,'state',p.state,'errorCode',p.error_code) ORDER BY p.part_index)
             FROM agent_schedule_forward_parts p WHERE p.work_id=f.work_id),'[]'::jsonb)) END AS forwarding
       FROM agent_schedule_runs r
       LEFT JOIN agent_schedule_forward_work f ON f.run_id = r.run_id
       LEFT JOIN agent_outputs o ON o.job_id = COALESCE(r.job_id, f.agent_job_id)
       WHERE r.schedule_id = $1 ORDER BY r.scheduled_for DESC LIMIT $2`, [scheduleId, bounded]);
    return result.rows.map(toRun);
  }
}
