import type { AdminRepository, ConversationRepository, FriendWhitelistRepository, MessageRepository, SettingsRepository, TaskTriggerProbe, TurnJobDecision } from '@line-agent/database';
import { resolveChatProvider } from '../default-provider.js';
import type { TaskChatControl, TaskChatMatch } from '../task-chat-link.js';
import { parseAgentPromptPrefix } from '../trigger-router.js';
import type { WorkspaceInspection } from '../workspace-authority.js';
import { grantAuthorization, promptDecision } from './admission.js';
import type { TurnMessageContent } from './conversation-service.js';

type Key = { accountId: string; chatId: string };

export interface ConversationWiringDeps {
  messages: Pick<MessageRepository, 'loadTurnMessageContents'>;
  settings: Pick<SettingsRepository, 'getConversationAgent' | 'getAppSetting'>;
  admins: Pick<AdminRepository, 'isPrimaryAdministrator'>;
  friendWhitelist: Pick<FriendWhitelistRepository, 'getActiveAuthorization'>;
  workspace: { inspect(): Promise<WorkspaceInspection> };
  /** Without it a Turn has no task block and no task wake. */
  taskChat?: Pick<TaskChatControl, 'match' | 'context' | 'wakeAfterJob'>;
  /** The Turn messages of a job (the Turn is in the database). */
  conversations: Pick<ConversationRepository, 'listTurnMessages'>;
}

/** One Turn message that matches open tasks. */
export interface TurnTaskItem { source: { accountId: string; chatType: string; chatId: string; messageId: string }; matches: readonly TaskChatMatch[] }

/**
 * The Turn dependencies of ConversationService that need the stores of the app: the stored message content, the admission decision of a
 * sender and the task block. Each function reuses the existing rule code (promptDecision, resolveChatProvider, parseAgentPromptPrefix, TaskChatControl).
 */
export function createConversationWiring(deps: ConversationWiringDeps) {
  /** The stored content of the messages, with the `/agent <provider>` prefix removed from the text. */
  async function loadTurnMessages(accountId: string, messageIds: readonly string[]): Promise<TurnMessageContent[]> {
    const rows = await deps.messages.loadTurnMessageContents(accountId, messageIds);
    return rows.map((row) => ({ messageId: row.messageId, senderId: row.senderId, kind: row.kind,
      text: row.kind === 'text' && row.text !== null ? (parseAgentPromptPrefix(row.text)?.prompt ?? row.text) : row.text,
      attachmentName: row.attachmentName }));
  }

  /**
   * The decision of the job of a Turn for this sender, with an empty prompt. The Primary Admin of the chat needs no grant; any other sender needs an
   * active friend grant. Null when the sender is neither (the chat is no longer served).
   */
  async function resolveAdmission(key: Key, senderId: string): Promise<TurnJobDecision | null> {
    const primaryAdmin = await deps.admins.isPrimaryAdministrator(key.accountId, key.chatId, senderId);
    const grant = primaryAdmin ? null : await deps.friendWhitelist.getActiveAuthorization(key.accountId, senderId, { kind: 'ACCOUNT' });
    if (!primaryAdmin && !grant) return null;
    const conversation = await deps.settings.getConversationAgent({ accountId: key.accountId, chatType: 'direct', chatId: key.chatId });
    const provider = await resolveChatProvider(deps.settings, conversation?.provider);
    // The Primary Admin is named in the decision, so the job admission checks under the lock that this admin is still bound.
    return promptDecision(await deps.workspace.inspect(), { provider, prompt: '', authorization: grantAuthorization(primaryAdmin, grant),
      ...(primaryAdmin ? { primaryAdminSenderId: senderId } : {}) });
  }

  /**
   * The open tasks that each Turn message matches by the rules, in message order. A message of the Primary Admin is not a task target
   * (the same rule as the ingest path). A failed read gives no match for that message.
   */
  async function matchTurn(key: Key, messageIds: readonly string[]): Promise<TurnTaskItem[]> {
    const taskChat = deps.taskChat;
    if (!taskChat || messageIds.length === 0) return [];
    const rows = await deps.messages.loadTurnMessageContents(key.accountId, messageIds);
    const byId = new Map(rows.map((row) => [row.messageId, row]));
    const primary = new Map<string, boolean>();
    const items: TurnTaskItem[] = [];
    for (const messageId of messageIds) {
      const row = byId.get(messageId);
      if (!row) continue;
      if (!primary.has(row.senderId)) primary.set(row.senderId, await deps.admins.isPrimaryAdministrator(key.accountId, key.chatId, row.senderId));
      if (primary.get(row.senderId)) continue;
      const probe: TaskTriggerProbe = { accountId: key.accountId, chatType: 'direct', chatId: key.chatId, senderId: row.senderId,
        mentionIds: row.mentionIds, replyToMessageId: row.replyToMessageId, text: row.storedText ?? '', messageId: row.messageId, kind: row.kind };
      const matches = await taskChat.match(probe);
      if (matches.length > 0) items.push({ source: { accountId: key.accountId, chatType: 'direct', chatId: key.chatId, messageId }, matches });
    }
    return items;
  }

  /** The task block of the Turn: the matches of all messages, merged. An empty string when no message matches. */
  async function turnContext(key: Key, messageIds: readonly string[]): Promise<string> {
    const items = await matchTurn(key, messageIds);
    return items.length === 0 || !deps.taskChat ? '' : await deps.taskChat.context(items.flatMap((item) => item.matches));
  }

  /**
   * The tasks wake after the job of a Turn ended. No memory is kept between the ingest and the job: the function reads the Turn messages from
   * the database, matches them against the open tasks again, and runs the wake that an expected chat job runs at its end
   * (`completed` means that the chat answered). The job-end port calls it once for each ended job that has a Turn.
   * A job that failed at its creation (workspace failure) runs no chat: the caller uses `wakeByRules` for it.
   */
  async function wakeTurnTasks(job: { jobId: string; turnId: string; accountId: string; chatId: string;
    status: 'completed' | 'failed' | 'cancelled' | 'interrupted' }): Promise<void> {
    const taskChat = deps.taskChat;
    if (!taskChat) return;
    const messageIds = (await deps.conversations.listTurnMessages(job.turnId)).map((message) => message.messageId);
    for (const item of await matchTurn({ accountId: job.accountId, chatId: job.chatId }, messageIds)) {
      await taskChat.wakeAfterJob(item.source, item.matches, job.status === 'completed');
    }
  }

  return { loadTurnMessages, resolveAdmission, turnContext, wakeTurnTasks, matchTurn };
}
