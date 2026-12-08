import {
  TODO_LIST_TOOL_NAME,
  TODO_ADD_TOOL_NAME,
  TODO_UPDATE_TOOL_NAME,
  TodoListInputSchema,
  TodoAddInputSchema,
  TodoUpdateInputSchema,
  type TodoAddOutput,
  type TodoListOutput,
  type TodoToolName,
  type TodoUpdateOutput,
} from '@line-agent/contracts';
import { McpDomainError, TodoError } from '@line-agent/database';
import type { InternalToolHandler, JobContext, McpToolDeps } from './types.js';

/**
 * todo_list, todo_add and todo_update. The repository decides who may call each tool (re-derived from the job row on every call), derives the
 * chat of todo_add and audits every call and refusal. The source of a todo that a tool adds is always `agent`.
 */
export async function callTodo(
  deps: McpToolDeps,
  toolName: TodoToolName,
  rawArguments: Record<string, unknown>,
  context: JobContext,
  signal: AbortSignal,
): Promise<TodoListOutput | TodoAddOutput | TodoUpdateOutput> {
  const access = deps.options.todos;
  if (!access) throw new McpDomainError('SCOPE_DENIED', 'The todo list is unavailable.');
  const parsed = toolName === TODO_LIST_TOOL_NAME ? TodoListInputSchema.safeParse(rawArguments)
    : toolName === TODO_ADD_TOOL_NAME ? TodoAddInputSchema.safeParse(rawArguments) : TodoUpdateInputSchema.safeParse(rawArguments);
  const requestedChat = toolName === TODO_ADD_TOOL_NAME && parsed.success ? (parsed.data as { chat?: Parameters<typeof access.add>[0]['chat'] }).chat : undefined;
  return deps.track(() => deps.options.tokens.executeForInternalAgent<TodoListOutput | TodoAddOutput | TodoUpdateOutput>({
    context, toolName, signal,
    ...(requestedChat ? { requestedTodoChat: requestedChat } : {}),
    execute: async ({ todoChat, todoScheduleId }) => {
      if (!parsed.success) throw new McpDomainError('INVALID_INPUT', parsed.error.issues[0]?.message ?? 'Invalid arguments.');
      try {
        if (toolName === TODO_LIST_TOOL_NAME) {
          const todos = await access.list(parsed.data as Parameters<typeof access.list>[0]);
          return { data: { toolName: TODO_LIST_TOOL_NAME, todos }, resultCount: todos.length };
        }
        if (toolName === TODO_ADD_TOOL_NAME) {
          if (!todoChat) throw new McpDomainError('SCOPE_DENIED', 'The todo list is unavailable.');
          const input = parsed.data as { text: string; sourceMessageId?: string };
          const added = await access.add({ chat: todoChat, text: input.text, source: 'agent', sourceMessageId: input.sourceMessageId ?? null,
            jobId: context.jobId, scheduleId: todoScheduleId ?? null });
          return { data: { toolName: TODO_ADD_TOOL_NAME, created: added.created, todo: added.todo }, resultCount: added.created ? 1 : 0 };
        }
        const input = parsed.data as { todoId: string; status: Parameters<typeof access.update>[1] };
        return { data: { toolName: TODO_UPDATE_TOOL_NAME, todo: await access.update(input.todoId, input.status) }, resultCount: 1 };
      } catch (error) {
        if (error instanceof TodoError) throw new McpDomainError('INVALID_INPUT', error.message, { cause: error });
        throw error;
      }
    },
  }), signal);
}

export const todoHandler: InternalToolHandler = {
  names: [TODO_LIST_TOOL_NAME, TODO_ADD_TOOL_NAME, TODO_UPDATE_TOOL_NAME],
  // Like update_chat_notes, a write that already committed is reported, not turned into an error by a late release.
  finalCheck: (name) => name === TODO_LIST_TOOL_NAME,
  call: (deps, { name, rawArgs, context, signal }) => callTodo(deps, name as TodoToolName, rawArgs, context, signal),
  respond: (_name, output) => ({
    content: [{ type: 'text', text: JSON.stringify(output) }],
    structuredContent: output,
    isError: false,
  }),
};
