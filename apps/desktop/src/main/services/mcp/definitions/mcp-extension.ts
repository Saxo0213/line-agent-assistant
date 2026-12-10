import {
  DELETE_MCP_SERVER_TOOL_NAME,
  LIST_MCP_SERVERS_TOOL_NAME,
  SAVE_MCP_SERVER_TOOL_NAME,
  SET_MCP_SERVER_ENABLED_TOOL_NAME,
} from '@line-agent/contracts';

/**
 * MCP extension registration tools. Offered only to the desktop operator and the Primary Admin (the gate is in McpTokenRepository).
 * The Agent saves a server like the manual add on the settings page. The server loads only after the Primary Admin confirms it.
 */
export const LIST_MCP_SERVERS_TOOL_DEFINITION = {
  name: LIST_MCP_SERVERS_TOOL_NAME,
  description:
    'Lists the extra MCP servers of the Agent. Each server has `name`, `transport`, `command` and `args` or `url`, `providers`, `enabled`, `source`, `envKeys`, `headerKeys`, `chatCount` (the number of chats that load it), ' +
    '`awaitingConfirmation` and `keysToFill` (the key names that have no value yet). It never returns an environment value or a header value. Call it before you save a server, so that you know the names that exist.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  _meta: { 'anthropic/alwaysLoad': true },
} as const;

export const SAVE_MCP_SERVER_TOOL_DEFINITION = {
  name: SAVE_MCP_SERVER_TOOL_NAME,
  description:
    'Saves one MCP server, in the same way as the manual add on the settings page. A `name` that exists changes that server. A value that you leave out keeps the stored value. ' +
    'The server is stored disabled and waits for confirmation. The system sends the Primary Admin a LINE message with the definition. The server loads and starts only after the Primary Admin confirms it with `/擴充 確認 <name>` in LINE or with the confirm button on the settings page. ' +
    'For `stdio`, give `command`, `args` and `env`. For `http`, give `url` (http or https) and `headers`. ' +
    'Never ask a user for a secret in chat. Give an `env` or `headers` key with an empty value (for example `"Authorization": ""`) when the server needs a secret. ' +
    'The key is then "to fill": the Primary Admin enters the value on the settings page (Settings, Assistant, Agent extension tools), and the server cannot be confirmed before that. ' +
    'Give a value only when it is not a secret. The result has `server` (with `envKeys`, `headerKeys`, `keysToFill`), `created`, `binding` (what happened to the chat binding) and `notified` (true when the LINE message was sent). ' +
    'The result never has an environment value or a header value. The error code `INVALID_INPUT` says which rule failed. The error codes `NAME_TAKEN` and `LIMIT` (32 servers) report a conflict.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['name', 'transport'],
    properties: {
      name: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,39}$', description: 'Lowercase letters, digits, "_" or "-"; no "__"; not `linejs`; not a name that starts with `claude_ai`.' },
      transport: { type: 'string', enum: ['stdio', 'http'] },
      command: { type: 'string', maxLength: 1024, description: 'Only for `stdio`.' },
      args: { type: 'array', maxItems: 64, items: { type: 'string', maxLength: 4096 }, description: 'Only for `stdio`.' },
      env: { type: 'object', additionalProperties: { type: 'string', maxLength: 8192 }, description: 'Only for `stdio`. Environment variable name to value. An empty value means "to fill". Names do not start with LINEJS_.' },
      url: { type: 'string', maxLength: 2048, description: 'Only for `http`.' },
      headers: { type: 'object', additionalProperties: { type: 'string', maxLength: 8192 }, description: 'Only for `http`. Header name to value. An empty value means "to fill".' },
      auth: { type: 'string', enum: ['headers', 'oauth'], description: 'Only for `http`. `headers` (default): the stored `headers` sign in. `oauth`: the server uses the MCP OAuth login; give no `Authorization` header. The Primary Admin presses the login button on the settings page, and a successful login counts as the confirmation.' },
      providers: { type: 'array', minItems: 1, maxItems: 2, uniqueItems: true, items: { type: 'string', enum: ['claude', 'codex'] }, default: ['claude', 'codex'] },
    },
  },
  _meta: { 'anthropic/alwaysLoad': true },
} as const;

export const DELETE_MCP_SERVER_TOOL_DEFINITION = {
  name: DELETE_MCP_SERVER_TOOL_NAME,
  description:
    'Deletes the MCP server that has `name`, with its chat bindings and stored values. The result is `{"name":"...","deleted":true}`. The error code `NOT_FOUND` means that no server has this name.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string' } } },
  _meta: { 'anthropic/alwaysLoad': true },
} as const;

export const SET_MCP_SERVER_ENABLED_TOOL_DEFINITION = {
  name: SET_MCP_SERVER_ENABLED_TOOL_NAME,
  description:
    'Disables or enables the MCP server that has `name`. Disabling always works. Enabling works only for a server that the Primary Admin has confirmed. ' +
    'A server that waits for confirmation gives the error code `AWAITING_CONFIRMATION`: ask the Primary Admin to confirm it. The error code `NOT_FOUND` means that no server has this name. The result has `server` in the format of `list_mcp_servers`.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['name', 'enabled'], properties: { name: { type: 'string' }, enabled: { type: 'boolean' } } },
  _meta: { 'anthropic/alwaysLoad': true },
} as const;

export const MCP_EXTENSION_TOOL_DEFINITIONS = [
  LIST_MCP_SERVERS_TOOL_DEFINITION, SAVE_MCP_SERVER_TOOL_DEFINITION, DELETE_MCP_SERVER_TOOL_DEFINITION, SET_MCP_SERVER_ENABLED_TOOL_DEFINITION,
] as const;
