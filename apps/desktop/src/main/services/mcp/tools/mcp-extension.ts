import {
  AGENT_MCP_EXTENSION_TOOL_NAMES,
  DELETE_MCP_SERVER_TOOL_NAME,
  DeleteMcpServerToolInputSchema,
  LIST_MCP_SERVERS_TOOL_NAME,
  ListMcpServersToolInputSchema,
  SAVE_MCP_SERVER_TOOL_NAME,
  SET_MCP_SERVER_ENABLED_TOOL_NAME,
  SaveMcpServerToolInputSchema,
  SetMcpServerEnabledToolInputSchema,
  type AgentMcpExtensionToolName,
} from '@line-agent/contracts';
import { AgentExtensionsError, McpDomainError, type AgentMcpBindOutcome, type AgentMcpRequestChat } from '@line-agent/database';
import type { InternalToolHandler, JobContext, McpToolDeps } from './types.js';

type ExtensionOutput = { data: Record<string, unknown> } | { error: { code: string; message: string } };

const CHAT_TYPES: readonly string[] = ['direct', 'group', 'room', 'community'];
const invalid = (error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> }): ExtensionOutput => {
  const issue = error.issues[0];
  const where = issue && issue.path.length > 0 ? `${issue.path.map(String).join('.')}: ` : '';
  return { error: { code: 'INVALID_INPUT', message: `${where}${issue?.message ?? 'Invalid arguments.'}` } };
};

/** What the tool result says about the chat binding of a saved server. */
const BINDING_TEXT: Record<AgentMcpBindOutcome, string> = {
  bound: 'The server is bound to this chat. It loads here after the Primary Admin confirms it.',
  already_bound: 'The server was already bound to this chat.',
  no_chat: 'This job has no LINE chat, so the server is bound to no chat. Bind chats on the settings page.',
  community: 'This chat is a community chat, so the server is bound to no chat. Bind chats on the settings page.',
  limit: 'The server already has 512 bound chats, so this chat is not bound.',
};

/**
 * list_mcp_servers, save_mcp_server, delete_mcp_server and set_mcp_server_enabled. The principal (the desktop operator or the Primary Admin) is
 * re-checked and audited inside the short authorization transaction. That transaction also reads the request chat from the job row: a LINE job
 * has one, an Agent room job has none. The work runs after the transaction commits. A refusal keeps its real code.
 */
export async function callMcpExtensionTool(
  deps: McpToolDeps,
  toolName: AgentMcpExtensionToolName,
  rawArguments: Record<string, unknown>,
  context: JobContext,
  signal: AbortSignal,
): Promise<ExtensionOutput> {
  const access = deps.options.mcpExtensions;
  if (!access) throw new McpDomainError('SCOPE_DENIED', 'The MCP extension tools are unavailable.');
  const caller = await deps.track(() => deps.options.tokens.executeForInternalAgent<{ principalId: string; chat: AgentMcpRequestChat | null }>({
    context, toolName, signal,
    execute: async ({ client, principalId }) => {
      const row = (await client.query<{ source_type: string; account_id: string | null; chat_type: string | null; chat_id: string | null }>(
        'SELECT source_type, account_id, chat_type, chat_id FROM agent_jobs WHERE job_id = $1', [context.jobId])).rows[0];
      const chat = row && row.source_type === 'line' && row.account_id && row.chat_id && row.chat_type && CHAT_TYPES.includes(row.chat_type)
        ? { accountId: row.account_id, chatType: row.chat_type as AgentMcpRequestChat['chatType'], chatId: row.chat_id } : null;
      return { data: { principalId, chat }, resultCount: 0 };
    },
  }), signal);

  try {
    if (toolName === LIST_MCP_SERVERS_TOOL_NAME) {
      const parsed = ListMcpServersToolInputSchema.safeParse(rawArguments);
      if (!parsed.success) return invalid(parsed.error);
      return { data: { toolName, servers: await access.list() } };
    }
    if (toolName === SAVE_MCP_SERVER_TOOL_NAME) {
      const parsed = SaveMcpServerToolInputSchema.safeParse(rawArguments);
      if (!parsed.success) return invalid(parsed.error);
      const saved = await access.save(parsed.data, caller.principalId, caller.chat);
      return { data: { toolName, created: saved.created, server: saved.server, awaitingConfirmation: true, keysToFill: saved.server.keysToFill,
        binding: BINDING_TEXT[saved.binding], notified: saved.notified } };
    }
    if (toolName === DELETE_MCP_SERVER_TOOL_NAME) {
      const parsed = DeleteMcpServerToolInputSchema.safeParse(rawArguments);
      if (!parsed.success) return invalid(parsed.error);
      return await access.delete(parsed.data.name, caller.principalId, caller.chat)
        ? { data: { toolName, name: parsed.data.name, deleted: true } }
        : { error: { code: 'NOT_FOUND', message: 'No MCP server has this name.' } };
    }
    const parsed = SetMcpServerEnabledToolInputSchema.safeParse(rawArguments);
    if (!parsed.success) return invalid(parsed.error);
    return { data: { toolName: SET_MCP_SERVER_ENABLED_TOOL_NAME, server: await access.setEnabled(parsed.data.name, parsed.data.enabled, caller.principalId, caller.chat) } };
  } catch (error) {
    if (error instanceof AgentExtensionsError) return { error: { code: error.code === 'INVALID' ? 'INVALID_INPUT' : error.code, message: error.message } };
    throw error;
  }
}

export const mcpExtensionHandler: InternalToolHandler = {
  // The same array that isAgentMcpExtensionToolName tests, so the table names equal the predicate set.
  names: AGENT_MCP_EXTENSION_TOOL_NAMES,
  finalCheck: () => false,
  call: (deps, { name, rawArgs, context, signal }) => callMcpExtensionTool(deps, name as AgentMcpExtensionToolName, rawArgs, context, signal),
  respond: (_name, output) => {
    const worked = output as ExtensionOutput;
    if ('error' in worked) {
      return { content: [{ type: 'text', text: JSON.stringify({ error: worked.error }) }], isError: true };
    }
    return { content: [{ type: 'text', text: JSON.stringify(worked.data) }], structuredContent: worked.data, isError: false };
  },
};
