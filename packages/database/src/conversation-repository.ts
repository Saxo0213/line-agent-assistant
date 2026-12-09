import type { Pool, PoolClient } from 'pg';
import { chatQueueLockKey } from './agent-sessions.js';
import { insertCommandRecord, readCommandRecord, type CommandRecord } from './command-scopes.js';

/** Session states of migration 149. */
export type ConversationSessionState =
  'idle' | 'collecting' | 'queued' | 'processing' | 'responding' | 'interrupting' | 'suspended' | 'closed';

export type ConversationMessageState = 'pending' | 'in_turn' | 'ignored';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export interface ConversationKey { accountId: string; chatId: string }

export interface ConversationSession {
  sessionId: string;
  accountId: string;
  chatId: string;
  state: ConversationSessionState;
  contextVersion: number;
  activeJobId: string | null;
  activeTurnId: string | null;
  lastActivityAt: Date;
  createdAt: Date;
  closedAt: Date | null;
}

export interface ReceiveMessageInput extends ConversationKey {
  messageId: string;
  kind: string;
  occurredAt: Date;
  providerOverride?: 'codex' | 'claude' | 'agy';
  /** Default true: in a queued Session the message joins the active Turn. False: the message stays pending (it becomes the next Turn). */
  joinQueuedTurn?: boolean;
}

export interface ReceiveMessageResult {
  session: ConversationSession;
  inserted: boolean;
  version: number;
  /** The Turn that the new message joined (Session queued). Null when the message is pending or was not new. */
  attachedTurnId: string | null;
  /** The Session state before this message (a new message moves an idle or suspended Session to collecting). */
  previousState: ConversationSessionState;
}

export interface ConversationMessage {
  messageId: string;
  kind: string;
  occurredAt: Date;
  version: number;
  state: ConversationMessageState;
  turnId: string | null;
  providerOverride: 'codex' | 'claude' | 'agy' | null;
}

export interface AppendEventInput {
  sessionId: string;
  type: string;
  payload?: Record<string, unknown>;
  idempotencyKey: string;
  jobId?: string;
  messageId?: string;
}

interface SessionRow {
  session_id: string; account_id: string; chat_id: string; state: ConversationSessionState; context_version: string;
  active_job_id: string | null; active_turn_id: string | null; last_activity_at: Date; created_at: Date; closed_at: Date | null;
}

interface MessageRow {
  message_id: string; kind: string; occurred_at: Date; version: string; state: ConversationMessageState; turn_id: string | null;
  provider_override: 'codex' | 'claude' | null;
}

const SESSION_COLUMNS = 'session_id, account_id, chat_id, state, context_version, active_job_id, active_turn_id, last_activity_at, created_at, closed_at';
const MESSAGE_COLUMNS = 'message_id, kind, occurred_at, version, state, turn_id, provider_override';

const toSession = (row: SessionRow): ConversationSession => ({
  sessionId: row.session_id, accountId: row.account_id, chatId: row.chat_id, state: row.state, contextVersion: Number(row.context_version),
  activeJobId: row.active_job_id, activeTurnId: row.active_turn_id, lastActivityAt: row.last_activity_at, createdAt: row.created_at, closedAt: row.closed_at,
});

const toMessage = (row: MessageRow): ConversationMessage => ({
  messageId: row.message_id, kind: row.kind, occurredAt: row.occurred_at, version: Number(row.version), state: row.state,
  turnId: row.turn_id, providerOverride: row.provider_override,
});

/** Statuses of a generation (migration 157). */
export type ConversationGenerationStatus = 'active' | 'completed' | 'replanned' | 'cancelled' | 'failed';

/** The judge result for a message that came while a Turn ran (migration 157). `queue`: low probability, judge unavailable or timeout. */
export type MidTurnVerdict = 'supplement' | 'redirect' | 'stop' | 'new_topic' | 'ack' | 'queue';

export interface ConversationGeneration {
  id: string;
  sessionId: string;
  jobId: string;
  turnId: string;
  baseVersion: number;
  absorbedVersion: number;
  status: ConversationGenerationStatus;
  endReason: string | null;
  startedAt: Date;
  endedAt: Date | null;
}

interface GenerationRow {
  id: string; session_id: string; job_id: string; turn_id: string; base_version: number; absorbed_version: number;
  status: ConversationGenerationStatus; end_reason: string | null; started_at: Date; ended_at: Date | null;
}

const GENERATION_COLUMNS = 'id, session_id, job_id, turn_id, base_version, absorbed_version, status, end_reason, started_at, ended_at';

const toGeneration = (row: GenerationRow): ConversationGeneration => ({
  id: row.id, sessionId: row.session_id, jobId: row.job_id, turnId: row.turn_id, baseVersion: row.base_version, absorbedVersion: row.absorbed_version,
  status: row.status, endReason: row.end_reason, startedAt: row.started_at, endedAt: row.ended_at,
});

/**
 * Starts the active generation of a job. absorbed_version starts at base_version. Fails (unique violation) when the job has an active generation.
 * The caller holds the Session lock (lock order: queue lock, Session row, provider rows, job rows). Returns the generation id.
 */
export async function startGeneration(client: PoolClient, input: { sessionId: string; jobId: string; turnId: string; baseVersion: number }): Promise<string> {
  return (await client.query<{ id: string }>(
    `INSERT INTO conversation_generations (session_id, job_id, turn_id, base_version, absorbed_version, status)
     VALUES ($1, $2, $3, $4, $4, 'active') RETURNING id`,
    [input.sessionId, input.jobId, input.turnId, input.baseVersion])).rows[0]!.id;
}

/** Ends an active generation. Returns false when the generation does not exist or is not active (it stays as it was). */
export async function endGeneration(client: PoolClient, id: string, status: Exclude<ConversationGenerationStatus, 'active'>, endReason: string | null): Promise<boolean> {
  const result = await client.query(
    "UPDATE conversation_generations SET status = $2, end_reason = $3, ended_at = now() WHERE id = $1 AND status = 'active'", [id, status, endReason]);
  return (result.rowCount ?? 0) > 0;
}

/** Raises absorbed_version of an active generation. The value never goes down. Returns false when the generation is not active. */
export async function setAbsorbedVersion(client: PoolClient, id: string, version: number): Promise<boolean> {
  const result = await client.query(
    "UPDATE conversation_generations SET absorbed_version = GREATEST(absorbed_version, $2) WHERE id = $1 AND status = 'active'", [id, version]);
  return (result.rowCount ?? 0) > 0;
}

/** The active generation of the job, or null. */
export async function activeGeneration(client: PoolClient, jobId: string): Promise<ConversationGeneration | null> {
  const row = (await client.query<GenerationRow>(
    `SELECT ${GENERATION_COLUMNS} FROM conversation_generations WHERE job_id = $1 AND status = 'active'`, [jobId])).rows[0];
  return row ? toGeneration(row) : null;
}

/** The newest generation of the job (any status), or null. */
export async function latestGeneration(db: Queryable, jobId: string): Promise<ConversationGeneration | null> {
  const row = (await db.query<GenerationRow>(
    `SELECT ${GENERATION_COLUMNS} FROM conversation_generations WHERE job_id = $1 ORDER BY seq DESC LIMIT 1`, [jobId])).rows[0];
  return row ? toGeneration(row) : null;
}

/** Records the judge result of messages of the Session. Returns the number of changed rows. */
export async function setMidTurnVerdict(client: PoolClient, sessionId: string, messageIds: readonly string[], verdict: MidTurnVerdict): Promise<number> {
  if (messageIds.length === 0) return 0;
  const result = await client.query(
    'UPDATE conversation_messages SET mid_turn_verdict = $3 WHERE session_id = $1 AND message_id = ANY($2::text[])', [sessionId, messageIds, verdict]);
  return result.rowCount ?? 0;
}

/**
 * The steer echo of a running Turn job (the messages that the Agent read into its turn): the `pending` messages of the Session become `in_turn` in
 * the Turn, and each one is recorded in job_supplied_messages for the job. A message that has another state (ignored, or already in the Turn) is
 * not changed and not recorded. The caller holds the Session lock. Returns the messages that changed, in version order.
 */
export async function absorbSteeredMessages(client: PoolClient, input: { sessionId: string; turnId: string; jobId: string; messageIds: readonly string[] }): Promise<ConversationMessage[]> {
  if (input.messageIds.length === 0) return [];
  const rows = (await client.query<MessageRow>(
    `UPDATE conversation_messages SET state = 'in_turn', turn_id = $2
      WHERE session_id = $1 AND message_id = ANY($3::text[]) AND state = 'pending' RETURNING ${MESSAGE_COLUMNS}`,
    [input.sessionId, input.turnId, input.messageIds])).rows;
  const absorbed = rows.map(toMessage).sort((a, b) => a.version - b.version);
  for (const message of absorbed) {
    await client.query('INSERT INTO job_supplied_messages (job_id, message_id, version) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [input.jobId, message.messageId, message.version]);
  }
  return absorbed;
}

/**
 * The messages that block the send of a segment (send condition 3): messages of the Session with a version above `version`, state `pending`,
 * and a verdict that is not `queue` (no verdict, or a judge verdict whose action is not done yet). A supplement whose steer was accepted (a
 * RESPONSE_INTERRUPTED event with action INSERT lists it) and that waits for its echo does not block.
 * The Interrupt Controller writes `queue` for every QUEUE action. An ignored message has state `ignored`. An INSERT or REPLAN message is `in_turn`.
 * The order is the version.
 */
export async function outputBlockersAfter(client: PoolClient, sessionId: string, version: number): Promise<ConversationMessage[]> {
  const rows = (await client.query<MessageRow>(
    `SELECT ${MESSAGE_COLUMNS} FROM conversation_messages
      WHERE session_id = $1 AND version > $2 AND state = 'pending' AND mid_turn_verdict IS DISTINCT FROM 'queue'
        AND NOT (mid_turn_verdict = 'supplement' AND EXISTS (
          SELECT 1 FROM conversation_events e WHERE e.session_id = conversation_messages.session_id AND e.type = 'RESPONSE_INTERRUPTED'
            AND e.payload->>'action' = 'INSERT' AND e.payload->'messageIds' ? conversation_messages.message_id))
      ORDER BY version, message_id`,
    [sessionId, version])).rows;
  return rows.map(toMessage);
}

/** Locks and returns the active Session of the chat. Creates it when it does not exist. A closed Session is never active. */
async function lockActiveSession(client: PoolClient, key: ConversationKey): Promise<ConversationSession> {
  // A concurrent close can remove the active row between the insert and the locked select. Then the insert runs again (3 tries).
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await client.query(
      'INSERT INTO conversation_sessions (account_id, chat_id) VALUES ($1, $2) ON CONFLICT (account_id, chat_id) WHERE closed_at IS NULL DO NOTHING',
      [key.accountId, key.chatId]);
    const row = (await client.query<SessionRow>(
      `SELECT ${SESSION_COLUMNS} FROM conversation_sessions WHERE account_id = $1 AND chat_id = $2 AND closed_at IS NULL FOR UPDATE`,
      [key.accountId, key.chatId])).rows[0];
    if (row) return toSession(row);
  }
  throw new Error('The active conversation session was not found after 3 tries.');
}

/**
 * The Session, Buffer and Turn state of a direct chat (migration 149). The service decides when to change the Session state.
 * The methods that take a client expect the caller to hold the Session lock (withSessionLock).
 */
export class ConversationRepository {
  /**
   * `log` receives one line (without the `[conv]` prefix) for each event that `appendEvent` wrote. The line has no message text, no MID and no chat id.
   * The line of an event in a transaction goes out after the commit; a rollback drops it.
   */
  constructor(private readonly pool: Pool, private readonly options: { log?: (line: string) => void } = {}) {}

  /** The event log lines of the open transactions of this repository. They go out at the commit. */
  private readonly pendingLogs = new WeakMap<object, string[]>();

  private beginLogs(client: PoolClient): void { this.pendingLogs.set(client, []); }

  private flushLogs(client: PoolClient): void {
    const lines = this.pendingLogs.get(client) ?? [];
    this.pendingLogs.delete(client);
    for (const line of lines) this.emitLog(line);
  }

  private emitLog(line: string): void {
    try { this.options.log?.(line); } catch { /* A diagnostic never changes the repository. */ }
  }

  /** Returns the active Session of the chat, or null when the chat has none. Creates nothing. */
  async findActiveSession(key: ConversationKey): Promise<ConversationSession | null> {
    const row = (await this.pool.query<SessionRow>(
      `SELECT ${SESSION_COLUMNS} FROM conversation_sessions WHERE account_id = $1 AND chat_id = $2 AND closed_at IS NULL`, [key.accountId, key.chatId])).rows[0];
    return row ? toSession(row) : null;
  }

  /** Returns the active Session of the chat. Creates it when no active Session exists. */
  async getOrCreateActiveSession(key: ConversationKey): Promise<ConversationSession> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const session = await lockActiveSession(client, key);
      await client.query('COMMIT');
      return session;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Stores one message in the active Session. A new message increases context_version by 1 and gets that version.
   * A message that any Session already has (one message belongs to one Session only) changes nothing (inserted false). An idle or suspended Session becomes collecting.
   * When the Session is queued, the message joins the active Turn at once (state in_turn, attachedTurnId set). In all other states
   * the message is pending. onInserted runs in the same transaction after a new message is stored (for example to update the job prompt).
   */
  async receiveMessage(input: ReceiveMessageInput, onInserted?: (client: PoolClient, result: ReceiveMessageResult) => Promise<void>): Promise<ReceiveMessageResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      this.beginLogs(client);
      let session = await lockActiveSession(client, input);
      const previousState = session.state;
      const attachedTurnId = session.state === 'queued' && input.joinQueuedTurn !== false ? session.activeTurnId : null;
      const insert = await client.query(
        `INSERT INTO conversation_messages (session_id, message_id, account_id, chat_id, kind, occurred_at, version, state, turn_id, provider_override)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT DO NOTHING`,
        [session.sessionId, input.messageId, input.accountId, input.chatId, input.kind, input.occurredAt, session.contextVersion + 1,
          attachedTurnId ? 'in_turn' : 'pending', attachedTurnId, input.providerOverride ?? null]);
      const inserted = (insert.rowCount ?? 0) > 0;
      if (inserted) {
        const updated = await client.query<SessionRow>(
          `UPDATE conversation_sessions
              SET context_version = context_version + 1, last_activity_at = now(),
                  state = CASE WHEN state IN ('idle', 'suspended') THEN 'collecting' ELSE state END
            WHERE session_id = $1 RETURNING ${SESSION_COLUMNS}`, [session.sessionId]);
        session = toSession(updated.rows[0]!);
      }
      const version = inserted ? session.contextVersion : Number((await client.query<{ version: string }>(
        // One message belongs to one Session only: the existing row may be in another (closed) Session.
        'SELECT version FROM conversation_messages WHERE account_id = $1 AND message_id = $2', [input.accountId, input.messageId])).rows[0]!.version);
      const result: ReceiveMessageResult = { session, inserted, version, attachedTurnId: inserted ? attachedTurnId : null, previousState };
      if (inserted && onInserted) await onInserted(client, result);
      await client.query('COMMIT');
      this.flushLogs(client);
      return result;
    } catch (error) {
      this.pendingLogs.delete(client);
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * The tool calls that this job made and that the app allowed (mcp_agent_audit, action TOOL_CALLED, disposition ALLOWED), in call order.
   * Each entry has the tool name and the result count only: no argument and no result text, so no secret can be in it.
   */
  async listJobToolActions(db: Queryable, jobId: string): Promise<Array<{ toolName: string; resultCount: number | null }>> {
    const rows = (await db.query<{ tool_name: string; result_count: number | null }>(
      `SELECT tool_name, result_count FROM mcp_agent_audit
        WHERE job_id = $1 AND action = 'TOOL_CALLED' AND disposition = 'ALLOWED' AND tool_name IS NOT NULL ORDER BY audit_id`, [jobId])).rows;
    return rows.map((row) => ({ toolName: row.tool_name, resultCount: row.result_count }));
  }

  /** The newest generation of the job (any status), or null. Reads without a transaction. */
  async latestJobGeneration(jobId: string): Promise<ConversationGeneration | null> {
    return latestGeneration(this.pool, jobId);
  }

  /** The pending messages of the Session, ordered by occurred_at and message_id. */
  async listPending(sessionId: string, db: Queryable = this.pool): Promise<ConversationMessage[]> {
    const rows = (await db.query<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM conversation_messages WHERE session_id = $1 AND state = 'pending' ORDER BY occurred_at, message_id`,
      [sessionId])).rows;
    return rows.map(toMessage);
  }

  /**
   * Live messages that a recorded route sent to the Session (message_routes.action = 'session') and that have no conversation_messages row,
   * because the call to receive failed. `key` limits the result to one chat. There is no age limit.
   * The order is occurred_at, then message_id. `text` is the stored text (the caller reads the provider prefix from it).
   */
  async listUnreceivedSessionMessages(input: { key?: ConversationKey; limit?: number }): Promise<Array<{
    accountId: string; chatId: string; messageId: string; senderId: string; kind: string; occurredAt: Date; text: string | null }>> {
    const rows = (await this.pool.query<{ account_id: string; chat_id: string; message_id: string; sender_id: string; kind: string; occurred_at: Date; text_content: string | null }>(
      `SELECT m.account_id, m.chat_id, m.message_id, m.sender_id, m.kind, m.occurred_at, m.text_content
         FROM message_routes r
         JOIN messages m ON m.account_id = r.account_id AND m.message_id = r.message_id
        WHERE r.action = 'session' AND m.chat_type = 'direct'
          AND ($1::text IS NULL OR (m.account_id = $1 AND m.chat_id = $2))
          AND NOT EXISTS (SELECT 1 FROM conversation_messages c WHERE c.account_id = r.account_id AND c.message_id = r.message_id)
        ORDER BY m.occurred_at, m.message_id LIMIT $3`,
      [input.key?.accountId ?? null, input.key?.chatId ?? null, Math.max(1, Math.min(500, Math.trunc(input.limit ?? 200)))])).rows;
    return rows.map((row) => ({ accountId: row.account_id, chatId: row.chat_id, messageId: row.message_id, senderId: row.sender_id, kind: row.kind,
      occurredAt: row.occurred_at, text: row.text_content }));
  }

  /**
   * True when the chat has a message with a `session` route and no conversation_messages row that arrived before the command. The boundary is the
   * durable arrival position of the route (message_routes.route_position, the order in which the ingest recorded the routes), never the LINE time:
   * messages with the same `occurred_at` do not matter. `commandMessageId` null means no boundary (a UI action: every such message counts).
   * A command message without a route gives no message.
   */
  async hasUnreceivedSessionMessages(key: ConversationKey, commandMessageId: string | null): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM message_routes r JOIN messages m ON m.account_id = r.account_id AND m.message_id = r.message_id
        WHERE r.action = 'session' AND m.chat_type = 'direct' AND m.account_id = $1 AND m.chat_id = $2
          AND ($3::text IS NULL OR r.route_position < (SELECT cr.route_position FROM message_routes cr WHERE cr.account_id = r.account_id AND cr.message_id = $3))
          AND NOT EXISTS (SELECT 1 FROM conversation_messages c WHERE c.account_id = r.account_id AND c.message_id = r.message_id) LIMIT 1`,
      [key.accountId, key.chatId, commandMessageId]);
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Command boundary (`/stop`, `/new`): writes a conversation_messages row with state `ignored` into the Session for every message of the chat
   * that has a `session` route, no conversation_messages row, and a route that the ingest recorded before the route of the command (route_position;
   * `commandMessageId` null: no boundary). The heal never inserts them later. The caller holds the Session lock. context_version does not change.
   * Returns the number of written rows.
   */
  async ignoreUnreceivedSessionMessages(client: PoolClient, session: ConversationSession, commandMessageId: string | null): Promise<number> {
    const result = await client.query(
      `INSERT INTO conversation_messages (session_id, message_id, account_id, chat_id, kind, occurred_at, version, state)
       SELECT $1, m.message_id, m.account_id, m.chat_id, m.kind, m.occurred_at, $4, 'ignored'
         FROM message_routes r JOIN messages m ON m.account_id = r.account_id AND m.message_id = r.message_id
        WHERE r.action = 'session' AND m.chat_type = 'direct' AND m.account_id = $2 AND m.chat_id = $3
          AND ($5::text IS NULL OR r.route_position < (SELECT cr.route_position FROM message_routes cr WHERE cr.account_id = r.account_id AND cr.message_id = $5))
          AND NOT EXISTS (SELECT 1 FROM conversation_messages c WHERE c.account_id = r.account_id AND c.message_id = r.message_id)
       ON CONFLICT DO NOTHING`,
      [session.sessionId, session.accountId, session.chatId, session.contextVersion, commandMessageId]);
    return result.rowCount ?? 0;
  }

  /** The active Session of the chat, read in the caller's transaction (for a check under the queue lock). Null when none is open. */
  async findActiveSessionIn(db: Queryable, key: ConversationKey): Promise<ConversationSession | null> {
    const row = (await db.query<SessionRow>(
      `SELECT ${SESSION_COLUMNS} FROM conversation_sessions WHERE account_id = $1 AND chat_id = $2 AND closed_at IS NULL`, [key.accountId, key.chatId])).rows[0];
    return row ? toSession(row) : null;
  }

  /**
   * Runs fn in one transaction after the queue advisory lock of the chat (the first lock of the lock order, see chatQueueLockKey), with no Session
   * row lock. For a command that has no Session to lock (no Session was open).
   */
  async withQueueLock<T>(key: ConversationKey, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      this.beginLogs(client);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [chatQueueLockKey(key.accountId, key.chatId)]);
      const result = await fn(client);
      await client.query('COMMIT');
      this.flushLogs(client);
      return result;
    } catch (error) {
      this.pendingLogs.delete(client);
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** The applied record of a LINE `/stop` or `/new` message (command_scopes), or null when the command was not applied. */
  async commandRecord(accountId: string, messageId: string, db: Queryable = this.pool): Promise<CommandRecord | null> {
    return readCommandRecord(db, accountId, messageId);
  }

  /** Records the application of a command with the ids of the jobs that it cancelled. Call it in the transaction of the application. */
  async recordCommandApplied(client: PoolClient, input: { accountId: string; chatId: string; messageId: string; command: 'stop' | 'new'; jobIds: readonly string[] }): Promise<void> {
    await insertCommandRecord(client, { ...input, chatType: 'direct' });
  }

  /** The time of a stored message, or null when it is not stored. */
  async messageOccurredAt(accountId: string, messageId: string): Promise<Date | null> {
    const row = (await this.pool.query<{ occurred_at: Date }>('SELECT occurred_at FROM messages WHERE account_id = $1 AND message_id = $2', [accountId, messageId])).rows[0];
    return row?.occurred_at ?? null;
  }

  /** The open Sessions that are in the given state. */
  async listOpenSessions(state: ConversationSessionState): Promise<ConversationSession[]> {
    const rows = (await this.pool.query<SessionRow>(
      `SELECT ${SESSION_COLUMNS} FROM conversation_sessions WHERE state = $1 AND closed_at IS NULL ORDER BY created_at`, [state])).rows;
    return rows.map(toSession);
  }

  /** True when the Turn was made with the stalled mark. False when the Turn does not exist. */
  async isTurnStalled(db: Queryable, turnId: string): Promise<boolean> {
    const row = (await db.query<{ stalled: boolean }>('SELECT stalled FROM conversation_turns WHERE turn_id = $1', [turnId])).rows[0];
    return row?.stalled === true;
  }

  /** The Session that owns the Turn, or null when the Turn does not exist. */
  async findTurnSessionId(turnId: string, db: Queryable = this.pool): Promise<string | null> {
    const row = (await db.query<{ session_id: string }>('SELECT session_id FROM conversation_turns WHERE turn_id = $1', [turnId])).rows[0];
    return row?.session_id ?? null;
  }

  /**
   * Runs fn in one transaction after the lock of the Session row. Throws when the Session does not exist.
   * `queueLock`: take the queue advisory lock of the chat first (the same lock as `claimNext`), then the Session row. A caller whose
   * transaction also touches the provider session rows or the chat queue (the close of a Session) must set it: the lock order is
   * queue lock, Session row, provider session rows, job rows (see chatQueueLockKey). The chat of the Session is read without a lock for this.
   */
  async withSessionLock<T>(sessionId: string, fn: (client: PoolClient, session: ConversationSession) => Promise<T>, options: { queueLock?: boolean } = {}): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      this.beginLogs(client);
      if (options.queueLock) {
        const chat = (await client.query<{ account_id: string; chat_id: string }>('SELECT account_id, chat_id FROM conversation_sessions WHERE session_id = $1', [sessionId])).rows[0];
        if (!chat) throw new Error('The conversation session was not found.');
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [chatQueueLockKey(chat.account_id, chat.chat_id)]);
      }
      const row = (await client.query<SessionRow>(`SELECT ${SESSION_COLUMNS} FROM conversation_sessions WHERE session_id = $1 FOR UPDATE`, [sessionId])).rows[0];
      if (!row) throw new Error('The conversation session was not found.');
      const result = await fn(client, toSession(row));
      await client.query('COMMIT');
      this.flushLogs(client);
      return result;
    } catch (error) {
      this.pendingLogs.delete(client);
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Makes a Turn from the pending messages, sets the Session to queued and sets active_turn_id. Returns null when the Session is not
   * open and collecting, when context_version is not expectedVersion, or when no message is pending. This method does not create the job.
   */
  async createTurn(client: PoolClient, input: { sessionId: string; expectedVersion: number; stalled: boolean }): Promise<{ turnId: string; messageIds: string[] } | null> {
    const session = (await client.query<{ context_version: string; state: ConversationSessionState; closed_at: Date | null }>(
      'SELECT context_version, state, closed_at FROM conversation_sessions WHERE session_id = $1 FOR UPDATE', [input.sessionId])).rows[0];
    if (!session || session.closed_at !== null || session.state !== 'collecting' || Number(session.context_version) !== input.expectedVersion) return null;
    const pending = (await client.query<{ message_id: string }>(
      "SELECT message_id FROM conversation_messages WHERE session_id = $1 AND state = 'pending' LIMIT 1", [input.sessionId])).rows;
    if (pending.length === 0) return null;
    const turnId = (await client.query<{ turn_id: string }>(
      'INSERT INTO conversation_turns (session_id, stalled) VALUES ($1, $2) RETURNING turn_id', [input.sessionId, input.stalled])).rows[0]!.turn_id;
    const messageIds = await this.moveToTurn(client, input.sessionId, turnId);
    await client.query("UPDATE conversation_sessions SET state = 'queued', active_turn_id = $2 WHERE session_id = $1", [input.sessionId, turnId]);
    return { turnId, messageIds };
  }

  /**
   * Moves the pending messages into the Turn. Works only for the active Turn of an open, queued Session. Returns the moved message ids
   * in order, or null when the Session refuses.
   */
  async extendTurn(client: PoolClient, input: { sessionId: string; turnId: string }): Promise<string[] | null> {
    if (!(await this.lockQueuedTurn(client, input))) return null;
    return this.moveToTurn(client, input.sessionId, input.turnId);
  }

  /**
   * Sets queued to processing and returns the messages of the Turn in order. Returns null when the Session is not open and queued
   * or when the Turn is not the active Turn.
   */
  async claimTurn(client: PoolClient, input: { sessionId: string; turnId: string }): Promise<Array<{ messageId: string; kind: string; providerOverride: 'codex' | 'claude' | 'agy' | null }> | null> {
    if (!(await this.lockQueuedTurn(client, input))) return null;
    await client.query("UPDATE conversation_sessions SET state = 'processing' WHERE session_id = $1", [input.sessionId]);
    return (await this.listTurnMessages(input.turnId, client)).map((m) => ({ messageId: m.messageId, kind: m.kind, providerOverride: m.providerOverride }));
  }

  /** The messages of the Turn, ordered by occurred_at and message_id. */
  async listTurnMessages(turnId: string, db: Queryable = this.pool): Promise<ConversationMessage[]> {
    const rows = (await db.query<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM conversation_messages WHERE turn_id = $1 ORDER BY occurred_at, message_id`, [turnId])).rows;
    return rows.map(toMessage);
  }

  /**
   * Sets the Session state. activeJobId changes the active job only when it is given (null clears it).
   * A state other than queued, processing, responding or interrupting ends the Turn: active_turn_id becomes NULL.
   * Changes only an open Session. The state closed is refused: use closeSession.
   */
  async setState(db: Queryable, sessionId: string, state: ConversationSessionState, activeJobId?: string | null): Promise<void> {
    if (state === 'closed') throw new Error('setState does not set closed: use closeSession.');
    if (activeJobId === undefined) {
      await db.query(
        `UPDATE conversation_sessions SET state = $2, last_activity_at = now(),
           active_turn_id = CASE WHEN $2 IN ('queued', 'processing', 'responding', 'interrupting') THEN active_turn_id ELSE NULL END
         WHERE session_id = $1 AND closed_at IS NULL`, [sessionId, state]);
    } else {
      await db.query(
        `UPDATE conversation_sessions SET state = $2, active_job_id = $3, last_activity_at = now(),
           active_turn_id = CASE WHEN $2 IN ('queued', 'processing', 'responding', 'interrupting') THEN active_turn_id ELSE NULL END
         WHERE session_id = $1 AND closed_at IS NULL`, [sessionId, state, activeJobId]);
    }
  }

  /** Closes the Session and clears the active Turn. The next message of the chat opens a new Session. Pass the client to close inside the Session lock. */
  async closeSession(sessionId: string, db: Queryable = this.pool): Promise<void> {
    await db.query(
      "UPDATE conversation_sessions SET state = 'closed', active_turn_id = NULL, suspend_requested = false, closed_at = now() WHERE session_id = $1 AND closed_at IS NULL", [sessionId]);
  }

  /** Sets every pending message of the Session to ignored. Returns the number of changed messages. */
  async ignorePending(client: PoolClient, sessionId: string): Promise<number> {
    const result = await client.query("UPDATE conversation_messages SET state = 'ignored' WHERE session_id = $1 AND state = 'pending'", [sessionId]);
    return result.rowCount ?? 0;
  }

  /** True when an event with this idempotency key exists (in any Session). */
  async eventExists(idempotencyKey: string, db: Queryable = this.pool): Promise<boolean> {
    return ((await db.query('SELECT 1 FROM conversation_events WHERE idempotency_key = $1', [idempotencyKey])).rowCount ?? 0) > 0;
  }

  /**
   * Writes one event. A second write with the same idempotency key changes nothing. The payload holds no message text and no MID.
   * This is the one writer of the conversation events of the service: a written event gives one `[conv] event=<type>` line (design 01).
   */
  async appendEvent(db: Queryable, input: AppendEventInput): Promise<boolean> {
    const result = await db.query(
      `INSERT INTO conversation_events (session_id, type, payload, idempotency_key, job_id, message_id)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (idempotency_key) DO NOTHING`,
      [input.sessionId, input.type, JSON.stringify(input.payload ?? {}), input.idempotencyKey, input.jobId ?? null, input.messageId ?? null]);
    const written = (result.rowCount ?? 0) > 0;
    if (written) {
      const line = `event=${input.type} session=${input.sessionId.slice(0, 8)}`;
      const pending = this.pendingLogs.get(db);
      // Inside a transaction of this repository the line waits for the commit. Elsewhere the write is already final.
      if (pending) pending.push(line); else this.emitLog(line);
    }
    return written;
  }

  /** Locks the Session row. True only when the Session is open, queued, and turnId is its active Turn. */
  private async lockQueuedTurn(client: PoolClient, input: { sessionId: string; turnId: string }): Promise<boolean> {
    const session = (await client.query<{ state: ConversationSessionState; active_turn_id: string | null; closed_at: Date | null }>(
      'SELECT state, active_turn_id, closed_at FROM conversation_sessions WHERE session_id = $1 FOR UPDATE', [input.sessionId])).rows[0];
    return !!session && session.closed_at === null && session.state === 'queued' && session.active_turn_id === input.turnId;
  }

  private async moveToTurn(client: PoolClient, sessionId: string, turnId: string): Promise<string[]> {
    const rows = (await client.query<{ message_id: string; occurred_at: Date }>(
      `UPDATE conversation_messages SET state = 'in_turn', turn_id = $2
        WHERE session_id = $1 AND state = 'pending' RETURNING message_id, occurred_at`, [sessionId, turnId])).rows;
    rows.sort((a, b) => a.occurred_at.getTime() - b.occurred_at.getTime() || (a.message_id < b.message_id ? -1 : a.message_id > b.message_id ? 1 : 0));
    return rows.map((r) => r.message_id);
  }
}
