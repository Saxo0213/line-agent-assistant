import {
  GET_SUMMARY_GUIDE_TOOL_NAME,
  SET_SUMMARY_GUIDE_TOOL_NAME,
  type ConversationKey,
} from '@line-agent/contracts';
import { McpDomainError } from '@line-agent/database';
import type { InternalToolHandler, JobContext, McpToolDeps } from './types.js';

/**
 * get_summary_guide: the same permission and chat visibility as query_target_messages (a chat-scoped job may name only its own
 * chats). The chat rule is read only for the chat that the call names, or else for the chat of a chat-scoped job.
 */
export async function callGetSummaryGuide(
  deps: McpToolDeps,
  rawArguments: Record<string, unknown>,
  context: JobContext,
  signal: AbortSignal,
): Promise<{ toolName: typeof GET_SUMMARY_GUIDE_TOOL_NAME; text: string }> {
  const access = deps.options.summaryGuide;
  if (!access) throw new McpDomainError('SCOPE_DENIED', 'The summary rules are unavailable.');
  const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
  const accountId = text(rawArguments.accountId);
  const chatType = text(rawArguments.chatType);
  const chatId = text(rawArguments.chatId);
  const guide = await deps.track(() => deps.options.tokens.executeForInternalAgent({
    context, toolName: GET_SUMMARY_GUIDE_TOOL_NAME, signal,
    ...(accountId ? { requestedAccountId: accountId } : {}),
    requestedChat: { ...(chatType ? { chatType: chatType as ConversationKey['chatType'] } : {}), ...(chatId ? { chatId } : {}) },
    execute: async ({ conversationScope }) => {
      const chat = accountId && chatType && chatId ? { accountId, chatType, chatId }
        : conversationScope ? { accountId: conversationScope.accountId, chatType: conversationScope.chatType, chatId: conversationScope.chatId }
          : null;
      return { data: await access.read(chat), resultCount: 1 };
    },
  }), signal);
  if (guide === null) throw new McpDomainError('SCOPE_DENIED', 'The summary rules are unavailable.');
  return { toolName: GET_SUMMARY_GUIDE_TOOL_NAME, text: guide };
}

/** set_summary_guide: only a job of the Primary Admin in the 1:1 chat or an Agent room job. Exactly one of text and reset. */
export async function callSetSummaryGuide(
  deps: McpToolDeps,
  rawArguments: Record<string, unknown>,
  context: JobContext,
  signal: AbortSignal,
): Promise<{ toolName: typeof SET_SUMMARY_GUIDE_TOOL_NAME; status: 'saved' | 'reset' }> {
  const access = deps.options.summaryGuide;
  if (!access) throw new McpDomainError('SCOPE_DENIED', 'The summary rules are unavailable.');
  return deps.track(() => deps.options.tokens.executeForInternalAgent<{ toolName: typeof SET_SUMMARY_GUIDE_TOOL_NAME; status: 'saved' | 'reset' }>({
    context, toolName: SET_SUMMARY_GUIDE_TOOL_NAME, signal,
    execute: async () => {
      const { text, reset } = rawArguments;
      const hasText = text !== undefined;
      const hasReset = reset !== undefined;
      if (hasText === hasReset || (hasText && (typeof text !== 'string' || text.trim() === '')) || (hasReset && reset !== true)) {
        throw new McpDomainError('INVALID_INPUT', 'Give either a non-empty text or reset: true.');
      }
      if (hasText) {
        const saved = await access.write(text as string);
        if (saved === 'invalid') throw new McpDomainError('INVALID_INPUT', 'The text is empty.');
        if (saved === 'io') throw new McpDomainError('SCOPE_DENIED', 'The summary rules could not be saved.');
        return { data: { toolName: SET_SUMMARY_GUIDE_TOOL_NAME, status: 'saved' as const }, resultCount: 1 };
      }
      if (!(await access.reset())) throw new McpDomainError('SCOPE_DENIED', 'The default summary rules could not be restored.');
      return { data: { toolName: SET_SUMMARY_GUIDE_TOOL_NAME, status: 'reset' as const }, resultCount: 1 };
    },
  }), signal);
}

export const summaryGuideHandler: InternalToolHandler = {
  names: [GET_SUMMARY_GUIDE_TOOL_NAME, SET_SUMMARY_GUIDE_TOOL_NAME],
  finalCheck: (name) => name === GET_SUMMARY_GUIDE_TOOL_NAME,
  call: (deps, { name, rawArgs, context, signal }) => (name === GET_SUMMARY_GUIDE_TOOL_NAME
    ? callGetSummaryGuide(deps, rawArgs, context, signal)
    : callSetSummaryGuide(deps, rawArgs, context, signal)),
  respond: (name, output) => ({
    content: [{ type: 'text', text: name === GET_SUMMARY_GUIDE_TOOL_NAME ? (output as { text: string }).text : JSON.stringify(output) }],
    structuredContent: output,
    isError: false,
  }),
};
