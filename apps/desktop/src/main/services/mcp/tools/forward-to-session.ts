import { FORWARD_TO_SESSION_TOOL_NAME, type ForwardToSessionOutput } from '@line-agent/contracts';
import { McpDomainError } from '@line-agent/database';
import type { InternalToolHandler, JobContext, McpToolDeps } from './types.js';

/**
 * forward_to_session. The principal (Primary Admin, direct chat) is re-resolved and audited inside the short transaction, which also
 * writes the reply. The waiting client wakes after the commit. A refusal is a McpDomainError (INVALID_INPUT, PERMISSION_DENIED).
 */
export async function callForwardToSession(
  deps: McpToolDeps,
  rawArguments: Record<string, unknown>,
  context: JobContext,
  signal: AbortSignal,
): Promise<ForwardToSessionOutput> {
  const sessions = deps.options.externalSessions;
  if (!sessions) throw new McpDomainError('SCOPE_DENIED', 'Session tools are unavailable.');
  const forwarded = await deps.track(() => deps.options.tokens.executeForInternalAgent({
    context, toolName: FORWARD_TO_SESSION_TOOL_NAME, signal,
    execute: async ({ client }) => ({ data: await sessions.forward(client, { jobId: context.jobId, rawInput: rawArguments }), resultCount: 1 }),
  }), signal);
  sessions.notifyReply(forwarded.sessionKey);
  return forwarded.output;
}

export const forwardToSessionHandler: InternalToolHandler = {
  names: [FORWARD_TO_SESSION_TOOL_NAME],
  // Like send_to_target, a reply that already committed is reported, not turned into an error by a late release.
  finalCheck: () => false,
  call: (deps, { rawArgs, context, signal }) => callForwardToSession(deps, rawArgs, context, signal),
  respond: (_name, output) => {
    const forwarded = output as ForwardToSessionOutput;
    return {
      content: [{ type: 'text', text: JSON.stringify(forwarded) }],
      structuredContent: forwarded,
      isError: false,
    };
  },
};
