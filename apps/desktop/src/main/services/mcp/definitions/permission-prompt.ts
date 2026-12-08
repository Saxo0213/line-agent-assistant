/**
 * Internal-only permission prompt tool (Claude `--permission-prompt-tool`). Offered only on the built-in Agent endpoint to
 * a capability carrying an approval binding; never part of MCP_TOOL_DEFINITIONS, external grants or LINEJS_MCP_TOOLS.
 */
export const REQUEST_PERMISSION_TOOL_NAME = 'request_permission';
export const REQUEST_PERMISSION_TOOL_DEFINITION = {
  name: REQUEST_PERMISSION_TOOL_NAME,
  description: 'Internal LINEJS permission prompt for the built-in Agent.',
  inputSchema: {
    type: 'object',
    properties: {
      tool_name: { type: 'string' },
      input: { type: 'object' },
      tool_use_id: { type: 'string' },
    },
    required: ['tool_name', 'input'],
  },
} as const;
