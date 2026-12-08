import {
  CREATE_SCHEDULE_TOOL_NAME,
  CreateScheduleToolInputSchema,
  DELETE_SCHEDULE_TOOL_NAME,
  DeleteScheduleToolInputSchema,
  LIST_SCHEDULES_TOOL_NAME,
  ListSchedulesToolInputSchema,
  SCHEDULE_TOOL_NAMES,
  UPDATE_SCHEDULE_TOOL_NAME,
  UpdateScheduleToolInputSchema,
  type ScheduleToolName,
} from '@line-agent/contracts';
import { AgentScheduleError, McpDomainError } from '@line-agent/database';
import { scheduleTargetsOutsideScope } from '../guards/account-scope.js';
import { executeExternalCreateSchedule, prepareExternalCreateSchedule } from '../tools/external-schedule.js';
import { scheduleRecurrence } from '../tools/schedule.js';
import { formatValidationIssues } from '../tools/shared.js';
import type { ExternalToolDeps, ExternalToolHandler } from './types.js';

/** Runs create_schedule on the external endpoint. Order: prepare (handler, parse), account scope, execute. */
export async function runExternalCreateSchedule(
  deps: ExternalToolDeps,
  rawArguments: Record<string, unknown>,
  authorizedAccountIds: readonly string[],
  signal: AbortSignal,
): Promise<unknown> {
  try {
    const preparation = prepareExternalCreateSchedule(deps.options, rawArguments);
    if ('error' in preparation) return preparation;
    const { prepared } = preparation;
    if (scheduleTargetsOutsideScope(authorizedAccountIds, prepared.targets, prepared.delivery)) {
      return { error: { code: 'SCHEDULE_INVALID_TARGET', message: 'Schedule target is outside the authorized account scope.' } };
    }
    return await executeExternalCreateSchedule(deps, prepared, authorizedAccountIds, signal);
  } catch (error) {
    if (error instanceof AgentScheduleError) return { error: { code: error.code, message: error.message } };
    throw error;
  }
}

/** External local-client schedule list, update and delete happen after the short audited MCP transaction commits. create_schedule runs in runExternalCreateSchedule. */
async function callExternalScheduleTool(deps: ExternalToolDeps, toolName: Exclude<ScheduleToolName, typeof CREATE_SCHEDULE_TOOL_NAME>, rawArguments: Record<string, unknown>, authorizedAccountIds: readonly string[], signal: AbortSignal): Promise<unknown> {
  const handler = deps.options.schedules;
  if (!handler) return { error: { code: 'schedule_not_permitted' } };
  if (!handler.listExternal || !handler.createExternal || !handler.updateExternal || !handler.deleteExternal) return { error: { code: 'schedule_not_permitted' } };
  const invalid = (error: { issues: ReadonlyArray<{ message: string; path: readonly PropertyKey[] }> }) =>
    ({ error: { code: 'INVALID_INPUT', message: formatValidationIssues(error) } });
  try {
    if (toolName === LIST_SCHEDULES_TOOL_NAME) {
      const parsed = ListSchedulesToolInputSchema.safeParse(rawArguments);
      if (!parsed.success) return invalid(parsed.error);
      return { toolName, schedules: (await handler.listExternal(authorizedAccountIds)).filter((schedule) => parsed.data.status === 'all' || schedule.enabled === (parsed.data.status === 'active')) };
    }
    if (toolName === UPDATE_SCHEDULE_TOOL_NAME) {
      const parsed = UpdateScheduleToolInputSchema.safeParse(rawArguments);
      if (!parsed.success) return invalid(parsed.error);
      const { scheduleId, recurrence, ...rest } = parsed.data;
      return { toolName, schedule: await handler.updateExternal(scheduleId, { ...rest, ...(recurrence ? { recurrence: scheduleRecurrence(deps, recurrence) } : {}) }, authorizedAccountIds, signal) };
    }
    const parsed = DeleteScheduleToolInputSchema.safeParse(rawArguments);
    if (!parsed.success) return invalid(parsed.error);
    if (!await handler.deleteExternal(parsed.data.scheduleId, authorizedAccountIds, signal)) return { error: { code: 'SCHEDULE_NOT_FOUND', message: 'Schedule not found.' } };
    return { toolName, deleted: true, scheduleId: parsed.data.scheduleId };
  } catch (error) {
    if (error instanceof AgentScheduleError) return { error: { code: error.code, message: error.message } };
    throw error;
  }
}

export const externalScheduleHandler: ExternalToolHandler<{ handler: NonNullable<ExternalToolDeps['options']['schedules']> }, string[]> = {
  names: SCHEDULE_TOOL_NAMES,
  prepare(deps) {
    const handler = deps.options.schedules;
    if (!handler) throw new McpDomainError('SCOPE_DENIED', 'Schedule tools are unavailable.');
    return { handler };
  },
  stageOptions: () => ({}),
  async stage(_deps, ctx, _resources, { authorizedAccountIds }) {
    const parsed = ctx.toolName === CREATE_SCHEDULE_TOOL_NAME ? CreateScheduleToolInputSchema.safeParse(ctx.rawArgs)
      : ctx.toolName === UPDATE_SCHEDULE_TOOL_NAME ? UpdateScheduleToolInputSchema.safeParse(ctx.rawArgs)
        : ctx.toolName === DELETE_SCHEDULE_TOOL_NAME ? DeleteScheduleToolInputSchema.safeParse(ctx.rawArgs)
          : ListSchedulesToolInputSchema.safeParse(ctx.rawArgs);
    if (!parsed.success) throw new McpDomainError('INVALID_INPUT', formatValidationIssues(parsed.error));
    return { data: authorizedAccountIds };
  },
  async run(deps, ctx, _resources, authorizedAccountIds) {
    if (ctx.signal.aborted || ctx.isClosing()) return { kind: 'rpcError', code: -32800, message: 'Request cancelled before schedule operation started.' };
    ctx.releaseRequestSlot();
    const toolName = ctx.toolName as ScheduleToolName;
    const result = toolName === CREATE_SCHEDULE_TOOL_NAME
      ? await runExternalCreateSchedule(deps, ctx.rawArgs, authorizedAccountIds, ctx.signal)
      : await callExternalScheduleTool(deps, toolName, ctx.rawArgs, authorizedAccountIds, ctx.signal);
    const isError = !!result && typeof result === 'object' && 'error' in result;
    return { kind: 'result', data: result, isError };
  },
};
