import { AGENT_ROOM_HISTORY_TOOL_NAME } from '@line-agent/contracts';

/**
 * Internal-only (never in MCP_TOOL_DEFINITIONS, so never on the external endpoint or in a token scope). Offered on the
 * built-in Agent endpoint only to the Agent room or its shared admin-direct chat; tools/call re-checks every time.
 */
export const AGENT_ROOM_HISTORY_TOOL_DEFINITION = {
  name: AGENT_ROOM_HISTORY_TOOL_NAME,
  description:
    "Reads the local Agent room conversation history: the prompts of the operator and the final replies of the Agent. The newest item is first. Call this tool only when the earlier context is needed. Narrow the result with `query` (keyword), `provider`, or the time window `from` and `to`. Prefer a keyword to reading every page. When `nextCursor` is not null, call again with `cursor` = `nextCursor` for the next page. `origin` of an item is `agent_room`, or `line_admin_direct` for the shared 1:1 LINE chat of the operator with the Agent. When `promptTruncated` or `replyTruncated` is true, the text is cut.",
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      query: { type: 'string', minLength: 1, maxLength: 200, description: 'Keyword. Case-insensitive match against prompts and replies.' },
      provider: { type: 'string', enum: ['codex', 'claude', 'agy'] },
      from: { type: 'string', description: 'Start of the window. ISO-8601 datetime with offset.' },
      to: { type: 'string', description: 'End of the window. ISO-8601 datetime with offset.' },
      cursor: { type: 'string', description: 'Take the `nextCursor` of the previous page.' },
      limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
    },
  },
} as const;
