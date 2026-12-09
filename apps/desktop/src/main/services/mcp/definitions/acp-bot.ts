import {
  ACP_BOT_ARG_MAX_CHARS, ACP_BOT_ARGS_MAX, ACP_BOT_DESCRIPTION_MAX_CHARS, ACP_BOT_NAME_MAX_CHARS, ACP_BOT_PATH_MAX_CHARS, ACP_BOT_TOOL_SCOPE_MAX_CHARS,
  ACP_BOT_TOOL_SCOPES_MAX, ACP_PERMISSION_KINDS, GET_ACP_BOT_REGISTRATION_TOOL_NAME, REGISTER_ACP_BOT_TOOL_NAME,
} from '@line-agent/contracts';

/**
 * ACP bot registration tools. They exist on the external endpoint only, for the token-less local MCP client. A bot token never includes them.
 * The Primary Admin approves a registration in the settings page. No tool call approves it.
 */
export const REGISTER_ACP_BOT_TOOL_DEFINITION = {
  name: REGISTER_ACP_BOT_TOOL_NAME,
  description:
    'Registers an ACP agent as a bot that the Primary Admin can talk to in LINE. The registration waits for the approval of the Primary Admin in the settings page of LINEJS; the bot starts after the approval. ' +
    '`name` is the name that the admin writes after @ in LINE. `command` is the absolute path of an .exe file. An npm adapter registers as the absolute path of node.exe with the script path in `args`. `cwd` is the absolute path of an existing folder. ' +
    '`mcpToolScopes` lists the LINEJS MCP tools that the bot may call; an empty list gives the bot no LINEJS MCP tools. `permissionAllow` lists the tool kinds that the bot may use without a question to the admin. ' +
    'The result has `botId`, `approval` and `changePending`. The same caller that registered a bot can call the tool again with the same `name`. A registration that is not approved yet gets the new content. An approved bot gets a change request that waits for the approval of the admin. ' +
    'The error `NAME_TAKEN` means that another registration uses the name.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['name', 'command', 'cwd'],
    properties: {
      name: { type: 'string', minLength: 1, maxLength: ACP_BOT_NAME_MAX_CHARS, description: `The bot name. ${ACP_BOT_NAME_MAX_CHARS} characters at most, with no white space and no @.` },
      command: { type: 'string', minLength: 1, maxLength: ACP_BOT_PATH_MAX_CHARS, description: 'Absolute path of the .exe file that starts the ACP agent.' },
      args: { type: 'array', maxItems: ACP_BOT_ARGS_MAX, items: { type: 'string', minLength: 1, maxLength: ACP_BOT_ARG_MAX_CHARS }, default: [], description: 'Arguments of the command, one item for each argument.' },
      cwd: { type: 'string', minLength: 1, maxLength: ACP_BOT_PATH_MAX_CHARS, description: 'Absolute path of the working folder.' },
      mcpToolScopes: { type: 'array', maxItems: ACP_BOT_TOOL_SCOPES_MAX, items: { type: 'string', minLength: 1, maxLength: ACP_BOT_TOOL_SCOPE_MAX_CHARS }, default: [], description: 'Names of the LINEJS MCP tools that the bot may call.' },
      permissionAllow: { type: 'array', items: { type: 'string', enum: [...ACP_PERMISSION_KINDS] }, default: [], description: 'Tool kinds that the bot may use without a question to the admin.' },
      description: { type: 'string', minLength: 1, maxLength: ACP_BOT_DESCRIPTION_MAX_CHARS, description: 'What the bot does. It is shown to the admin in the approval list.' },
    },
  },
} as const;

export const GET_ACP_BOT_REGISTRATION_TOOL_DEFINITION = {
  name: GET_ACP_BOT_REGISTRATION_TOOL_NAME,
  description:
    'Gives the registration state of a bot that this caller registered. `approval` is `pending`, `approved` or `rejected`. `changePending` is true when an approved bot has a change request that waits for the approval of the admin. ' +
    'The error `NOT_FOUND` means that this caller has no registration with this `botId`.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['botId'],
    properties: { botId: { type: 'string', format: 'uuid', description: 'The `botId` that `register_acp_bot` returned.' } },
  },
} as const;

export const ACP_BOT_TOOLS = [REGISTER_ACP_BOT_TOOL_DEFINITION, GET_ACP_BOT_REGISTRATION_TOOL_DEFINITION] as const;
