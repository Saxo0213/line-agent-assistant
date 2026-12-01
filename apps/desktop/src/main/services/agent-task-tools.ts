import {
  AGENT_TASK_ADMIN_TOOL_NAMES, AGENT_TASK_LIMITS,
  TASK_ANSWER_TOOL_NAME, TASK_ASK_TOOL_NAME, TASK_CANCEL_TOOL_NAME, TASK_CLOSE_OUTCOMES, TASK_CLOSE_TOOL_NAME, TASK_CREATE_TOOL_NAME, TASK_EVENTS_TOOL_NAME,
  TASK_GET_TOOL_NAME, TASK_LIST_TOOL_NAME, TASK_STAGE_STATUSES, TASK_STAGE_TOOL_NAME, TASK_TRIGGER_REMOVE_TOOL_NAME, TASK_TRIGGER_SET_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME, TaskUpdateToolInputSchema, TASK_NOTE_SET_TOOL_NAME, TASK_NOTE_REMOVE_TOOL_NAME, TaskNoteSetToolInputSchema, TaskNoteRemoveToolInputSchema, TaskAnswerToolInputSchema, TaskAskToolInputSchema, TaskCancelToolInputSchema, TaskCloseToolInputSchema, TaskCreateToolInputSchema, TaskEventsToolInputSchema,
  TaskGetToolInputSchema, TaskListToolInputSchema, TaskStageToolInputSchema, TaskTriggerRemoveToolInputSchema, TaskTriggerSetToolInputSchema,
  type AgentProvider, type AgentTaskToolName,
} from '@line-agent/contracts';
import { AgentTaskError, type AgentTask, type AgentTaskActor, type AgentTaskCaller, type AgentTaskIndexRow, type AgentTaskRepository } from '@line-agent/database';

/** The repository methods that the task tools use. */
export type AgentTaskToolStore = Pick<AgentTaskRepository,
  'createTask' | 'getTask' | 'getTaskByNumber' | 'listTasks' | 'listEvents' | 'listTriggers' | 'openAsks' | 'updateStage' | 'answer' | 'ask' | 'closeTask'
  | 'setTrigger' | 'removeTrigger' | 'updateRequirement' | 'listNotes' | 'setNote' | 'removeNote'>;

export type AgentTaskToolResult = { data: unknown } | { error: { code: string; message: string } };

const NUMBER = { type: 'integer', minimum: 1, description: 'The task number (#n).' } as const;
const TASK_ID = { type: 'string', format: 'uuid', description: 'The task id.' } as const;
const object = (properties: Record<string, unknown>, required: readonly string[] = []) =>
  ({ type: 'object', additionalProperties: false, properties, ...(required.length > 0 ? { required } : {}) }) as const;

export const TASK_CREATE_TOOL_DEFINITION = {
  name: TASK_CREATE_TOOL_NAME,
  description: 'Creates a task when a request needs work over many runs or a later event (a reply from a person, a time, a change). The first run of the task starts at once and makes the plan; nextWakeAt shows the next timed wake only.',
  inputSchema: object({
    goal: { type: 'string', minLength: 1, maxLength: AGENT_TASK_LIMITS.title, description: 'The result that the requester needs, in one sentence.' },
    doneMeans: { type: 'string', maxLength: AGENT_TASK_LIMITS.doneMeans, description: 'The condition that makes the work complete.' },
    limits: { type: 'string', maxLength: AGENT_TASK_LIMITS.doneMeans, description: 'The limits that the requester gave (money, people, time, what to ask first).' }, deadlineAt: { type: 'string', format: 'date-time', description: 'Default: 30 days from now. At most 90 days.' } }, ['goal']),
} as const;
export const TASK_ANSWER_TOOL_DEFINITION = {
  name: TASK_ANSWER_TOOL_NAME,
  description: 'Records the admin answer to an open question of a task. Find the task number in the admin reply, or use the task of the latest task question in this chat.',
  inputSchema: object({ taskNumber: NUMBER, text: { type: 'string', minLength: 1, maxLength: AGENT_TASK_LIMITS.text } }, ['taskNumber', 'text']),
} as const;
export const TASK_LIST_TOOL_DEFINITION = {
  name: TASK_LIST_TOOL_NAME,
  description: 'Lists tasks as index lines (number, goal, status, status line, next wake) to find a task.',
  inputSchema: object({ status: { type: 'string', enum: ['open', 'all'], default: 'open' }, cursor: { type: 'string', description: 'The nextCursor of the previous page.' } }),
} as const;
export const TASK_GET_TOOL_DEFINITION = {
  name: TASK_GET_TOOL_NAME,
  description: 'Reads one task (index, stage note, requirement, open questions); a task run reads its own task without an id.',
  inputSchema: object({ taskNumber: NUMBER, taskId: TASK_ID }),
} as const;
export const TASK_CANCEL_TOOL_DEFINITION = {
  name: TASK_CANCEL_TOOL_NAME,
  description: 'Cancels a task with a note when the admin drops the goal.',
  inputSchema: object({ taskNumber: NUMBER, note: { type: 'string', maxLength: AGENT_TASK_LIMITS.text } }, ['taskNumber']),
} as const;
export const TASK_UPDATE_TOOL_DEFINITION = {
  name: TASK_UPDATE_TOOL_NAME,
  description: 'Changes the goal, done means or limits of an open task when the admin gives a new instruction; the task wakes with the new requirement.',
  inputSchema: object({ taskNumber: NUMBER, goal: { type: 'string', minLength: 1, maxLength: AGENT_TASK_LIMITS.title },
    doneMeans: { type: 'string', maxLength: AGENT_TASK_LIMITS.doneMeans }, limits: { type: 'string', maxLength: AGENT_TASK_LIMITS.doneMeans } }, ['taskNumber']),
} as const;
export const TASK_EVENTS_TOOL_DEFINITION = {
  name: TASK_EVENTS_TOOL_NAME,
  description: 'Reads the history of a task in pages; a task run reads its own task without an id.',
  inputSchema: object({ taskNumber: NUMBER, taskId: TASK_ID, after: { type: 'integer', minimum: 0, description: 'Read events after this event id.' },
    limit: { type: 'integer', minimum: 1, maximum: AGENT_TASK_LIMITS.eventsPage } }),
} as const;
export const TASK_STAGE_TOOL_DEFINITION = {
  name: TASK_STAGE_TOOL_NAME,
  description: 'Writes the stage of your task (what is done, the next step, what you wait for) before the run ends.',
  inputSchema: object({ stageNote: { type: 'string', maxLength: 2_000 }, statusLine: { type: 'string', maxLength: AGENT_TASK_LIMITS.wait },
    status: { type: 'string', enum: TASK_STAGE_STATUSES } }, ['stageNote']),
} as const;
export const TASK_TRIGGER_SET_TOOL_DEFINITION = {
  name: TASK_TRIGGER_SET_TOOL_NAME,
  description: 'Adds or changes a wake trigger of your task (message, timer or recurring) to choose what wakes you next.',
  inputSchema: object({ triggerId: { type: 'string', format: 'uuid', description: 'Set it to change a trigger.' }, kind: { type: 'string', enum: ['message', 'timer', 'recurring'] },
    filter: { type: 'object', description: 'A message trigger: chats[], senders[] (MIDs), mentionAgent, replyToAgent, keywords[]. Every field that is set must match.' },
    dueAt: { type: 'string', format: 'date-time', description: 'A timer: when it fires.' },
    recurrence: { type: 'object', description: 'A recurring trigger: interval, cron, daily or weekly. At most once in 30 minutes.' },
    note: { type: 'string', maxLength: 200, description: 'For a message trigger: write who must reply, in which chat, and the reply that you wait for (also a question back or a refusal).' } }, ['kind']),
} as const;
export const TASK_TRIGGER_REMOVE_TOOL_DEFINITION = {
  name: TASK_TRIGGER_REMOVE_TOOL_NAME,
  description: 'Removes a wake trigger of your task when it is not necessary any more.',
  inputSchema: object({ triggerId: TASK_ID }, ['triggerId']),
} as const;
export const TASK_ASK_TOOL_DEFINITION = {
  name: TASK_ASK_TOOL_NAME,
  description: 'Asks the admin one to five decisions when you need one or the next step is outside the limits; end the run after the ask, and the answer comes in a later run.',
  inputSchema: object({ context: { type: 'string', maxLength: AGENT_TASK_LIMITS.text },
    questions: { type: 'array', minItems: 1, maxItems: 5, items: object({ prompt: { type: 'string', maxLength: 500 },
      options: { type: 'array', maxItems: 8, items: object({ label: { type: 'string', maxLength: 150 }, detail: { type: 'string', maxLength: 500 } }, ['label']) },
      recommended: { type: 'integer', minimum: 0 }, multi: { type: 'boolean' } }, ['prompt', 'options']) } }, ['questions']),
} as const;
export const TASK_CLOSE_TOOL_DEFINITION = {
  name: TASK_CLOSE_TOOL_NAME,
  description: 'Ends your task as done when the goal is met, or as blocked or refused with the reason. The system sends the closeNote to the admin as the task report.',
  inputSchema: object({ outcome: { type: 'string', enum: TASK_CLOSE_OUTCOMES },
    closeNote: { type: 'string', maxLength: AGENT_TASK_LIMITS.text, description: 'The result for the admin: what is done, the facts the admin needs, and the open points.' } }, ['outcome', 'closeNote']),
} as const;

export const TASK_NOTE_SET_TOOL_DEFINITION = {
  name: TASK_NOTE_SET_TOOL_NAME,
  description: 'Writes one entry of your task notebook (a fact or a decision, with its source and state); the same key replaces the entry. Every run of the task shows the full notebook.',
  inputSchema: object({ key: { type: 'string', minLength: 1, maxLength: 80, description: 'A short name, for example 日期 or 餐廳.' },
    value: { type: 'string', minLength: 1, maxLength: 500, description: 'The fact or decision, its state (確定 or 待確認) and its source, for example 12/10 18:30，確定（小明 14:04）.' } }, ['key', 'value']),
} as const;
export const TASK_NOTE_REMOVE_TOOL_DEFINITION = {
  name: TASK_NOTE_REMOVE_TOOL_NAME,
  description: 'Removes one entry of your task notebook when it is wrong or not necessary.',
  inputSchema: object({ key: { type: 'string', minLength: 1, maxLength: 80 } }, ['key']),
} as const;

export const ADMIN_TASK_TOOLS = [TASK_CREATE_TOOL_DEFINITION, TASK_ANSWER_TOOL_DEFINITION, TASK_LIST_TOOL_DEFINITION, TASK_GET_TOOL_DEFINITION,
  TASK_CANCEL_TOOL_DEFINITION, TASK_EVENTS_TOOL_DEFINITION, TASK_UPDATE_TOOL_DEFINITION] as const;
export const JOB_TASK_TOOLS = [TASK_GET_TOOL_DEFINITION, TASK_EVENTS_TOOL_DEFINITION, TASK_STAGE_TOOL_DEFINITION, TASK_TRIGGER_SET_TOOL_DEFINITION,
  TASK_TRIGGER_REMOVE_TOOL_DEFINITION, TASK_ASK_TOOL_DEFINITION, TASK_CLOSE_TOOL_DEFINITION,
  TASK_NOTE_SET_TOOL_DEFINITION, TASK_NOTE_REMOVE_TOOL_DEFINITION] as const;

/** The index line of a task: one line per task. */
export function taskIndexLine(task: AgentTask | AgentTaskIndexRow) {
  return { number: task.number, taskId: task.taskId, goal: task.goal, status: task.status, statusLine: task.statusLine, nextWakeAt: task.nextWakeAt,
    lastActivityAt: task.lastActivityAt, deadlineAt: task.deadlineAt, needsYou: task.status === 'needs_you' };
}

const refuse = (code: string, message: string): AgentTaskToolResult => ({ error: { code, message } });
const NOT_FOUND = (): AgentTaskToolResult => refuse('not_found', 'The task does not exist.');
const issues = (error: { issues: ReadonlyArray<{ message: string; path: readonly PropertyKey[] }> }): string =>
  error.issues.slice(0, 5).map(({ message, path }) => `${path.length ? `${path.map(String).join('.')}: ` : ''}${message}`).join('; ') || 'Invalid input.';

/**
 * Runs one task tool for an authorized caller. The caller comes from the principal of the job row (checked before this call).
 * A task job works on its own task only: any other task id or number is refused as not_found, like a task that does not exist.
 */
export async function runAgentTaskTool(input: {
  store: AgentTaskToolStore; toolName: AgentTaskToolName; rawArguments: unknown; caller: AgentTaskCaller;
  job: { jobId: string; provider: AgentProvider }; now: Date;
}): Promise<AgentTaskToolResult> {
  const { store, caller, job, now } = input;
  const actor: AgentTaskActor = caller.kind === 'admin' ? { kind: 'admin' } : { kind: 'agent', id: caller.taskId };
  const own = caller.kind === 'task' ? caller.taskId : null;
  /** The task that the call names. An admin names it; a task job names itself or nothing. */
  const target = async (args: { taskNumber?: number | undefined; taskId?: string | undefined }): Promise<AgentTask | AgentTaskToolResult> => {
    let found: AgentTask | null;
    if (args.taskNumber !== undefined) found = await store.getTaskByNumber(args.taskNumber);
    else if (args.taskId !== undefined) found = await store.getTask(args.taskId);
    else if (own !== null) found = await store.getTask(own);
    else return refuse('invalid_argument', 'Name the task with taskNumber or taskId.');
    if (!found || (own !== null && found.taskId !== own)) return NOT_FOUND();
    return found;
  };
  const isTask = (value: AgentTask | AgentTaskToolResult): value is AgentTask => 'taskId' in value;
  // The job tools work on the task of the job. An admin has none, so the call is refused (the authorization already refuses it).
  if (own === null && !AGENT_TASK_ADMIN_TOOL_NAMES.includes(input.toolName)) return NOT_FOUND();
  try {
    switch (input.toolName) {
      case TASK_CREATE_TOOL_NAME: {
        const args = TaskCreateToolInputSchema.safeParse(input.rawArguments);
        if (!args.success) return refuse('invalid_argument', issues(args.error));
        const task = await store.createTask({ goal: args.data.goal, ...(args.data.doneMeans !== undefined ? { doneMeans: args.data.doneMeans } : {}),
          ...(args.data.limits !== undefined ? { limits: args.data.limits } : {}), ...(args.data.deadlineAt !== undefined ? { deadlineAt: new Date(args.data.deadlineAt) } : {}),
          provider: job.provider, actor, createdByJob: job.jobId, now });
        return { data: { task: taskIndexLine(task) } };
      }
      case TASK_ANSWER_TOOL_NAME: {
        const args = TaskAnswerToolInputSchema.safeParse(input.rawArguments);
        if (!args.success) return refuse('invalid_argument', issues(args.error));
        return { data: { task: taskIndexLine(await store.answer(args.data.taskNumber, args.data.text, actor, now)) } };
      }
      case TASK_LIST_TOOL_NAME: {
        const args = TaskListToolInputSchema.safeParse(input.rawArguments);
        if (!args.success) return refuse('invalid_argument', issues(args.error));
        const page = await store.listTasks({ status: args.data.status, ...(args.data.cursor !== undefined ? { cursor: args.data.cursor } : {}) });
        return { data: { items: page.items.map(taskIndexLine), nextCursor: page.nextCursor } };
      }
      case TASK_GET_TOOL_NAME: {
        const args = TaskGetToolInputSchema.safeParse(input.rawArguments);
        if (!args.success) return refuse('invalid_argument', issues(args.error));
        const task = await target(args.data);
        if (!isTask(task)) return task;
        const asks = await store.openAsks(task.taskId);
        const notes = await store.listNotes(task.taskId);
        return { data: { task: taskIndexLine(task), stageNote: task.stageNote, stageAt: task.stageAt, notes,
          requirement: { goal: task.goal, doneMeans: task.doneMeans, limits: task.limits, requirementRev: task.requirementRev },
          closeOutcome: task.closeOutcome, closeNote: task.closeNote, asks } };
      }
      case TASK_CANCEL_TOOL_NAME: {
        const args = TaskCancelToolInputSchema.safeParse(input.rawArguments);
        if (!args.success) return refuse('invalid_argument', issues(args.error));
        const task = await store.getTaskByNumber(args.data.taskNumber);
        if (!task) return NOT_FOUND();
        return { data: { task: taskIndexLine(await store.closeTask(task.taskId, { outcome: 'canceled', closeNote: args.data.note }, actor, now)) } };
      }
      case TASK_UPDATE_TOOL_NAME: {
        const args = TaskUpdateToolInputSchema.safeParse(input.rawArguments);
        if (!args.success) return refuse('invalid_argument', issues(args.error));
        const task = await store.getTaskByNumber(args.data.taskNumber);
        if (!task) return NOT_FOUND();
        return { data: { task: taskIndexLine(await store.updateRequirement(task.taskId, { ...(args.data.goal !== undefined ? { goal: args.data.goal } : {}),
          ...(args.data.doneMeans !== undefined ? { doneMeans: args.data.doneMeans } : {}), ...(args.data.limits !== undefined ? { limits: args.data.limits } : {}) }, actor, now)) } };
      }
      case TASK_EVENTS_TOOL_NAME: {
        const args = TaskEventsToolInputSchema.safeParse(input.rawArguments);
        if (!args.success) return refuse('invalid_argument', issues(args.error));
        const task = await target(args.data);
        if (!isTask(task)) return task;
        const events = await store.listEvents(task.taskId, { ...(args.data.after !== undefined ? { after: args.data.after } : {}), ...(args.data.limit !== undefined ? { limit: args.data.limit } : {}) });
        return { data: { events } };
      }
      case TASK_STAGE_TOOL_NAME: {
        const args = TaskStageToolInputSchema.safeParse(input.rawArguments);
        if (!args.success) return refuse('invalid_argument', issues(args.error));
        const task = await store.updateStage(own!, { stageNote: args.data.stageNote, ...(args.data.statusLine !== undefined ? { statusLine: args.data.statusLine } : {}),
          ...(args.data.status !== undefined ? { status: args.data.status } : {}) }, actor, now);
        return { data: { task: taskIndexLine(task) } };
      }
      case TASK_NOTE_SET_TOOL_NAME: {
        const args = TaskNoteSetToolInputSchema.safeParse(input.rawArguments);
        if (!args.success) return refuse('invalid_argument', issues(args.error));
        return { data: { notes: await store.setNote(own!, args.data.key, args.data.value, actor, now) } };
      }
      case TASK_NOTE_REMOVE_TOOL_NAME: {
        const args = TaskNoteRemoveToolInputSchema.safeParse(input.rawArguments);
        if (!args.success) return refuse('invalid_argument', issues(args.error));
        return { data: { notes: await store.removeNote(own!, args.data.key, actor, now) } };
      }
      case TASK_TRIGGER_SET_TOOL_NAME: {
        const args = TaskTriggerSetToolInputSchema.safeParse(input.rawArguments);
        if (!args.success) return refuse('invalid_argument', issues(args.error));
        const trigger = await store.setTrigger(own!, { kind: args.data.kind, ...(args.data.triggerId !== undefined ? { triggerId: args.data.triggerId } : {}),
          ...(args.data.filter !== undefined ? { filter: args.data.filter } : {}), ...(args.data.dueAt !== undefined ? { dueAt: new Date(args.data.dueAt) } : {}),
          ...(args.data.recurrence !== undefined ? { recurrence: args.data.recurrence } : {}), ...(args.data.note !== undefined ? { note: args.data.note } : {}) }, actor, now);
        return { data: { trigger } };
      }
      case TASK_TRIGGER_REMOVE_TOOL_NAME: {
        const args = TaskTriggerRemoveToolInputSchema.safeParse(input.rawArguments);
        if (!args.success) return refuse('invalid_argument', issues(args.error));
        // A trigger of another task is refused as not_found.
        if (!(await store.listTriggers(own!)).some((trigger) => trigger.triggerId === args.data.triggerId)) return refuse('not_found', 'The trigger does not exist.');
        return { data: { trigger: await store.removeTrigger(args.data.triggerId, actor, now) } };
      }
      case TASK_ASK_TOOL_NAME: {
        const args = TaskAskToolInputSchema.safeParse(input.rawArguments);
        if (!args.success) return refuse('invalid_argument', issues(args.error));
        // Only the task changes here. The admin message is sent by the report step, not by this tool.
        const asked = await store.ask(own!, args.data, actor, now);
        return { data: { task: taskIndexLine(asked.task), text: asked.text } };
      }
      case TASK_CLOSE_TOOL_NAME: {
        const args = TaskCloseToolInputSchema.safeParse(input.rawArguments);
        if (!args.success) return refuse('invalid_argument', issues(args.error));
        const task = await store.closeTask(own!, { outcome: args.data.outcome, closeNote: args.data.closeNote }, actor, now);
        return { data: { task: taskIndexLine(task), closeOutcome: task.closeOutcome } };
      }
    }
  } catch (error) {
    if (error instanceof AgentTaskError) return refuse(error.code, error.message);
    throw error;
  }
}
