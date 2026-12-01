import { z } from 'zod';
import { AGENT_TASK_LIMITS } from './agent-task.js';
import { AgentTaskAskSchema } from './agent-task-ask.js';

/** Internal MCP tools of the Agent tasks (docs/design/agent-tasks.md section 5). They are never in the external token scopes. */
export const TASK_CREATE_TOOL_NAME = 'task_create' as const;
export const TASK_ANSWER_TOOL_NAME = 'task_answer' as const;
export const TASK_LIST_TOOL_NAME = 'task_list' as const;
export const TASK_GET_TOOL_NAME = 'task_get' as const;
export const TASK_CANCEL_TOOL_NAME = 'task_cancel' as const;
export const TASK_EVENTS_TOOL_NAME = 'task_events' as const;
export const TASK_UPDATE_TOOL_NAME = 'task_update' as const;
export const TASK_NOTE_SET_TOOL_NAME = 'task_note_set' as const;
export const TASK_NOTE_REMOVE_TOOL_NAME = 'task_note_remove' as const;
export const TASK_STAGE_TOOL_NAME = 'task_stage' as const;
export const TASK_TRIGGER_SET_TOOL_NAME = 'task_trigger_set' as const;
export const TASK_TRIGGER_REMOVE_TOOL_NAME = 'task_trigger_remove' as const;
export const TASK_ASK_TOOL_NAME = 'task_ask' as const;
export const TASK_CLOSE_TOOL_NAME = 'task_close' as const;

export const AGENT_TASK_TOOL_NAMES = [
  TASK_CREATE_TOOL_NAME, TASK_ANSWER_TOOL_NAME, TASK_LIST_TOOL_NAME, TASK_GET_TOOL_NAME, TASK_CANCEL_TOOL_NAME, TASK_EVENTS_TOOL_NAME, TASK_UPDATE_TOOL_NAME,
  TASK_STAGE_TOOL_NAME, TASK_TRIGGER_SET_TOOL_NAME, TASK_TRIGGER_REMOVE_TOOL_NAME, TASK_ASK_TOOL_NAME, TASK_CLOSE_TOOL_NAME,
  TASK_NOTE_SET_TOOL_NAME, TASK_NOTE_REMOVE_TOOL_NAME,
] as const;
export type AgentTaskToolName = (typeof AGENT_TASK_TOOL_NAMES)[number];
export const isAgentTaskToolName = (value: unknown): value is AgentTaskToolName => (AGENT_TASK_TOOL_NAMES as readonly unknown[]).includes(value);

/** The tools of the admin callers (principal internal:ui and internal:primary_admin:*). */
export const AGENT_TASK_ADMIN_TOOL_NAMES: readonly AgentTaskToolName[] = [
  TASK_CREATE_TOOL_NAME, TASK_ANSWER_TOOL_NAME, TASK_LIST_TOOL_NAME, TASK_GET_TOOL_NAME, TASK_CANCEL_TOOL_NAME, TASK_EVENTS_TOOL_NAME, TASK_UPDATE_TOOL_NAME,
];
/** The tools of a task job (principal internal:task:<taskId>); each works on the task of the job only. */
export const AGENT_TASK_JOB_TOOL_NAMES: readonly AgentTaskToolName[] = [
  TASK_GET_TOOL_NAME, TASK_EVENTS_TOOL_NAME, TASK_STAGE_TOOL_NAME, TASK_TRIGGER_SET_TOOL_NAME, TASK_TRIGGER_REMOVE_TOOL_NAME, TASK_ASK_TOOL_NAME, TASK_CLOSE_TOOL_NAME,
  TASK_NOTE_SET_TOOL_NAME, TASK_NOTE_REMOVE_TOOL_NAME,
];

const taskNumber = z.number().int().min(1);
const text = (max: number) => z.string().trim().max(max);

export const TaskCreateToolInputSchema = z.strictObject({
  goal: text(AGENT_TASK_LIMITS.title).min(1),
  doneMeans: text(AGENT_TASK_LIMITS.doneMeans).optional(),
  limits: text(AGENT_TASK_LIMITS.doneMeans).optional(),
  deadlineAt: z.iso.datetime({ offset: true }).optional(),
});
export const TaskAnswerToolInputSchema = z.strictObject({ taskNumber, text: text(AGENT_TASK_LIMITS.text).min(1) });
export const TaskListToolInputSchema = z.strictObject({ status: z.enum(['open', 'all']).default('open'), cursor: z.string().max(200).optional() });
/** A task is named by its number (#n) or its id. A task job may leave both out: the tool then works on the task of the job. */
export const TaskGetToolInputSchema = z.strictObject({ taskNumber: taskNumber.optional(), taskId: z.uuid().optional() });
export const TaskCancelToolInputSchema = z.strictObject({ taskNumber, note: text(AGENT_TASK_LIMITS.text).default('') });
export const TaskUpdateToolInputSchema = z.strictObject({
  taskNumber, goal: text(AGENT_TASK_LIMITS.title).min(1).optional(),
  doneMeans: text(AGENT_TASK_LIMITS.doneMeans).optional(), limits: text(AGENT_TASK_LIMITS.doneMeans).optional(),
}).refine((value) => value.goal !== undefined || value.doneMeans !== undefined || value.limits !== undefined, { message: 'Set at least one of goal, doneMeans and limits.' });
export const TaskNoteSetToolInputSchema = z.strictObject({ key: text(80).min(1), value: text(500).min(1) });
export const TaskNoteRemoveToolInputSchema = z.strictObject({ key: text(80).min(1) });
export const TaskEventsToolInputSchema = z.strictObject({
  taskNumber: taskNumber.optional(), taskId: z.uuid().optional(),
  after: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(AGENT_TASK_LIMITS.eventsPage).optional(),
});
/** Only the open statuses that the Agent sets itself; needs_you comes from task_ask. */
export const TASK_STAGE_STATUSES = ['planned', 'working', 'waiting'] as const;
export const TaskStageToolInputSchema = z.strictObject({
  stageNote: text(2_000), statusLine: text(AGENT_TASK_LIMITS.wait).optional(), status: z.enum(TASK_STAGE_STATUSES).optional(),
});
/** The filter and the recurrence are checked by the repository rules (one place), so they are open objects here. */
export const TaskTriggerSetToolInputSchema = z.strictObject({
  triggerId: z.uuid().optional(),
  kind: z.enum(['message', 'timer', 'recurring']),
  filter: z.record(z.string(), z.unknown()).optional(),
  dueAt: z.iso.datetime({ offset: true }).optional(),
  recurrence: z.record(z.string(), z.unknown()).optional(),
  note: text(200).optional(),
});
export const TaskTriggerRemoveToolInputSchema = z.strictObject({ triggerId: z.uuid() });
export const TaskAskToolInputSchema = AgentTaskAskSchema;
export const TASK_CLOSE_OUTCOMES = ['done', 'refused', 'blocked'] as const;
export const TaskCloseToolInputSchema = z.strictObject({ outcome: z.enum(TASK_CLOSE_OUTCOMES), closeNote: text(AGENT_TASK_LIMITS.text) });
