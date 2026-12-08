import type { PoolClient } from 'pg';
import {
  MCP_ACTIVE_CHATS_DEFAULT_LIMIT,
  normalizeMcpTimeBound,
  type ConversationKey,
  type McpToolInputUnion,
  type McpToolName,
  type McpToolOutputUnion,
} from '@line-agent/contracts';
import { findSharedAdminChat, McpDomainError } from '@line-agent/database';
import type { McpServiceOptions } from '../options.js';
import { messageFilterArgs, numberMcpTargets, pickMessageFilterShape, pickMessageShape, queryMessagePage } from './shared.js';

export const DISABLED_NOTE_TOOLS = new Set<McpToolName>(['list_chat_notes', 'get_chat_note']);

export async function executeArchiveTool(
  deps: Pick<McpServiceOptions, 'messages'>,
  client: PoolClient,
  authorizedAccountIds: readonly string[],
  tool: McpToolInputUnion,
  conversationScope?: ConversationKey,
  ownLineNamesOnly = false,
  extraConversationScopes: ReadonlyArray<Pick<ConversationKey, 'chatType' | 'chatId'>> = [],
  signal?: AbortSignal,
): Promise<{ output: McpToolOutputUnion; resultCount: number }> {
  const scopeFilter = {
    ...(conversationScope ? { conversationScope } : {}),
    ...(extraConversationScopes.length > 0 ? { extraConversationScopes } : {}),
    ...(ownLineNamesOnly ? { ownLineNamesOnly: true } : {}),
  };
  if (tool.name === 'list_targets') {
    const listedTargets = await deps.messages.listConversationTargets(
      {
        accountIds: authorizedAccountIds,
        ...scopeFilter,
        ...(tool.arguments.chatType ? { chatType: tool.arguments.chatType } : {}),
        ...(tool.arguments.query ? { query: tool.arguments.query } : {}),
        ...(tool.arguments.limit ? { limit: tool.arguments.limit } : {}),
      },
      client,
    );
    // Full-scope principals see which direct chat is the administrator's; chat-scoped ones never do.
    const admin = ownLineNamesOnly ? null : await findSharedAdminChat(client).catch(() => null);
    const targets = numberMcpTargets(listedTargets).map((target) =>
      admin !== null && target.accountId === admin.accountId && target.chatType === 'direct' && target.chatId === admin.adminMid
        ? { ...target, role: 'primary_admin' as const } : target);
    return {
      output: { toolName: 'list_targets', targets },
      resultCount: targets.length,
    };
  }

  if (tool.name === 'query_target_messages') {
    const paged = await queryMessagePage(
      deps.messages,
      {
        accountIds: authorizedAccountIds,
        ...scopeFilter,
        ...(tool.arguments.target ? { target: tool.arguments.target } : {}),
        ...(tool.arguments.chatType ? { chatType: tool.arguments.chatType } : {}),
        ...(tool.arguments.chatId ? { chatId: tool.arguments.chatId } : {}),
        ...(tool.arguments.conversationTitle ? { conversationTitle: tool.arguments.conversationTitle } : {}),
        ...(tool.arguments.senderId ? { senderId: tool.arguments.senderId } : {}),
        ...(tool.arguments.senderName ? { senderName: tool.arguments.senderName } : {}),
        ...(tool.arguments.text ? { text: tool.arguments.text } : {}),
      },
      tool.arguments,
      { tool: tool.name, ...pickMessageShape(tool.arguments) },
      'desc',
      client,
    );
    return {
      output: { toolName: 'query_target_messages', ...paged },
      resultCount: paged.messages.length,
    };
  }

  if (tool.name === 'list_active_chats') {
    const from = normalizeMcpTimeBound(tool.arguments.from, 'from');
    const to = tool.arguments.to ? normalizeMcpTimeBound(tool.arguments.to, 'to') : null;
    if (!from) throw new McpDomainError('INVALID_INPUT', 'Invalid from timestamp.');
    const { chats, truncated } = await deps.messages.listActiveChats(
      {
        accountIds: authorizedAccountIds,
        ...scopeFilter,
        ...(tool.arguments.chatType ? { chatType: tool.arguments.chatType } : {}),
        ...messageFilterArgs(tool.arguments),
        from,
        ...(to ? { to } : {}),
        limit: tool.arguments.limit ?? MCP_ACTIVE_CHATS_DEFAULT_LIMIT,
      },
      client,
    );
    return {
      output: { toolName: 'list_active_chats', from, to, chats, truncated },
      resultCount: chats.length,
    };
  }

  if (tool.name === 'list_chat_notes' || tool.name === 'list_chat_albums' || tool.name === 'get_chat_note' || tool.name === 'get_chat_album') {
    throw new Error('Chat resource tools run through the dispatcher.');
  }
  const normalizedFrom = tool.arguments.from ? normalizeMcpTimeBound(tool.arguments.from, 'from') : null;
  const normalizedTo = tool.arguments.to ? normalizeMcpTimeBound(tool.arguments.to, 'to') : null;
  const paged = await queryMessagePage(
    deps.messages,
    {
      accountIds: authorizedAccountIds,
      ...scopeFilter,
      ...(tool.arguments.target ? { target: tool.arguments.target } : {}),
      ...(tool.arguments.chatType ? { chatType: tool.arguments.chatType } : {}),
      ...(tool.arguments.chatId ? { chatId: tool.arguments.chatId } : {}),
      ...(tool.arguments.conversationTitle ? { conversationTitle: tool.arguments.conversationTitle } : {}),
      ...(tool.arguments.senderId ? { senderId: tool.arguments.senderId } : {}),
      ...(tool.arguments.senderName ? { senderName: tool.arguments.senderName } : {}),
      ...(tool.arguments.text ? { text: tool.arguments.text } : {}),
      ...(normalizedFrom ? { from: normalizedFrom } : {}),
      ...(normalizedTo ? { to: normalizedTo } : {}),
      ...messageFilterArgs(tool.arguments),
    },
    tool.arguments,
    { tool: tool.name, ...pickMessageShape(tool.arguments), from: normalizedFrom, to: normalizedTo, ...pickMessageFilterShape(tool.arguments) },
    'asc',
    client,
  );
  return {
    output: {
      toolName: 'query_target_messages_by_time',
      ...paged,
      from: normalizedFrom,
      to: normalizedTo,
    },
    resultCount: paged.messages.length,
  };
}
