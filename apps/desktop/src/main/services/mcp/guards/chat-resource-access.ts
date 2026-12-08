import type { PoolClient } from 'pg';
import type { ConversationKey, McpToolInputUnion, WorkerBinding } from '@line-agent/contracts';
import { McpDomainError } from '@line-agent/database';
import type { McpServiceOptions } from '../options.js';

export type LiveLoginBinding = WorkerBinding;

export const CHAT_RESOURCE_TOOLS = new Set<string>(['list_chat_notes', 'list_chat_albums', 'get_chat_note', 'get_chat_album']);

export function isChatResourceTool(name: string): boolean {
  return CHAT_RESOURCE_TOOLS.has(name);
}

export function chatResourceKey(tool: McpToolInputUnion): ConversationKey {
  const args = tool.arguments as { accountId: string; chatType: ConversationKey['chatType']; chatId: string };
  return { accountId: args.accountId, chatType: args.chatType, chatId: args.chatId };
}

/** Steps before the read: account, visibility, live login, initial binding, conversation row. Returns the initial binding. */
export async function admitChatResource(
  deps: Pick<McpServiceOptions, 'getLiveLoginBinding'>,
  client: PoolClient,
  authorizedAccountIds: readonly string[],
  key: ConversationKey,
  conversationScope?: ConversationKey,
  extraConversationScopes: ReadonlyArray<Pick<ConversationKey, 'chatType' | 'chatId'>> = [],
): Promise<LiveLoginBinding> {
  if (!authorizedAccountIds.includes(key.accountId)) throw new McpDomainError('SCOPE_DENIED', 'The requested conversation is unavailable.');
  const visible = !conversationScope || (conversationScope.chatType === key.chatType && conversationScope.chatId === key.chatId)
    || extraConversationScopes.some((scope) => scope.chatType === key.chatType && scope.chatId === key.chatId);
  if (!visible) throw new McpDomainError('SCOPE_DENIED', 'The requested conversation is unavailable.');
  if (!deps.getLiveLoginBinding) throw new McpDomainError('SCOPE_DENIED', 'The requested conversation is unavailable.');
  const initialBinding = await deps.getLiveLoginBinding(key.accountId);
  if (!initialBinding || initialBinding.accountId !== key.accountId) throw new McpDomainError('SCOPE_DENIED', 'The requested conversation is unavailable.');
  const exists = await client.query('SELECT 1 FROM conversations WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3 LIMIT 1', [key.accountId, key.chatType, key.chatId]);
  if (exists.rowCount !== 1) throw new McpDomainError('SCOPE_DENIED', 'The requested conversation is unavailable.');
  return initialBinding;
}

/** Step after the read: the live login binding must be unchanged. */
export async function confirmChatResourceBinding(
  deps: Pick<McpServiceOptions, 'getLiveLoginBinding'>,
  key: ConversationKey,
  initialBinding: LiveLoginBinding,
): Promise<void> {
  const currentBinding = await deps.getLiveLoginBinding!(key.accountId);
  if (!currentBinding || currentBinding.accountId !== initialBinding.accountId
    || currentBinding.workerInstanceId !== initialBinding.workerInstanceId || currentBinding.controlEpoch !== initialBinding.controlEpoch
    || currentBinding.transportOwnerId !== initialBinding.transportOwnerId || currentBinding.transportGeneration !== initialBinding.transportGeneration
    || currentBinding.writeGrantVersion !== initialBinding.writeGrantVersion) {
    throw new McpDomainError('SCOPE_DENIED', 'The requested conversation is unavailable.');
  }
}
