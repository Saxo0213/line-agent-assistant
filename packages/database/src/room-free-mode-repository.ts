import { randomUUID } from 'node:crypto';
import type { AgentProvider, ReplyConversationKey, WritableConversationKey } from '@line-agent/contracts';
import type { Pool } from 'pg';
import { currentRoleAccountSql } from './account-ref.js';
import { lockAgentSession } from './agent-sessions.js';
import { lockAndCheckFreeMode } from './agent-authorization.js';
import { FREE_MODE_MEMBER_ID } from './agent-permissions.js';
import { ownMessageSql } from './name-resolution.js';

export type FreeModeChatType = 'group' | 'room' | 'community';
export interface FreeModeKey extends WritableConversationKey { chatType: FreeModeChatType }
/**
 * The chat of a free-mode reply: a free-mode chat, or a thread of a community. A thread has no window row: it uses the window of its
 * community chat (lockAndCheckFreeMode), and its reply job has the thread key.
 */
export interface FreeModeReplyKey extends ReplyConversationKey { chatType: FreeModeChatType | 'thread' }

/** Which senders feed the free-mode batch: 'whitelist' (admins and whitelisted members) or 'all' (every member). */
export type FreeModeAudience = 'whitelist' | 'all';

export interface FreeModeRow extends FreeModeKey {
  enabledBy: string;
  expiresAt: Date;
  audience: FreeModeAudience;
}

export interface FreeModeJobInput {
  key: FreeModeReplyKey;
  /** The last message of the batch; the job row needs a real message and the unique index keeps one job per message. */
  sourceMessageId: string;
  provider: AgentProvider;
  prompt: string;
  workspacePath: string;
}

export interface FreeModeRecentMessage { senderId: string; senderName: string | null; text: string; occurredAt: Date; fromAgent: boolean }

interface FreeModeDbRow { account_id: string; chat_type: FreeModeChatType; chat_id: string; enabled_by: string; expires_at: Date; audience: FreeModeAudience }

const toRow = (row: FreeModeDbRow): FreeModeRow => ({ accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id,
  enabledBy: row.enabled_by, expiresAt: row.expires_at, audience: row.audience });

/**
 * Durable group free-mode state and the free-mode job insert (docs/architecture/group-free-mode.md).
 * The free mode of a chat belongs to the Agent role (docs/design/agent-role-binding.md, migration 141): a row has the key
 * (chat_type, chat_id) and no account id. The account id of a key only passes the gate: a read or a write applies only when that
 * account holds the AGENT role now, so Primary Admin monitor traffic never uses a row. A row that a method returns carries the
 * account id of the key (list: the current Agent account).
 */
export class RoomFreeModeRepository {
  constructor(private readonly pool: Pool) {}

  /**
   * Turns free mode on (or resets the window) until `expiresAt`. Each call sets the audience of the row.
   * Throws when the account does not hold the AGENT role now.
   */
  async activate(key: FreeModeKey, enabledBy: string, expiresAt: Date, audience: FreeModeAudience = 'whitelist'): Promise<FreeModeRow> {
    const result = await this.pool.query<Omit<FreeModeDbRow, 'account_id'>>(
      `INSERT INTO room_free_mode(chat_type, chat_id, enabled_by, expires_at, audience)
       SELECT $2, $3, $4, $5::timestamptz, $6 WHERE ${currentRoleAccountSql('$1', 'AGENT')}
       ON CONFLICT (chat_type, chat_id)
       DO UPDATE SET enabled_by = EXCLUDED.enabled_by, expires_at = EXCLUDED.expires_at, audience = EXCLUDED.audience, updated_at = now()
       RETURNING chat_type, chat_id, enabled_by, expires_at, audience`,
      [key.accountId, key.chatType, key.chatId, enabledBy, expiresAt, audience]);
    if (!result.rows[0]) throw new Error('Free mode belongs to the Agent account.');
    return toRow({ ...result.rows[0], account_id: key.accountId });
  }

  /** Returns true when a row existed. */
  async deactivate(key: FreeModeKey): Promise<boolean> {
    const result = await this.pool.query(
      `DELETE FROM room_free_mode WHERE chat_type = $2 AND chat_id = $3 AND ${currentRoleAccountSql('$1', 'AGENT')}`,
      [key.accountId, key.chatType, key.chatId]);
    return (result.rowCount ?? 0) > 0;
  }

  async get(key: FreeModeKey): Promise<FreeModeRow | null> {
    const result = await this.pool.query<Omit<FreeModeDbRow, 'account_id'>>(
      `SELECT chat_type, chat_id, enabled_by, expires_at, audience FROM room_free_mode
       WHERE chat_type = $2 AND chat_id = $3 AND ${currentRoleAccountSql('$1', 'AGENT')}`, [key.accountId, key.chatType, key.chatId]);
    return result.rows[0] ? toRow({ ...result.rows[0], account_id: key.accountId }) : null;
  }

  /** Every row, with the account id of the Agent account now. Without an Agent account the list is empty. */
  async list(): Promise<FreeModeRow[]> {
    const result = await this.pool.query<FreeModeDbRow>(
      `SELECT a.account_id, r.chat_type, r.chat_id, r.enabled_by, r.expires_at, r.audience
       FROM room_free_mode r JOIN line_accounts a ON a.product_role = 'AGENT' ORDER BY r.expires_at`);
    return result.rows.map(toRow);
  }

  /**
   * Deletes the row only if it still ends at `expiresAt` (a reset in between keeps it). Returns true when the row was removed.
   * No account gate: only the timer of a window that the Agent armed calls this, and it must also work after a replacement.
   */
  async expire(key: FreeModeKey, expiresAt: Date): Promise<boolean> {
    const result = await this.pool.query(
      `DELETE FROM room_free_mode WHERE chat_type = $1 AND chat_id = $2 AND expires_at = $3`,
      [key.chatType, key.chatId, expiresAt]);
    return (result.rowCount ?? 0) > 0;
  }

  /** True while the job is queued or running. */
  async isJobActive(jobId: string): Promise<boolean> {
    const result = await this.pool.query(
      "SELECT 1 FROM agent_jobs WHERE job_id = $1 AND status IN ('queued', 'running')", [jobId]);
    return (result.rowCount ?? 0) > 0;
  }

  async isFreeModeJob(jobId: string): Promise<boolean> {
    const result = await this.pool.query('SELECT 1 FROM agent_jobs WHERE job_id = $1 AND free_mode', [jobId]);
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Inserts one queued free-mode LINE job. The room's free-mode window is rechecked in the same transaction; an expired window, a
   * non-active account or an already used source message insert nothing (returns null). The job carries no friend grant and a
   * stand-in sender, so it can never resolve to the administrator principal.
   */
  async enqueueJob(input: FreeModeJobInput): Promise<{ jobId: string } | null> {
    const { key } = input;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const control = await client.query<{ control_epoch: string }>(
        `SELECT c.control_epoch FROM account_control c JOIN line_accounts a ON a.account_id = $1 AND a.mode = 'ACTIVE_CONTROL'
         WHERE c.singleton = true FOR SHARE OF c, a`, [key.accountId]);
      if (!control.rows[0]) { await client.query('COMMIT'); return null; }
      if (!await lockAndCheckFreeMode(client, key.accountId, key.chatType, key.chatId)) {
        await client.query('COMMIT');
        return null;
      }
      // The session belongs to the Agent role: an account that does not hold the AGENT role now has none and gets no free-mode job.
      const sessionGeneration = await lockAgentSession(client, { accountId: key.accountId, chatType: key.chatType, chatId: key.chatId, provider: input.provider });
      if (sessionGeneration === null) { await client.query('COMMIT'); return null; }
      const jobId = randomUUID();
      const inserted = await client.query<{ job_id: string }>(
        `INSERT INTO agent_jobs(job_id, account_id, chat_type, chat_id, provider, source_type, source_message_id, source_sender_id, prompt,
           workspace_path, generation, creation_epoch, status, room_agent_grant_id, room_agent_grant_version, free_mode)
         VALUES($1,$2,$3,$4,$5,'line',$6,$7,$8,$9,$10,$11,'queued',NULL,NULL,true)
         ON CONFLICT(account_id, source_message_id) WHERE source_type = 'line' AND retry_of_job_id IS NULL DO NOTHING RETURNING job_id`,
        [jobId, key.accountId, key.chatType, key.chatId, input.provider, input.sourceMessageId, FREE_MODE_MEMBER_ID, input.prompt,
          input.workspacePath, sessionGeneration, control.rows[0].control_epoch]);
      await client.query('COMMIT');
      return inserted.rows[0] ? { jobId } : null;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /** Display names of chat members for the batch header: contact nickname/name, then the member row name. */
  async memberNames(key: FreeModeKey, mids: readonly string[]): Promise<Map<string, string>> {
    if (mids.length === 0) return new Map();
    const result = await this.pool.query<{ mid: string; name: string | null }>(
      `SELECT r.mid, COALESCE(NULLIF(lc.nickname, ''), NULLIF(lc.display_name, ''), NULLIF(cm.display_name, '')) AS name
       FROM unnest($4::text[]) AS r(mid)
       LEFT JOIN conversation_members cm ON cm.account_id = $1 AND cm.chat_type = $2 AND cm.chat_id = $3 AND cm.member_id = r.mid
       LEFT JOIN line_contacts lc ON lc.account_id = $1 AND lc.mid = r.mid`,
      [key.accountId, key.chatType, key.chatId, [...mids]]);
    return new Map(result.rows.flatMap((row) => row.name ? [[row.mid, row.name] as const] : []));
  }

  /** The newest text messages of the chat (oldest first), including the Agent account's own. Recalled messages are left out. */
  async recentConversation(key: FreeModeReplyKey, limit: number): Promise<FreeModeRecentMessage[]> {
    const result = await this.pool.query<{ sender_id: string; name: string | null; text_content: string; occurred_at: Date; own: boolean }>(
      `SELECT m.sender_id, m.text_content, m.occurred_at, ${ownMessageSql('m', 'la')} AS own,
         COALESCE(NULLIF(lc.nickname, ''), NULLIF(lc.display_name, ''), NULLIF(cm.display_name, '')) AS name
       FROM messages m
       LEFT JOIN line_accounts la ON la.account_id = m.account_id
       LEFT JOIN conversation_members cm ON cm.account_id = m.account_id AND cm.chat_type = m.chat_type AND cm.chat_id = m.chat_id AND cm.member_id = m.sender_id
       LEFT JOIN line_contacts lc ON lc.account_id = m.account_id AND lc.mid = m.sender_id
       WHERE m.account_id = $1 AND m.chat_type = $2 AND m.chat_id = $3 AND m.kind = 'text' AND m.text_content IS NOT NULL
         AND m.recalled_at IS NULL
       ORDER BY m.occurred_at DESC, m.message_id DESC LIMIT $4`,
      [key.accountId, key.chatType, key.chatId, Math.max(1, Math.min(50, Math.trunc(limit)))]);
    return result.rows.reverse().map((row) => ({ senderId: row.sender_id, senderName: row.name, text: row.text_content,
      occurredAt: row.occurred_at, fromAgent: row.own }));
  }
}
