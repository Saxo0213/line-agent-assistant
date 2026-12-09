import {
  LIST_SCHEDULES_TOOL_NAME,
  CREATE_SCHEDULE_TOOL_NAME,
  UPDATE_SCHEDULE_TOOL_NAME,
  SCHEDULE_TOOL_NAMES,
  CreateScheduleToolInputSchema,
  UpdateScheduleToolInputSchema,
  DeleteScheduleToolInputSchema,
  ListSchedulesToolInputSchema,
  type AgentScheduleRecurrence,
  type ScheduleToolRecurrence,
  type ScheduleToolName,
  type McpInternalToolName,
} from '@line-agent/contracts';
import { AgentScheduleError, McpDomainError } from '@line-agent/database';
import { isScheduledRunRequestId } from '../../agent-schedule-service.js';
import { formatTaipei } from '../../agent-schedule-prompt.js';
import { formatValidationIssues } from './shared.js';
import type { McpServiceOptions } from '../options.js';
import type { InternalStagedToolHandler, McpToolDeps } from './types.js';

type ScheduleOutput = { data: unknown } | { error: { code: string; message?: string } };

type ScheduleJob = { scheduledRun: boolean; provider: 'codex' | 'claude' | 'agy'; accountScope: readonly string[] | null | undefined };

const notPermitted = { error: { code: 'schedule_not_permitted' } } as const;

/** Converts the tool-only { kind: 'once', inMinutes } into the stored { kind: 'once', at }. */
export function scheduleRecurrence(deps: Pick<McpToolDeps, 'options'>, recurrence: ScheduleToolRecurrence): AgentScheduleRecurrence {
  if ('inMinutes' in recurrence) return { kind: 'once', at: new Date((deps.options.now?.() ?? new Date()).getTime() + recurrence.inMinutes * 60_000).toISOString() };
  return recurrence;
}

/**
 * Schedule tools. The principal is re-resolved and audited inside the short authorization transaction (the same
 * principals as the send tools); the schedule work runs after it commits. A job started by a schedule (source type
 * `schedule`, request id `schedule:...`) or by a task (source type `task`) may list but never create, update or delete schedules.
 */
export const scheduleHandler: InternalStagedToolHandler<NonNullable<McpServiceOptions['schedules']>, ScheduleJob> = {
  kind: 'staged',
  // The same array that isScheduleToolName tests, so the table names equal the predicate set.
  names: SCHEDULE_TOOL_NAMES,
  finalCheck: (name) => name === LIST_SCHEDULES_TOOL_NAME,
  prepare: (deps) => {
    const handler = deps.options.schedules;
    if (!handler) return { ok: false, output: notPermitted };
    return { ok: true, resources: handler };
  },
  stageInput: ({ name }) => ({ toolName: name as McpInternalToolName }),
  stage: async (_deps, { context }, _handler, { client, accountScope }) => {
    const row = (await client.query<{ source_type: string; source_request_id: string | null; provider: 'codex' | 'claude' | 'agy' }>(
      'SELECT source_type, source_request_id, provider FROM agent_jobs WHERE job_id = $1', [context.jobId])).rows[0];
    return { data: { scheduledRun: row?.source_type === 'schedule' || row?.source_type === 'task' || isScheduledRunRequestId(row?.source_request_id), provider: row?.provider ?? 'claude' as const,
      accountScope }, resultCount: 0 };
  },
  run: async (deps, { name, rawArgs: rawArguments }, handler, job): Promise<ScheduleOutput> => {
    const toolName = name as ScheduleToolName;
    if (toolName !== LIST_SCHEDULES_TOOL_NAME && job.scheduledRun) {
      return { error: { code: 'SCHEDULE_RUN_FORBIDDEN', message: 'A job started by a schedule or a task cannot create, update or delete schedules.' } };
    }
    const invalid = (error: { issues: ReadonlyArray<{ message: string; path: readonly PropertyKey[] }> }) =>
      ({ error: { code: 'INVALID_INPUT', message: formatValidationIssues(error) } }) as const;
    if (toolName === LIST_SCHEDULES_TOOL_NAME) {
      const parsed = ListSchedulesToolInputSchema.safeParse(rawArguments);
      if (!parsed.success) return invalid(parsed.error);
      const { status } = parsed.data;
      const schedules = (job.accountScope == null ? await handler.list() : await handler.listExternal?.(job.accountScope) ?? []).filter((schedule) => status === 'all' || schedule.enabled === (status === 'active'));
      return { data: { toolName, schedules } };
    }
    if (toolName === CREATE_SCHEDULE_TOOL_NAME) {
      const parsed = CreateScheduleToolInputSchema.safeParse(rawArguments);
      if (!parsed.success) return invalid(parsed.error);
      const input = parsed.data;
      // A schedule stores any provider (codex, claude or agy). Without a named provider it takes the provider of the job.
      const provider = input.provider ?? job.provider;
      const targets = input.targets ?? [];
      const schedule = await handler.create({
        title: input.title, prompt: input.prompt ?? '', recurrence: scheduleRecurrence(deps, input.recurrence), provider,
        timezone: input.timezone ?? 'Asia/Taipei', targets, task: input.task ?? (targets.length > 0 ? { type: 'summary' } : { type: 'custom' }),
        window: input.window ?? { mode: 'since_last_run' }, delivery: input.delivery ?? { mode: 'primary_admin' }, enabled: input.enabled ?? true,
        jitterMinutes: input.jitterMinutes ?? 0,
      });
      let deliveryLabel: string;
      if (schedule.delivery.mode === 'primary_admin') {
        const adminTitle = (await handler.primaryAdminChat())?.title.trim();
        deliveryLabel = adminTitle ? `管理員（${adminTitle}）` : '管理員';
      } else deliveryLabel = schedule.delivery.mode === 'line_target' ? schedule.delivery.target.title.trim() || schedule.delivery.target.chatId : '只保存在排程紀錄';
      return { data: { toolName, schedule, nextFireAtTaipei: schedule.nextFireAt ? formatTaipei(new Date(schedule.nextFireAt)) : null, deliveryLabel } };
    }
    if (toolName === UPDATE_SCHEDULE_TOOL_NAME) {
      const parsed = UpdateScheduleToolInputSchema.safeParse(rawArguments);
      if (!parsed.success) return invalid(parsed.error);
      const { scheduleId, recurrence, ...rest } = parsed.data;
      const patch = { ...rest, ...(recurrence ? { recurrence: scheduleRecurrence(deps, recurrence) } : {}) };
      return { data: { toolName, schedule: await handler.update(scheduleId, patch) } };
    }
    const parsed = DeleteScheduleToolInputSchema.safeParse(rawArguments);
    if (!parsed.success) return invalid(parsed.error);
    if (!await handler.delete(parsed.data.scheduleId)) return { error: { code: 'SCHEDULE_NOT_FOUND', message: 'Schedule not found.' } };
    return { data: { toolName, deleted: true, scheduleId: parsed.data.scheduleId } };
  },
  mapError: (error) => {
    if (error instanceof McpDomainError && (error.code === 'PERMISSION_DENIED' || error.code === 'SCOPE_DENIED')) return notPermitted;
    if (error instanceof AgentScheduleError) return { error: { code: error.code, message: error.message } };
    return undefined;
  },
  respond: (_name, output) => {
    // Like send_to_target, a mutation that already committed is reported, not turned into an error by a late release.
    const scheduled = output as ScheduleOutput;
    if ('error' in scheduled) {
      return { content: [{ type: 'text', text: JSON.stringify({ error: scheduled.error }) }], isError: true };
    }
    return { content: [{ type: 'text', text: JSON.stringify(scheduled.data) }], structuredContent: scheduled.data, isError: false };
  },
};
