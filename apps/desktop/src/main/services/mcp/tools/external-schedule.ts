import { CREATE_SCHEDULE_TOOL_NAME, CreateScheduleToolInputSchema } from '@line-agent/contracts';
import { formatTaipei } from '../../agent-schedule-prompt.js';
import type { McpServiceOptions } from '../options.js';
import { scheduleRecurrence } from './schedule.js';
import { formatValidationIssues } from './shared.js';
import type { McpToolDeps } from './types.js';

type ScheduleHandler = NonNullable<McpServiceOptions['schedules']>;
type CreateInput = ReturnType<typeof CreateScheduleToolInputSchema.parse>;

export interface PreparedExternalCreate {
  handler: ScheduleHandler;
  input: CreateInput;
  targets: NonNullable<CreateInput['targets']>;
  delivery: NonNullable<CreateInput['delivery']> | { mode: 'primary_admin' };
}

export type ExternalCreatePreparation = { error: { code: string; message?: string } } | { prepared: PreparedExternalCreate };

/** create_schedule on the external endpoint, step 1: the handler must be complete, the arguments must parse, the defaults are set. */
export function prepareExternalCreateSchedule(
  deps: Pick<McpServiceOptions, 'schedules'>,
  rawArguments: Record<string, unknown>,
): ExternalCreatePreparation {
  const handler = deps.schedules;
  if (!handler) return { error: { code: 'schedule_not_permitted' } };
  if (!handler.listExternal || !handler.createExternal || !handler.updateExternal || !handler.deleteExternal) return { error: { code: 'schedule_not_permitted' } };
  const parsed = CreateScheduleToolInputSchema.safeParse(rawArguments);
  if (!parsed.success) return { error: { code: 'INVALID_INPUT', message: formatValidationIssues(parsed.error) } };
  const input = parsed.data;
  const targets = input.targets ?? [];
  const delivery = input.delivery ?? { mode: 'primary_admin' as const };
  return { prepared: { handler, input, targets, delivery } };
}

/** create_schedule on the external endpoint, step 2: create the schedule. The caller has checked the account scope. */
export async function executeExternalCreateSchedule(
  toolDeps: Pick<McpToolDeps, 'options'>,
  prepared: PreparedExternalCreate,
  authorizedAccountIds: readonly string[],
  signal: AbortSignal,
): Promise<unknown> {
  const { handler, input, targets, delivery } = prepared;
  const accountScope = [...authorizedAccountIds];
  const schedule = await handler.createExternal!({ title: input.title, prompt: input.prompt ?? '', recurrence: scheduleRecurrence(toolDeps, input.recurrence),
    provider: input.provider ?? 'claude', timezone: input.timezone ?? 'Asia/Taipei', targets,
    task: input.task ?? (targets.length ? { type: 'summary' } : { type: 'custom' }), window: input.window ?? { mode: 'since_last_run' },
    delivery, enabled: input.enabled ?? true, jitterMinutes: input.jitterMinutes ?? 0 }, accountScope, signal);
  const deliveryLabel = schedule.delivery.mode === 'primary_admin' ? '管理員'
    : schedule.delivery.mode === 'line_target' ? schedule.delivery.target.title.trim() || schedule.delivery.target.chatId : '只保存在排程紀錄';
  return { toolName: CREATE_SCHEDULE_TOOL_NAME, schedule, nextFireAtTaipei: schedule.nextFireAt ? formatTaipei(new Date(schedule.nextFireAt)) : null, deliveryLabel };
}
