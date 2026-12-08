import {
  AGENT_ROOM_HISTORY_TOOL_NAME,
  McpAgentRoomHistoryOutputSchema,
  type McpAgentRoomHistoryOutput,
} from '@line-agent/contracts';
import { queryAgentRoomHistory, type InternalAgentExecutionContext } from '@line-agent/database';
import type { InternalToolHandler, McpToolDeps } from './types.js';

/** Agent room history: authorization (re-resolved per call, audited) runs before the input is parsed or any row is read. */
export async function callAgentRoomHistory(
  deps: McpToolDeps,
  rawArguments: unknown,
  context: InternalAgentExecutionContext,
  parentSignal?: AbortSignal,
): Promise<McpAgentRoomHistoryOutput> {
  return deps.track(async (signal) => deps.options.tokens.executeForInternalAgent({
    context,
    toolName: AGENT_ROOM_HISTORY_TOOL_NAME,
    signal,
    execute: async ({ client, sharedAdminChat }) => {
      const page = await queryAgentRoomHistory(client, rawArguments ?? {}, sharedAdminChat ?? null);
      const output = McpAgentRoomHistoryOutputSchema.parse({ toolName: AGENT_ROOM_HISTORY_TOOL_NAME, ...page });
      return { data: output, resultCount: output.items.length };
    },
  }), parentSignal);
}

export const roomHistoryHandler: InternalToolHandler = {
  names: [AGENT_ROOM_HISTORY_TOOL_NAME],
  finalCheck: () => true,
  call: (deps, { rawArgs, context, signal }) => callAgentRoomHistory(deps, rawArgs, context, signal),
  respond: (_name, output) => ({
    content: [{ type: 'text', text: JSON.stringify(output) }],
    structuredContent: output,
    isError: false,
  }),
};
