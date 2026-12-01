import { z } from 'zod';
import { AgentProviderSchema } from './agent.js';
import { AGENT_TASK_STATUSES } from './agent-task.js';
import { AgentTaskAskSchema } from './agent-task-ask.js';
import { AgentScheduleRecurrenceSchema } from './agent-schedule.js';

/** Read-only view of the Agent tasks (the 任務 page). Local data only; none of these requests reaches LINE. */
const TimestampSchema = z.iso.datetime({ offset: true });
const StatusSchema = z.enum(AGENT_TASK_STATUSES);

export const AgentTaskListFilterSchema = z.strictObject({
  status: z.enum(['open', 'all']),
  cursor: z.string().min(1).max(512).optional(),
});
export type AgentTaskListFilter = z.infer<typeof AgentTaskListFilterSchema>;

export const AgentTaskGetInputSchema = z.strictObject({ taskNumber: z.number().int().positive() });

export const AgentTaskIndexRowSchema = z.strictObject({
  number: z.number().int().positive(),
  taskId: z.uuid(),
  goal: z.string(),
  status: StatusSchema,
  statusLine: z.string().nullable(),
  nextWakeAt: TimestampSchema.nullable(),
  lastActivityAt: TimestampSchema,
  deadlineAt: TimestampSchema,
});
export type AgentTaskIndexRowView = z.infer<typeof AgentTaskIndexRowSchema>;

export const AgentTaskListResultSchema = z.strictObject({
  items: z.array(AgentTaskIndexRowSchema).max(200),
  nextCursor: z.string().nullable(),
});
export type AgentTaskListResult = z.infer<typeof AgentTaskListResultSchema>;

export const AgentTaskViewSchema = z.strictObject({
  taskId: z.uuid(),
  number: z.number().int().positive(),
  status: StatusSchema,
  goal: z.string(),
  doneMeans: z.string().nullable(),
  limits: z.string().nullable(),
  requirementRev: z.number().int().min(0),
  stageNote: z.string().nullable(),
  stageAt: TimestampSchema.nullable(),
  statusLine: z.string().nullable(),
  nextWakeAt: TimestampSchema.nullable(),
  lastActivityAt: TimestampSchema,
  deadlineAt: TimestampSchema,
  closeOutcome: z.enum(['done', 'refused', 'blocked', 'canceled']).nullable(),
  closeNote: z.string().nullable(),
  closedAt: TimestampSchema.nullable(),
  reportState: z.enum(['none', 'pending', 'sent', 'failed']),
  provider: AgentProviderSchema,
  wakeCount: z.number().int().min(0),
  createdByJob: z.string().nullable(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type AgentTaskView = z.infer<typeof AgentTaskViewSchema>;

export const AgentTaskNoteViewSchema = z.strictObject({ key: z.string(), value: z.string(), updatedAt: TimestampSchema });
export type AgentTaskNoteView = z.infer<typeof AgentTaskNoteViewSchema>;

export const AgentTaskOpenAskViewSchema = z.strictObject({
  eventId: z.number().int(),
  text: z.string(),
  ask: AgentTaskAskSchema.nullable().catch(null),
  createdAt: TimestampSchema,
});
export type AgentTaskOpenAskView = z.infer<typeof AgentTaskOpenAskViewSchema>;

export const AgentTaskTriggerViewSchema = z.strictObject({
  triggerId: z.uuid(),
  taskId: z.uuid(),
  kind: z.enum(['message', 'timer', 'recurring', 'deadline']),
  enabled: z.boolean(),
  note: z.string().nullable(),
  filter: z.record(z.string(), z.unknown()).nullable(),
  dueAt: TimestampSchema.nullable(),
  recurrence: AgentScheduleRecurrenceSchema.nullable().catch(null),
  nextFireAt: TimestampSchema.nullable(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type AgentTaskTriggerView = z.infer<typeof AgentTaskTriggerViewSchema>;

export const AgentTaskEventViewSchema = z.strictObject({
  eventId: z.number().int(),
  taskId: z.uuid(),
  kind: z.enum(['made', 'edited', 'status', 'stage', 'asked', 'answered', 'trigger', 'wake', 'closed']),
  actor: z.object({ kind: z.enum(['agent', 'admin', 'system']), id: z.string().optional() }).passthrough(),
  data: z.record(z.string(), z.unknown()),
  createdAt: TimestampSchema,
});
export type AgentTaskEventView = z.infer<typeof AgentTaskEventViewSchema>;

export const AgentTaskDetailSchema = z.strictObject({
  task: AgentTaskViewSchema,
  notes: z.array(AgentTaskNoteViewSchema).max(200),
  openAsks: z.array(AgentTaskOpenAskViewSchema).max(200),
  triggers: z.array(AgentTaskTriggerViewSchema).max(200),
  events: z.array(AgentTaskEventViewSchema).max(200),
});
export type AgentTaskDetail = z.infer<typeof AgentTaskDetailSchema>;
