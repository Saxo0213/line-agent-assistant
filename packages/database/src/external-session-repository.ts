import type { Pool, PoolClient } from 'pg';
import { isCurrentRoleAccount } from './account-ref.js';
import { CONVERSATION_TITLE_SQL } from './name-resolution.js';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/** A session with no activity for this long is closed (docs/design/external-session-reply.md section 5). */
export const EXTERNAL_SESSION_IDLE_DAYS = 7;
export const EXTERNAL_SESSION_REPLY_LIST_MAX = 50;
/** A watch for a contact reply lasts this long after the last send (docs/design/external-session-contact-reply.md section 3). */
export const EXTERNAL_SESSION_WATCH_HOURS = 24;

export interface ExternalSessionRecord {
  sessionKey: string;
  seq: number;
  label: string;
  createdAt: string;
  lastSeenAt: string;
  closedAt: string | null;
}

/** An open session that was active within WAITING_SESSION_WINDOW_HOURS, with the stored text of its last sent message (null when unknown). */
export interface WaitingSessionRecord { seq: number; label: string; lastText: string | null }

/** The newest message of the Primary Admin among the messages that started an Agent job (the job and the jobs folded into it). */
export interface AdminTriggerMessage {
  accountId: string;
  messageId: string;
  text: string;
  attachmentIds: string[];
}

/** The most recently active sessions that the Agent prompt lists. */
export const WAITING_SESSION_LIST_MAX = 20;

export interface ExternalSessionReplyAttachment { attachmentId: string; kind: string; name: string }

export interface ExternalSessionReplyRecord {
  replyId: string;
  sessionKey: string;
  source: 'quote' | 'agent' | 'contact';
  inboundMessageId: string;
  text: string;
  attachmentIds: string[];
  note: string | null;
  /** Set for a `contact` reply only: the direct chat and the sender. */
  chatId: string | null;
  senderId: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

interface SessionRow {
  session_key: string; seq: number; label: string;
  created_at: Date; last_seen_at: Date; closed_at: Date | null;
}
interface ReplyRow {
  reply_id: string; session_key: string; source: 'quote' | 'agent' | 'contact'; inbound_message_id: string; text: string;
  attachment_ids: string[]; note: string | null; chat_id: string | null; sender_id: string | null;
  created_at: Date; delivered_at: Date | null;
}

const SESSION_COLUMNS = 'session_key, seq, label, created_at, last_seen_at, closed_at';
const REPLY_COLUMNS = 'reply_id, session_key, source, inbound_message_id, text, attachment_ids, note, chat_id, sender_id, created_at, delivered_at';

const sessionOf = (row: SessionRow): ExternalSessionRecord => ({
  sessionKey: row.session_key, seq: row.seq, label: row.label,
  createdAt: row.created_at.toISOString(), lastSeenAt: row.last_seen_at.toISOString(),
  closedAt: row.closed_at ? row.closed_at.toISOString() : null,
});
const replyOf = (row: ReplyRow): ExternalSessionReplyRecord => ({
  replyId: row.reply_id, sessionKey: row.session_key, source: row.source, inboundMessageId: row.inbound_message_id,
  text: row.text, attachmentIds: row.attachment_ids, note: row.note, chatId: row.chat_id, senderId: row.sender_id,
  createdAt: row.created_at.toISOString(), deliveredAt: row.delivered_at ? row.delivered_at.toISOString() : null,
});

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Sessions of external MCP clients, the LINE messages sent for them and the replies of the Primary Admin
 * (docs/design/external-session-reply.md). Reply rows are append-only; a trigger allows only delivered_at NULL to a time.
 */
export class ExternalSessionRepository {
  constructor(private readonly pool: Pool) {}

  /**
   * Creates the session or renews it. A new key gets the next global `seq` (the highest `seq` plus one). A known key keeps its seq
   * and label, is reopened and gets a new last_seen_at. It must run inside a transaction (the seq lock is a transaction lock).
   * A session belongs to the Agent role, so it has no account id.
   */
  async upsertSession(client: Pick<PoolClient, 'query'>, input: { sessionKey: string; label: string }): Promise<ExternalSessionRecord> {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1), 0)', ['external_sessions_seq']);
    const known = await client.query<SessionRow>(`SELECT ${SESSION_COLUMNS} FROM external_sessions WHERE session_key = $1 FOR UPDATE`, [input.sessionKey]);
    if (known.rows[0]) {
      const renewed = await client.query<SessionRow>(
        `UPDATE external_sessions SET last_seen_at = clock_timestamp(), closed_at = NULL WHERE session_key = $1 RETURNING ${SESSION_COLUMNS}`,
        [input.sessionKey]);
      return sessionOf(renewed.rows[0]!);
    }
    const created = await client.query<SessionRow>(
      `INSERT INTO external_sessions (session_key, seq, label)
       SELECT $1, COALESCE(MAX(seq), 0) + 1, $2 FROM external_sessions
       RETURNING ${SESSION_COLUMNS}`,
      [input.sessionKey, input.label]);
    return sessionOf(created.rows[0]!);
  }

  /** Stores the LINE message id of one sent message for a session. A repeated id is ignored. */
  async recordMessage(input: { accountId: string; lineMessageId: string; sessionKey: string }, queryable: Queryable = this.pool): Promise<void> {
    await queryable.query(
      `INSERT INTO external_session_messages (account_id, line_message_id, session_key) VALUES ($1,$2,$3)
       ON CONFLICT (account_id, line_message_id) DO NOTHING`,
      [input.accountId, input.lineMessageId, input.sessionKey]);
  }

  /** Closes every open session without activity for EXTERNAL_SESSION_IDLE_DAYS days. Returns the number closed. */
  async closeIdleSessions(queryable: Queryable = this.pool): Promise<number> {
    const result = await queryable.query<{ session_key: string }>(
      `UPDATE external_sessions SET closed_at = clock_timestamp()
       WHERE closed_at IS NULL AND last_seen_at < clock_timestamp() - make_interval(days => $1) RETURNING session_key`, [EXTERNAL_SESSION_IDLE_DAYS]);
    if (result.rows.length > 0) {
      await queryable.query(
        'UPDATE external_session_watches SET closed_at = clock_timestamp() WHERE closed_at IS NULL AND session_key = ANY($1::text[])',
        [result.rows.map((row) => row.session_key)]);
    }
    return result.rowCount ?? 0;
  }

  /**
   * Opens the watch of a session for one direct chat, or extends it: last_sent_at is now and the watch ends
   * EXTERNAL_SESSION_WATCH_HOURS hours later. A closed watch is reopened.
   */
  async openOrExtendWatch(input: { sessionKey: string; chatId: string }, queryable: Queryable = this.pool): Promise<void> {
    await queryable.query(
      `INSERT INTO external_session_watches (session_key, chat_id, last_sent_at, expires_at, closed_at)
       VALUES ($1, $2, clock_timestamp(), clock_timestamp() + make_interval(hours => $3), NULL)
       ON CONFLICT (session_key, chat_id) DO UPDATE
         SET last_sent_at = EXCLUDED.last_sent_at, expires_at = EXCLUDED.expires_at, closed_at = NULL`,
      [input.sessionKey, input.chatId, EXTERNAL_SESSION_WATCH_HOURS]);
  }

  /**
   * The session that gets an inbound message of a contact in a direct chat. Only an open session with an open watch for the chat
   * counts. A quoted message that was sent for such a session wins; otherwise the watch with the newest last_sent_at. Null when no
   * watch is open. An idle session is closed first. `accountId` is the account of the live message. It counts only when it holds the
   * AGENT role now; any other account (for example the Primary Admin monitor) gets null.
   */
  async findSessionForContactMessage(input: { accountId: string; chatId: string; quotedMessageId?: string | null },
    queryable: Queryable = this.pool): Promise<ExternalSessionRecord | null> {
    if (!await isCurrentRoleAccount(queryable, input.accountId, 'AGENT')) return null;
    await this.closeIdleSessions(queryable);
    const columns = SESSION_COLUMNS.split(', ').map((column) => `s.${column}`).join(', ');
    const open = `w.chat_id = $1 AND w.closed_at IS NULL AND w.expires_at > clock_timestamp() AND s.closed_at IS NULL`;
    if (input.quotedMessageId) {
      const quoted = await queryable.query<SessionRow>(
        `SELECT ${columns}
         FROM external_session_messages m
         JOIN external_sessions s ON s.session_key = m.session_key
         JOIN external_session_watches w ON w.session_key = s.session_key
         WHERE m.account_id = $3 AND m.line_message_id = $2 AND ${open}`, [input.chatId, input.quotedMessageId, input.accountId]);
      if (quoted.rows[0]) return sessionOf(quoted.rows[0]);
    }
    const newest = await queryable.query<SessionRow>(
      `SELECT ${columns}
       FROM external_session_watches w JOIN external_sessions s ON s.session_key = w.session_key
       WHERE ${open}
       ORDER BY w.last_sent_at DESC, s.seq DESC LIMIT 1`, [input.chatId]);
    return newest.rows[0] ? sessionOf(newest.rows[0]) : null;
  }

  async getSession(sessionKey: string, queryable: Queryable = this.pool): Promise<ExternalSessionRecord | null> {
    const result = await queryable.query<SessionRow>(
      `SELECT ${SESSION_COLUMNS} FROM external_sessions WHERE session_key = $1`, [sessionKey]);
    return result.rows[0] ? sessionOf(result.rows[0]) : null;
  }

  async getSessionBySeq(seq: number, queryable: Queryable = this.pool): Promise<ExternalSessionRecord | null> {
    const result = await queryable.query<SessionRow>(
      `SELECT ${SESSION_COLUMNS} FROM external_sessions WHERE seq = $1`, [seq]);
    return result.rows[0] ? sessionOf(result.rows[0]) : null;
  }

  /**
   * Open sessions with activity in the last `windowHours` hours, in seq order (the WAITING_SESSION_LIST_MAX most recently active
   * ones). `lastText` is the stored text of the last LINE message that was sent for the session, or null when the message is not
   * stored or has no text. `accountId` is the account of the job; it gets the list only when it holds the AGENT role now.
   */
  async listWaitingSessions(accountId: string, windowHours: number, queryable: Queryable = this.pool): Promise<WaitingSessionRecord[]> {
    if (!await isCurrentRoleAccount(queryable, accountId, 'AGENT')) return [];
    const result = await queryable.query<{ seq: number; label: string; text_content: string | null }>(
      `SELECT s.seq, s.label, last_message.text_content
       FROM external_sessions s
       LEFT JOIN LATERAL (
         SELECT m.text_content
         FROM external_session_messages x
         LEFT JOIN messages m ON m.account_id = x.account_id AND m.message_id = x.line_message_id
         WHERE x.session_key = s.session_key
         ORDER BY x.sent_at DESC, x.line_message_id DESC
         LIMIT 1
       ) last_message ON true
       WHERE s.closed_at IS NULL AND s.last_seen_at > clock_timestamp() - make_interval(hours => $1)
       ORDER BY s.last_seen_at DESC, s.seq DESC
       LIMIT $2`, [windowHours, WAITING_SESSION_LIST_MAX]);
    return result.rows.map((row) => ({ seq: row.seq, label: row.label, lastText: row.text_content })).sort((a, b) => a.seq - b.seq);
  }

  /**
   * The newest message of the Primary Admin that started the Agent job `jobId` (the job itself and the jobs folded into it), with its
   * stored text and attachment ids. Only a LINE job in a direct chat counts. Null when there is no such message.
   */
  async findAdminTriggerMessage(jobId: string, queryable: Queryable = this.pool): Promise<AdminTriggerMessage | null> {
    const result = await queryable.query<{ account_id: string; message_id: string; text: string; attachment_ids: string[] }>(
      `SELECT j.account_id, m.message_id, COALESCE(m.text_content, '') AS text,
              COALESCE((SELECT array_agg(a.attachment_id::text ORDER BY a.created_at, a.attachment_id) FROM attachments a
                        WHERE a.account_id = m.account_id AND a.message_id = m.message_id), '{}') AS attachment_ids
       FROM agent_jobs j
       JOIN messages m ON m.account_id = j.account_id AND m.message_id = j.source_message_id
       JOIN line_accounts ag ON ag.account_id = m.account_id AND ag.product_role = 'AGENT'
       JOIN account_administrators aa ON aa.agent_role = 'AGENT' AND aa.user_id = m.sender_id AND aa.role = 'PRIMARY_ADMIN'
       WHERE (j.job_id = $1 OR j.folded_into = $1) AND j.source_type = 'line' AND j.chat_type = 'direct'
       ORDER BY m.occurred_at DESC, j.queue_position DESC
       LIMIT 1`, [jobId]);
    const row = result.rows[0];
    return row ? { accountId: row.account_id, messageId: row.message_id, text: row.text, attachmentIds: row.attachment_ids } : null;
  }

  /**
   * The session of a LINE message that was sent for a session (a quoted message). An idle session is closed first. `accountId` is the
   * account of the live message; it counts only when it holds the AGENT role now, else the result is null.
   */
  async findByQuotedMessage(accountId: string, lineMessageId: string, queryable: Queryable = this.pool): Promise<ExternalSessionRecord | null> {
    if (!await isCurrentRoleAccount(queryable, accountId, 'AGENT')) return null;
    await this.closeIdleSessions(queryable);
    const result = await queryable.query<SessionRow>(
      `SELECT s.session_key, s.seq, s.label, s.created_at, s.last_seen_at, s.closed_at
       FROM external_session_messages m JOIN external_sessions s ON s.session_key = m.session_key
       WHERE m.account_id = $1 AND m.line_message_id = $2`, [accountId, lineMessageId]);
    return result.rows[0] ? sessionOf(result.rows[0]) : null;
  }

  /** Sets last_seen_at to now. */
  async touchSession(sessionKey: string, queryable: Queryable = this.pool): Promise<void> {
    await queryable.query('UPDATE external_sessions SET last_seen_at = clock_timestamp() WHERE session_key = $1', [sessionKey]);
  }

  /** Sets closed_at. It returns false when the session is unknown or already closed. */
  async closeSession(sessionKey: string, queryable: Queryable = this.pool): Promise<boolean> {
    const result = await queryable.query(
      'UPDATE external_sessions SET closed_at = clock_timestamp() WHERE session_key = $1 AND closed_at IS NULL', [sessionKey]);
    await queryable.query(
      'UPDATE external_session_watches SET closed_at = clock_timestamp() WHERE session_key = $1 AND closed_at IS NULL', [sessionKey]);
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Writes one reply. An inbound message goes to one session only: a second write of the same inbound message returns
   * the existing row with `inserted` false.
   */
  async insertReply(input: { sessionKey: string; source: 'quote' | 'agent' | 'contact'; inboundMessageId: string; text: string;
    attachmentIds: readonly string[]; note?: string | null; chatId?: string | null; senderId?: string | null },
  queryable: Queryable = this.pool): Promise<{ reply: ExternalSessionReplyRecord; inserted: boolean }> {
    const inserted = await queryable.query<ReplyRow>(
      `INSERT INTO external_session_replies (session_key, source, inbound_message_id, text, attachment_ids, note, chat_id, sender_id)
       VALUES ($1,$2,$3,$4,$5::uuid[],$6,$7,$8) ON CONFLICT (inbound_message_id) DO NOTHING RETURNING ${REPLY_COLUMNS}`,
      [input.sessionKey, input.source, input.inboundMessageId, input.text, [...input.attachmentIds], input.note ?? null,
        input.chatId ?? null, input.senderId ?? null]);
    if (inserted.rows[0]) return { reply: replyOf(inserted.rows[0]), inserted: true };
    const existing = await queryable.query<ReplyRow>(
      `SELECT ${REPLY_COLUMNS} FROM external_session_replies WHERE inbound_message_id = $1`, [input.inboundMessageId]);
    return { reply: replyOf(existing.rows[0]!), inserted: false };
  }

  /** Marks every undelivered reply of the session as delivered and returns them, oldest first. */
  async takeUndeliveredReplies(sessionKey: string): Promise<ExternalSessionReplyRecord[]> {
    const result = await this.pool.query<ReplyRow>(
      `WITH due AS (
         SELECT reply_id FROM external_session_replies WHERE session_key = $1 AND delivered_at IS NULL
         ORDER BY created_at, reply_id FOR UPDATE SKIP LOCKED
       )
       UPDATE external_session_replies r SET delivered_at = clock_timestamp() FROM due WHERE r.reply_id = due.reply_id
       RETURNING ${REPLY_COLUMNS.split(', ').map((column) => `r.${column}`).join(', ')}`, [sessionKey]);
    return result.rows.map(replyOf).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.replyId.localeCompare(b.replyId));
  }

  /** Replies of one session (delivered or not), oldest first, at most EXTERNAL_SESSION_REPLY_LIST_MAX rows. */
  async listReplies(sessionKey: string, since?: Date, queryable: Queryable = this.pool): Promise<ExternalSessionReplyRecord[]> {
    const result = await queryable.query<ReplyRow>(
      `SELECT ${REPLY_COLUMNS} FROM external_session_replies WHERE session_key = $1 AND ($2::timestamptz IS NULL OR created_at > $2)
       ORDER BY created_at, reply_id LIMIT $3`, [sessionKey, since ?? null, EXTERNAL_SESSION_REPLY_LIST_MAX]);
    return result.rows.map(replyOf);
  }

  /** Kind and display name of attachments, for the reply fields. An unknown id is left out. */
  async describeAttachments(attachmentIds: readonly string[], queryable: Queryable = this.pool): Promise<ExternalSessionReplyAttachment[]> {
    const ids = attachmentIds.filter((id) => UUID_PATTERN.test(id));
    if (ids.length === 0) return [];
    const result = await queryable.query<{ attachment_id: string; kind: string; name: string }>(
      `SELECT a.attachment_id, a.kind, COALESCE(NULLIF(BTRIM(a.name), ''), CASE a.kind
         WHEN 'image' THEN '圖片' WHEN 'video' THEN '影片' WHEN 'audio' THEN '語音' ELSE '檔案' END) AS name
       FROM attachments a WHERE a.attachment_id = ANY($1::uuid[])`, [ids]);
    const byId = new Map(result.rows.map((row) => [row.attachment_id, { attachmentId: row.attachment_id, kind: row.kind, name: row.name }]));
    return ids.flatMap((id) => byId.get(id.toLowerCase()) ?? []);
  }

  /**
   * Title of a direct chat and display name of its contact, by the shared name rules (CONVERSATION_TITLE_SQL: conversation title, else
   * contact nickname, else contact display name). Both are null when no name is stored. `chatIds` is a set of direct chat ids.
   */
  async describeContacts(accountId: string, chatIds: readonly string[], queryable: Queryable = this.pool): Promise<Map<string, { title: string | null; name: string | null }>> {
    if (chatIds.length === 0) return new Map();
    const result = await queryable.query<{ chat_id: string; title: string | null; name: string | null }>(
      `SELECT ids.chat_id, ${CONVERSATION_TITLE_SQL} AS title,
              COALESCE(NULLIF(peer_contact.nickname, ''), NULLIF(peer_contact.display_name, ''), ${CONVERSATION_TITLE_SQL}) AS name
       FROM unnest($2::text[]) AS ids(chat_id)
       LEFT JOIN conversations c ON c.account_id = $1 AND c.chat_type = 'direct' AND c.chat_id = ids.chat_id
       LEFT JOIN line_contacts peer_contact ON peer_contact.account_id = $1 AND peer_contact.mid = ids.chat_id`, [accountId, [...chatIds]]);
    return new Map(result.rows.map((row) => [row.chat_id, { title: row.title, name: row.name }]));
  }

  /** True when a reply of a session lists the attachment id; read_message_attachment of an external client needs it. */
  async isAttachmentListed(attachmentId: string, queryable: Queryable = this.pool): Promise<boolean> {
    if (!UUID_PATTERN.test(attachmentId)) return false;
    const result = await queryable.query(
      `SELECT 1 FROM external_session_replies r JOIN external_sessions s ON s.session_key = r.session_key
       WHERE $1::uuid = ANY(r.attachment_ids) LIMIT 1`, [attachmentId]);
    return (result.rowCount ?? 0) > 0;
  }
}
