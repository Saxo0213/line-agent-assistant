import { AGENT_TASK_TOOL_NAMES, type AgentTaskToolName } from '@line-agent/contracts';
import { agentTaskCallerOf, McpDomainError } from '@line-agent/database';
import { runAgentTaskTool, type AgentTaskToolResult } from '../../agent-task-tools.js';
import type { InternalToolHandler, JobContext, McpToolDeps } from './types.js';

/**
 * Task tools. The principal is re-resolved from the job row and audited inside the short authorization transaction (an admin principal
 * may call the admin tools, a task job the job tools; anything else is refused with an AUTH_REJECTED audit row). The task work runs
 * after that transaction commits, for the principal that the transaction resolved.
 */
export async function callTaskTool(
  deps: McpToolDeps,
  toolName: AgentTaskToolName,
  rawArguments: Record<string, unknown>,
  context: JobContext,
  signal: AbortSignal,
): Promise<AgentTaskToolResult> {
  const store = deps.options.tasks;
  if (!store) return { error: { code: 'task_not_permitted', message: 'The task tools are not available.' } };
  let job: { principalId: string; provider: 'codex' | 'claude' | 'agy' };
  try {
    job = await deps.track(() => deps.options.tokens.executeForInternalAgent({
      context, toolName, signal,
      execute: async ({ client, principalId }) => {
        const row = (await client.query<{ provider: 'codex' | 'claude' | 'agy' }>('SELECT provider FROM agent_jobs WHERE job_id = $1', [context.jobId])).rows[0];
        return { data: { principalId, provider: row?.provider ?? 'claude' as const }, resultCount: 0 };
      },
    }), signal);
  } catch (error) {
    // A refusal is audited as AUTH_REJECTED by the repository; the Agent sees one error result.
    if (error instanceof McpDomainError && (error.code === 'PERMISSION_DENIED' || error.code === 'SCOPE_DENIED')) {
      return { error: { code: 'task_not_permitted', message: 'This Agent job does not have permission to use this tool.' } };
    }
    throw error;
  }
  const caller = agentTaskCallerOf(job.principalId);
  if (!caller) return { error: { code: 'task_not_permitted', message: 'This Agent job does not have permission to use this tool.' } };
  return runAgentTaskTool({ store, toolName, rawArguments, caller, job: { jobId: context.jobId, provider: job.provider }, now: deps.options.now?.() ?? new Date() });
}

export const taskHandler: InternalToolHandler = {
  // The same array that isAgentTaskToolName tests, so the table names equal the predicate set.
  names: AGENT_TASK_TOOL_NAMES,
  finalCheck: () => false,
  call: (deps, { name, rawArgs, context, signal }) => callTaskTool(deps, name as AgentTaskToolName, rawArgs, context, signal),
  respond: (_name, output) => {
    const tasked = output as AgentTaskToolResult;
    if ('error' in tasked) {
      return { content: [{ type: 'text', text: JSON.stringify({ error: tasked.error }) }], isError: true };
    }
    return { content: [{ type: 'text', text: JSON.stringify(tasked.data) }], structuredContent: tasked.data as Record<string, unknown>, isError: false };
  },
};
