import { CODEX_ASSIST_TOOL_NAME, CodexAssistToolInputSchema } from '@line-agent/contracts';
import { McpDomainError } from '@line-agent/database';
import { CodexAssistError, type CodexAssistResult } from '../../codex-assist-service.js';
import type { InternalToolHandler, JobContext, McpToolDeps } from './types.js';

type CodexAssistOutput = { data: CodexAssistResult } | { error: { code: string; message: string } };

/**
 * codex_assist. The principal is re-resolved and audited inside the short authorization transaction (the desktop operator, the Primary
 * Admin and a task run; anything else is refused with an AUTH_REJECTED audit row). The Codex work runs after that transaction commits,
 * in the workspace of the job row. A failure keeps its real code (codex_unavailable, codex_not_signed_in, codex_timeout, codex_failed,
 * invalid_file); the error message never has the request text.
 */
export async function callCodexAssist(
  deps: McpToolDeps,
  rawArguments: Record<string, unknown>,
  context: JobContext,
  signal: AbortSignal,
): Promise<CodexAssistOutput> {
  const assist = deps.options.codexAssist;
  if (!assist) return { error: { code: 'codex_unavailable', message: 'The Codex CLI is not available.' } };
  let workspacePath: string | null;
  try {
    workspacePath = await deps.track(() => deps.options.tokens.executeForInternalAgent({
      context, toolName: CODEX_ASSIST_TOOL_NAME, signal,
      execute: async ({ client }) => {
        const row = (await client.query<{ workspace_path: string | null }>('SELECT workspace_path FROM agent_jobs WHERE job_id = $1', [context.jobId])).rows[0];
        return { data: row?.workspace_path ?? null, resultCount: 0 };
      },
    }), signal);
  } catch (error) {
    if (error instanceof McpDomainError && (error.code === 'PERMISSION_DENIED' || error.code === 'SCOPE_DENIED')) {
      return { error: { code: 'permission_denied', message: 'This Agent job does not have permission to use this tool.' } };
    }
    throw error;
  }
  const parsed = CodexAssistToolInputSchema.safeParse(rawArguments);
  if (!parsed.success) return { error: { code: 'invalid_argument', message: 'The arguments of codex_assist are not valid.' } };
  try {
    return { data: await assist.run({ request: parsed.data.request, workspaceFiles: parsed.data.workspaceFiles, timeoutMinutes: parsed.data.timeoutMinutes, workspacePath }) };
  } catch (error) {
    if (error instanceof CodexAssistError) return { error: { code: error.code, message: error.message } };
    return { error: { code: 'codex_failed', message: 'The Codex work failed.' } };
  }
}

export const codexAssistHandler: InternalToolHandler = {
  names: [CODEX_ASSIST_TOOL_NAME],
  finalCheck: () => false,
  call: (deps, { rawArgs, context, signal }) => callCodexAssist(deps, rawArgs, context, signal),
  respond: (_name, output) => {
    const assisted = output as CodexAssistOutput;
    if ('error' in assisted) {
      return { content: [{ type: 'text', text: JSON.stringify({ error: assisted.error }) }], isError: true };
    }
    return { content: [{ type: 'text', text: JSON.stringify(assisted.data) }], structuredContent: assisted.data as unknown as Record<string, unknown>, isError: false };
  },
};
