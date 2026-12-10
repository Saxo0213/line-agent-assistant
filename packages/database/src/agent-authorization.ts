import type { ConversationKey } from '@line-agent/contracts';
import type { PoolClient } from 'pg';
import { currentRoleAccountSql } from './account-ref.js';
import { grantChatLockKey, grantLockKey } from './friend-whitelist-repository.js';

export type AgentAdmissionAuthorization = { directGrantId: string; directGrantVersion: number };

/**
 * Single authority for "is this sender's stored friend grant still valid for this chat".
 * Used by message admission and by internal-Agent MCP calls; runs inside the caller's transaction.
 */
export async function lockAndCheckAgentAuthorization(
  client: PoolClient, accountId: string, chatType: ConversationKey['chatType'], chatId: string, senderId: string,
  authorization: AgentAdmissionAuthorization,
): Promise<boolean> {
  // A thread has the grants of the community that holds it (its conversation row carries that community id).
  if (chatType === 'community' || chatType === 'thread') return lockAndCheckCommunityAuthorization(client, accountId, chatId, senderId, authorization);
  // The lock keys match friend-whitelist-repository.ts: a grant of the Agent role has no account in its key.
  const locks = [grantLockKey(senderId)];
  if (chatType !== 'direct') locks.push(grantChatLockKey(senderId, chatType, chatId));
  for (const lock of locks.sort()) {
    await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))', [lock]);
  }
  // accountId is the live account. Only the account that holds the AGENT role now can use a grant.
  const direct = await client.query<{ scope_kind: 'ACCOUNT' | 'CHAT' }>(
    `SELECT scope_kind FROM line_friend_whitelist_grants
     WHERE ${currentRoleAccountSql('$1', 'AGENT')} AND target_mid = $2 AND grant_id = $3 AND version = $4
       AND capability = 'AGENT_USE' AND state = 'ACTIVE'
       AND ((scope_kind = 'ACCOUNT' AND chat_type IS NULL AND chat_id IS NULL)
         OR (scope_kind = 'CHAT' AND chat_type = $5 AND chat_id = $6)) FOR SHARE`,
    [accountId, senderId, authorization.directGrantId, authorization.directGrantVersion,
      chatType === 'direct' ? null : chatType, chatType === 'direct' ? null : chatId],
  );
  if (direct.rowCount !== 1) return false;
  // A group or room needs no activation: the whitelist grant alone authorizes the sender.
  return chatType !== 'direct' || direct.rows[0]!.scope_kind === 'ACCOUNT';
}

/**
 * The community half of the predicate above. The sender is a Square member (p...), so no whitelist grant applies: the ACTIVE row of
 * community_member_grants for the community of the chat, with the grant id and version that the job holds, must still exist.
 * FOR SHARE blocks a concurrent change of that row until the caller's transaction ends.
 */
async function lockAndCheckCommunityAuthorization(
  client: PoolClient, accountId: string, chatId: string, senderId: string, authorization: AgentAdmissionAuthorization,
): Promise<boolean> {
  const grant = await client.query(
    `SELECT 1 FROM conversations c
     JOIN line_accounts a ON a.account_id = c.account_id AND a.product_role = 'AGENT'
     JOIN community_member_grants g ON g.account_id = c.account_id AND g.square_mid = c.native_metadata->>'communityId'
       AND g.member_mid = $3
     WHERE c.account_id = $1 AND c.chat_type IN ('community', 'thread') AND c.chat_id = $2
       AND g.grant_id = $4 AND g.version = $5 AND g.status = 'ACTIVE' AND g.level = 'AGENT_USE'
     FOR SHARE OF g`,
    [accountId, chatId, senderId, authorization.directGrantId, authorization.directGrantVersion]);
  return grant.rowCount === 1;
}

/**
 * True when the ACTIVE grant of a member in a community chat has the role PRIMARY_ADMIN. Locks the grant row FOR SHARE.
 * The admission of a Primary Admin job of a community uses it in place of the account_administrators check.
 */
export async function lockAndCheckCommunityPrimaryAdmin(
  client: PoolClient, accountId: string, chatId: string, memberMid: string,
): Promise<boolean> {
  const grant = await client.query(
    `SELECT 1 FROM conversations c
     JOIN line_accounts a ON a.account_id = c.account_id AND a.product_role = 'AGENT'
     JOIN community_member_grants g ON g.account_id = c.account_id AND g.square_mid = c.native_metadata->>'communityId'
       AND g.member_mid = $3
     WHERE c.account_id = $1 AND c.chat_type IN ('community', 'thread') AND c.chat_id = $2
       AND g.role = 'PRIMARY_ADMIN' AND g.status = 'ACTIVE' AND g.level = 'AGENT_USE'
     FOR SHARE OF g`,
    [accountId, chatId, memberMid]);
  return grant.rowCount === 1;
}

/**
 * Room-level half of the predicate above, for a free-mode job: the room's free mode is still on.
 * A free-mode job has no per-sender friend grant; the active free-mode window alone authorizes it.
 */
export async function lockAndCheckFreeMode(
  client: PoolClient, accountId: string, chatType: ConversationKey['chatType'], chatId: string,
): Promise<boolean> {
  if (chatType === 'direct') return false;
  if (chatType === 'thread') {
    // A thread uses the free-mode window of the community chat that holds it (docs/architecture/agent-community-receive.md, C4).
    const parent = await client.query(
      // room_free_mode has no account column (the Agent role owns it), so the account of the thread is bound through the community
      // conversation row: the parent must exist for the same account as the thread.
      `SELECT 1 FROM room_free_mode f
         JOIN conversations t ON t.account_id = $1 AND t.chat_type = 'thread' AND t.chat_id = $2 AND f.chat_type = 'community'
         JOIN conversations p ON p.account_id = t.account_id AND p.chat_type = 'community' AND p.chat_id = f.chat_id
           AND p.chat_id = t.native_metadata->>'parentChatId'
       WHERE ${currentRoleAccountSql('$1', 'AGENT')} AND f.expires_at > clock_timestamp() FOR SHARE OF f`,
      [accountId, chatId],
    );
    return parent.rowCount === 1;
  }
  const room = await client.query(
    `SELECT 1 FROM room_free_mode
     WHERE ${currentRoleAccountSql('$1', 'AGENT')} AND chat_type = $2 AND chat_id = $3 AND expires_at > clock_timestamp() FOR SHARE`,
    [accountId, chatType, chatId],
  );
  return room.rowCount === 1;
}
