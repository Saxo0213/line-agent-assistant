import {
  START_WORKER_TOOL_NAME,
  LIST_WORKERS_TOOL_NAME,
  AGENT_WORKER_TOOL_NAMES,
  StartWorkerToolInputSchema,
  ListWorkersToolInputSchema,
  StopWorkerToolInputSchema,
  type AgentWorkerToolName,
} from '@line-agent/contracts';
import { McpDomainError } from '@line-agent/database';
import type { InternalToolHandler, JobContext, McpToolDeps } from './types.js';

type WorkerOutput = { data: Record<string, unknown> } | { error: { code: string; message: string } };

/**
 * start_worker, list_workers and stop_worker. The job (a Codex main Agent job of a LINE direct chat) is re-checked and audited inside the short
 * authorization transaction, which gives the chat of the job. The worker work runs after it commits. A refusal keeps its real code
 * (invalid_argument, worker_limit, not_found).
 */
export async function callWorkerTool(
  deps: McpToolDeps,
  toolName: AgentWorkerToolName,
  rawArguments: Record<string, unknown>,
  context: JobContext,
  signal: AbortSignal,
): Promise<WorkerOutput> {
  const workers = deps.options.workers;
  if (!workers) throw new McpDomainError('SCOPE_DENIED', 'The worker tools are unavailable.');
  const own = await deps.track(() => deps.options.tokens.executeForInternalAgent<{ accountId: string; chatId: string }>({
    context, toolName, signal,
    execute: async ({ ownChat }) => {
      if (!ownChat) throw new McpDomainError('SCOPE_DENIED', 'The worker tools are unavailable.');
      return { data: { accountId: ownChat.accountId, chatId: ownChat.chatId }, resultCount: 0 };
    },
  }), signal);
  const chat = { accountId: own.accountId, chatType: 'direct' as const, chatId: own.chatId };
  const invalid = (error: { issues: ReadonlyArray<{ message: string }> }) => ({ error: { code: 'invalid_argument', message: error.issues[0]?.message ?? 'Invalid arguments.' } });
  if (toolName === START_WORKER_TOOL_NAME) {
    const parsed = StartWorkerToolInputSchema.safeParse(rawArguments);
    if (!parsed.success) return invalid(parsed.error);
    const started = await workers.start(context.jobId, parsed.data.title, parsed.data.task);
    return started.ok ? { data: { toolName, workerId: started.workerId } }
      : { error: { code: started.code, message: 'This chat has 3 open workers. Wait for a worker to end, or stop one.' } };
  }
  if (toolName === LIST_WORKERS_TOOL_NAME) {
    const parsed = ListWorkersToolInputSchema.safeParse(rawArguments);
    if (!parsed.success) return invalid(parsed.error);
    const listed = await workers.list(chat);
    return { data: { toolName, workers: listed.map((worker) => ({ workerId: worker.workerId, title: worker.title, status: worker.status,
      createdAt: worker.createdAt.toISOString(), startedAt: worker.startedAt?.toISOString() ?? null, endedAt: worker.endedAt?.toISOString() ?? null })) } };
  }
  const parsed = StopWorkerToolInputSchema.safeParse(rawArguments);
  if (!parsed.success) return invalid(parsed.error);
  const stopped = await workers.stop(chat, parsed.data.workerId);
  return stopped.ok ? { data: { toolName, workerId: stopped.workerId, status: stopped.status } }
    : { error: { code: stopped.code, message: 'This chat has no such worker.' } };
}

export const workerHandler: InternalToolHandler = {
  // The same array that isAgentWorkerToolName tests, so the table names equal the predicate set.
  names: AGENT_WORKER_TOOL_NAMES,
  finalCheck: () => false,
  call: (deps, { name, rawArgs, context, signal }) => callWorkerTool(deps, name as AgentWorkerToolName, rawArgs, context, signal),
  respond: (_name, output) => {
    // Like send_to_target, a start that already committed is reported, not turned into an error by a late release.
    const worked = output as WorkerOutput;
    if ('error' in worked) {
      return { content: [{ type: 'text', text: JSON.stringify({ error: worked.error }) }], isError: true };
    }
    return { content: [{ type: 'text', text: JSON.stringify(worked.data) }], structuredContent: worked.data, isError: false };
  },
};
