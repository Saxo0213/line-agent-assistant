import {
  CHECKPOINT_SESSION_TOOL_NAME,
  AGENT_MEMORY_TOOL_NAMES,
  type AgentMemoryToolName,
} from '@line-agent/contracts';
import { McpDomainError, runAgentMemoryTool, type AgentMemoryToolResult } from '@line-agent/database';
import type { InternalToolHandler, JobContext, McpToolDeps } from './types.js';

/**
 * save_memory, search_memory, rate_memory, manage_skill, search_skills and set_session_state. The principal is
 * derived from the job row inside the authorization transaction (a job without a principal is refused and audited there). The tool runs in
 * that same transaction. A refusal of the tool keeps its real code.
 */
export async function callAgentMemoryTool(
  deps: McpToolDeps,
  toolName: AgentMemoryToolName,
  rawArguments: Record<string, unknown>,
  context: JobContext,
  signal: AbortSignal,
): Promise<AgentMemoryToolResult> {
  const config = deps.options.agentMemory;
  if (config === false) throw new McpDomainError('SCOPE_DENIED', 'The memory tools are unavailable.');
  // The thresholds are read at each call, so a settings change applies without a restart. A failed read means the code default.
  const threshold = await Promise.resolve(config?.duplicateThreshold?.()).catch(() => undefined);
  const vectorMinMargin = await Promise.resolve(config?.vectorMinMargin?.()).catch(() => undefined);
  const written: string[] = [];
  const outcome = await deps.track(() => deps.options.tokens.executeForInternalAgent<AgentMemoryToolResult>({
    context, toolName, signal,
    execute: async ({ client, memoryActor }) => {
      if (!memoryActor) throw new McpDomainError('SCOPE_DENIED', 'The memory tools are unavailable.');
      if (toolName === CHECKPOINT_SESSION_TOOL_NAME) {
        // The flag is on the live resident process, not in the database: the app checks the guards and sets it.
        const checked = config?.checkpoint ? await config.checkpoint(memoryActor.jobId)
          : { ok: false as const, code: 'no_resident' as const, message: 'There is no resident process to checkpoint.' };
        const outcome: AgentMemoryToolResult = checked.ok ? { data: { toolName, requested: true } } : { error: { code: checked.code, message: checked.message } };
        return { data: outcome, resultCount: checked.ok ? 1 : 0 };
      }
      const { result, events } = await runAgentMemoryTool(client, memoryActor, toolName, rawArguments,
        { ...(threshold === undefined ? {} : { duplicateThreshold: threshold }), ...(vectorMinMargin === undefined ? {} : { vectorMinMargin }),
          ...(config?.embedder ? { embedder: config.embedder } : {}) });
      written.push(...events.map((type) => `${type} ${memoryActor.jobId.slice(0, 8)}`));
      return 'error' in result
        ? { data: result, resultCount: 0, ...(result.error.code === 'invalid_argument' ? { refused: 'INVALID_INPUT' as const } : {}) }
        : { data: result, resultCount: 1 };
    },
  }), signal);
  // One `[conv]` line for each event, after the call. No text and no MID: the event type and the short job id only.
  for (const entry of written) {
    const [type, job] = entry.split(' ');
    try { console.info(`[conv] event=${type} job=${job}`); } catch { /* A diagnostic never changes the call. */ }
  }
  return outcome;
}

export const memoryHandler: InternalToolHandler = {
  // The same array that isAgentMemoryToolName tests, so the table names equal the predicate set.
  names: AGENT_MEMORY_TOOL_NAMES,
  finalCheck: () => false,
  call: (deps, { name, rawArgs, context, signal }) => callAgentMemoryTool(deps, name as AgentMemoryToolName, rawArgs, context, signal),
  respond: (_name, output) => {
    // Like update_chat_notes, a write that already committed is reported, not turned into an error by a late release.
    const handled = output as AgentMemoryToolResult;
    if ('error' in handled) {
      return { content: [{ type: 'text', text: JSON.stringify({ error: handled.error }) }], isError: true };
    }
    return { content: [{ type: 'text', text: JSON.stringify(handled.data) }], structuredContent: handled.data, isError: false };
  },
};
