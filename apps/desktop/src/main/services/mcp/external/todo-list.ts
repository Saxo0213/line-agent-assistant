import { McpDomainError } from '@line-agent/database';
import { TODO_LIST_TOOL_NAME, TodoListInputSchema, type TodoListOutput } from '@line-agent/contracts';
import type { ExternalToolDeps, ExternalToolHandler } from './types.js';

/** todo_list on the external endpoint: read only, limited to the authorized accounts. */
async function callExternalTodoList(deps: ExternalToolDeps, rawArguments: Record<string, unknown>, authorizedAccountIds: readonly string[]): Promise<TodoListOutput> {
  const access = deps.options.todos;
  if (!access) throw new McpDomainError('SCOPE_DENIED', 'The todo list is unavailable.');
  const parsed = TodoListInputSchema.safeParse(rawArguments);
  if (!parsed.success) throw new McpDomainError('INVALID_INPUT', parsed.error.issues[0]?.message ?? 'Invalid arguments.');
  return { toolName: TODO_LIST_TOOL_NAME, todos: await access.list(parsed.data, authorizedAccountIds) };
}

/** todo_list on the external endpoint: read only. todo_add and todo_update are not offered here. The access check stays inside the transaction. */
export const externalTodoListHandler: ExternalToolHandler<undefined, TodoListOutput> = {
  names: [TODO_LIST_TOOL_NAME],
  prepare: () => undefined,
  stageOptions: () => ({}),
  async stage(deps, ctx, _resources, { authorizedAccountIds }) {
    const data = await callExternalTodoList(deps, ctx.rawArgs, authorizedAccountIds);
    return { data, resultCount: data.todos.length };
  },
  async run(_deps, _ctx, _resources, staged) {
    return { kind: 'result', data: staged, isError: false };
  },
};
