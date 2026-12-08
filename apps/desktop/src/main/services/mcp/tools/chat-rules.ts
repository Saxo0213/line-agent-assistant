import { GET_CHAT_RULES_TOOL_NAME, SET_CHAT_RULES_TOOL_NAME } from '@line-agent/contracts';
import { McpDomainError } from '@line-agent/database';
import type { ChatRulesChange } from '../../chat-rules-service.js';
import { AGENTS_MAX_BYTES, isValidRuleName } from '../../chat-rules-files.js';
import type { InternalToolHandler, JobContext, McpToolDeps } from './types.js';

/** get_chat_rules: the rules of the chat of the job. The repository checks the principal and gives the chat. */
export async function callGetChatRules(
  deps: McpToolDeps,
  context: JobContext,
  signal: AbortSignal,
): Promise<{ toolName: typeof GET_CHAT_RULES_TOOL_NAME; base: string; rules: Array<{ name: string; text: string }> }> {
  const access = deps.options.chatRules;
  if (!access) throw new McpDomainError('SCOPE_DENIED', 'The chat rules are unavailable.');
  return deps.track(() => deps.options.tokens.executeForInternalAgent({
    context, toolName: GET_CHAT_RULES_TOOL_NAME, signal,
    execute: async ({ ownChat }) => {
      if (!ownChat) throw new McpDomainError('SCOPE_DENIED', 'The chat rules are unavailable.');
      const read = await access.read(ownChat);
      if (!read.ok) throw new McpDomainError('SCOPE_DENIED', `The chat rules could not be read (${read.reason}).`);
      return { data: { toolName: GET_CHAT_RULES_TOOL_NAME, base: read.base, rules: read.rules }, resultCount: read.rules.length + 1 };
    },
  }), signal);
}

/** set_chat_rules: one change per call, in the chat of the job. The write path is the one of the /rules command. */
export async function callSetChatRules(
  deps: McpToolDeps,
  rawArguments: Record<string, unknown>,
  context: JobContext,
  signal: AbortSignal,
): Promise<{ toolName: typeof SET_CHAT_RULES_TOOL_NAME; action: string; status: 'saved'; name?: string }> {
  const access = deps.options.chatRules;
  if (!access) throw new McpDomainError('SCOPE_DENIED', 'The chat rules are unavailable.');
  return deps.track(() => deps.options.tokens.executeForInternalAgent({
    context, toolName: SET_CHAT_RULES_TOOL_NAME, signal,
    execute: async ({ ownChat }) => {
      if (!ownChat) throw new McpDomainError('SCOPE_DENIED', 'The chat rules are unavailable.');
      const { action, name, text } = rawArguments;
      const extra = Object.keys(rawArguments).filter((key) => key !== 'action' && key !== 'name' && key !== 'text');
      if (extra.length > 0) throw new McpDomainError('INVALID_INPUT', `Unknown field: ${extra[0]}.`);
      if (action !== 'set' && action !== 'clear' && action !== 'add' && action !== 'remove') {
        throw new McpDomainError('INVALID_INPUT', 'action must be set, clear, add or remove.');
      }
      const needsName = action === 'add' || action === 'remove';
      const needsText = action === 'set' || action === 'add';
      if (needsName && (typeof name !== 'string' || !isValidRuleName(name))) {
        throw new McpDomainError('INVALID_INPUT', 'name must have 1 to 32 letters, digits, "_" or "-".');
      }
      if (!needsName && name !== undefined) throw new McpDomainError('INVALID_INPUT', `${action} does not take name.`);
      if (needsText && (typeof text !== 'string' || text.trim() === '')) throw new McpDomainError('INVALID_INPUT', 'text must be a non-empty string.');
      if (!needsText && text !== undefined) throw new McpDomainError('INVALID_INPUT', `${action} does not take text.`);
      const change: ChatRulesChange = action === 'clear' ? { action }
        : action === 'set' ? { action, text: text as string }
          : action === 'add' ? { action, name: name as string, text: text as string }
            : { action, name: name as string };
      const applied = await access.change(ownChat, change);
      if (!applied.ok) {
        const message = {
          marker: 'The text has a reserved rules marker. Remove it, or the AGENTS.md file of this chat has no marker block.',
          too_large: `The rules are too large. The limit is ${AGENTS_MAX_BYTES / 1024} KB.`,
          unsafe: 'The rules folder of this chat is not safe to write.',
          io: 'The rules could not be saved.',
          missing: 'No rule file has this name.',
        }[applied.reason];
        throw new McpDomainError(applied.reason === 'io' || applied.reason === 'unsafe' ? 'SCOPE_DENIED' : 'INVALID_INPUT', message);
      }
      return { data: { toolName: SET_CHAT_RULES_TOOL_NAME, action, status: 'saved' as const, ...(applied.name ? { name: applied.name } : {}) }, resultCount: 1 };
    },
  }), signal);
}

export const chatRulesHandler: InternalToolHandler = {
  names: [GET_CHAT_RULES_TOOL_NAME, SET_CHAT_RULES_TOOL_NAME],
  finalCheck: (name) => name === GET_CHAT_RULES_TOOL_NAME,
  call: (deps, { name, rawArgs, context, signal }) => (name === GET_CHAT_RULES_TOOL_NAME
    ? callGetChatRules(deps, context, signal)
    : callSetChatRules(deps, rawArgs, context, signal)),
  respond: (_name, output) => ({
    content: [{ type: 'text', text: JSON.stringify(output) }],
    structuredContent: output,
    isError: false,
  }),
};
