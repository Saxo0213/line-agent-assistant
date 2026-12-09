import {
  AcpBotPendingChangeSchema, acpBotNameKey,
  type AcpBotApproval, type AcpBotContent, type AcpBotPendingChange, type AcpBotRecord, type AcpBotRegistryErrorCode,
  type AcpPermissionDecision, type AcpPermissionKind, type AcpPermissionOption, type AcpStopReason, type AcpTurnStatus,
} from '@line-agent/contracts';
import type { Pool, PoolClient } from 'pg';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/** Registry errors. NAME_TAKEN: the name key exists. NOT_FOUND: no bot. NOT_PENDING: nothing waits for approval. NOT_APPROVED: the bot is not approved. */
export class AcpBotRegistryError extends Error {
  constructor(public readonly code: AcpBotRegistryErrorCode, message: string) {
    super(message);
    this.name = 'AcpBotRegistryError';
  }
}

/** The settings of a bot that the administrator saves (manual registration). */
export interface AcpBotManualInput extends AcpBotContent {
  description?: string | null;
  idleMinutes: number;
  turnTimeoutMinutes: number;
  enabled: boolean;
}

/** `/bot` and the settings page: a bot with its queue counts. */
export interface AcpBotWithCounts extends AcpBotRecord { queuedTurns: number; runningTurns: number; openPermissionRequests: number }

export interface AcpBotSessionRecord { botId: string; acpSessionId: string; loadSupported: boolean; updatedAt: string }

export interface AcpBotTurnRecord {
  turnId: string;
  botId: string;
  botName: string;
  inboundMessageId: string;
  promptText: string;
  attachmentIds: string[];
  status: AcpTurnStatus;
  stopReason: AcpStopReason | null;
  resultText: string | null;
  errorCode: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface AcpBotPermissionRequestRecord {
  requestId: string;
  turnId: string;
  botId: string;
  botName: string;
  toolCallId: string;
  title: string;
  kind: AcpPermissionKind;
  options: AcpPermissionOption[];
  accountId: string;
  lineMessageId: string | null;
  decision: AcpPermissionDecision | null;
  createdAt: string;
  decidedAt: string | null;
}

interface BotRow {
  bot_id: string; name: string; description: string | null; command: string; args: string[]; cwd: string; mcp_tool_scopes: string[];
  permission_allow: AcpPermissionKind[]; idle_minutes: number; turn_timeout_minutes: number; enabled: boolean; approval: AcpBotApproval;
  registered_by: string | null; pending_change: unknown; created_at: Date; updated_at: Date;
}
interface TurnRow {
  turn_id: string; bot_id: string; bot_name: string; inbound_message_id: string; prompt_text: string; attachment_ids: string[]; status: AcpTurnStatus;
  stop_reason: AcpStopReason | null; result_text: string | null; error_code: string | null; created_at: Date; started_at: Date | null; ended_at: Date | null;
}
interface PermissionRow {
  request_id: string; turn_id: string; bot_id: string; bot_name: string; tool_call_id: string; title: string; kind: AcpPermissionKind;
  options: AcpPermissionOption[]; account_id: string; line_message_id: string | null; decision: AcpPermissionDecision | null;
  created_at: Date; decided_at: Date | null;
}

const BOT_COLUMNS = `bot_id, name, description, command, args, cwd, mcp_tool_scopes, permission_allow, idle_minutes, turn_timeout_minutes,
  enabled, approval, registered_by, pending_change, created_at, updated_at`;
const TURN_COLUMNS = `turn_id, bot_id, bot_name, inbound_message_id, prompt_text, attachment_ids, status, stop_reason, result_text, error_code,
  created_at, started_at, ended_at`;
const PERMISSION_SELECT = `SELECT p.request_id, p.turn_id, t.bot_id, t.bot_name, p.tool_call_id, p.title, p.kind, p.options, p.account_id,
  p.line_message_id, p.decision, p.created_at, p.decided_at
  FROM acp_bot_permission_requests p JOIN acp_bot_turns t ON t.turn_id = p.turn_id`;

function toPendingChange(value: unknown): AcpBotPendingChange | null {
  if (value === null || value === undefined) return null;
  const parsed = AcpBotPendingChangeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function toBot(row: BotRow): AcpBotRecord {
  return {
    botId: row.bot_id, name: row.name, description: row.description, command: row.command, args: row.args, cwd: row.cwd,
    mcpToolScopes: row.mcp_tool_scopes, permissionAllow: row.permission_allow, idleMinutes: row.idle_minutes,
    turnTimeoutMinutes: row.turn_timeout_minutes, enabled: row.enabled, approval: row.approval, registeredBy: row.registered_by,
    pendingChange: toPendingChange(row.pending_change), createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
  };
}

function toTurn(row: TurnRow): AcpBotTurnRecord {
  return {
    turnId: row.turn_id, botId: row.bot_id, botName: row.bot_name, inboundMessageId: row.inbound_message_id, promptText: row.prompt_text,
    attachmentIds: row.attachment_ids, status: row.status, stopReason: row.stop_reason, resultText: row.result_text, errorCode: row.error_code,
    createdAt: row.created_at.toISOString(), startedAt: row.started_at ? row.started_at.toISOString() : null,
    endedAt: row.ended_at ? row.ended_at.toISOString() : null,
  };
}

function toPermission(row: PermissionRow): AcpBotPermissionRequestRecord {
  return {
    requestId: row.request_id, turnId: row.turn_id, botId: row.bot_id, botName: row.bot_name, toolCallId: row.tool_call_id, title: row.title,
    kind: row.kind, options: row.options, accountId: row.account_id, lineMessageId: row.line_message_id, decision: row.decision,
    createdAt: row.created_at.toISOString(), decidedAt: row.decided_at ? row.decided_at.toISOString() : null,
  };
}

const isUniqueViolation = (error: unknown): boolean => typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505';
const isNameKeyViolation = (error: unknown): boolean => isUniqueViolation(error) && (error as { constraint?: string }).constraint === 'acp_bots_name_key_idx';

async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** The text of an MCP registration is stored as sent, in NFC form. */
const pendingJson = (content: AcpBotContent, description: string | null): string => JSON.stringify({
  name: content.name.normalize('NFC'), description, command: content.command, args: content.args, cwd: content.cwd,
  mcpToolScopes: content.mcpToolScopes, permissionAllow: content.permissionAllow,
});

// ---------------------------------------------------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------------------------------------------------

/** Manual registration in the settings page: the bot is approved at once. */
export async function createBot(db: Queryable, input: AcpBotManualInput): Promise<AcpBotRecord> {
  const name = input.name.normalize('NFC');
  try {
    const result = await db.query<BotRow>(
      `INSERT INTO acp_bots (name, name_key, description, command, args, cwd, mcp_tool_scopes, permission_allow, idle_minutes,
         turn_timeout_minutes, enabled, approval)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'approved') RETURNING ${BOT_COLUMNS}`,
      [name, acpBotNameKey(name), input.description ?? null, input.command, input.args, input.cwd, input.mcpToolScopes,
        input.permissionAllow, input.idleMinutes, input.turnTimeoutMinutes, input.enabled]);
    return toBot(result.rows[0]!);
  } catch (error) {
    if (isNameKeyViolation(error)) throw new AcpBotRegistryError('NAME_TAKEN', 'A bot with this name exists.');
    throw error;
  }
}

/**
 * Manual edit in the settings page. An approval state does not change. A bot that is not approved cannot be enabled.
 * A pending change request stays as it is. Returns null when no bot has the id.
 */
export async function updateBot(db: Queryable, botId: string, input: AcpBotManualInput): Promise<AcpBotRecord | null> {
  const name = input.name.normalize('NFC');
  try {
    const result = await db.query<BotRow>(
      `UPDATE acp_bots SET name = $2, name_key = $3, description = $4, command = $5, args = $6, cwd = $7, mcp_tool_scopes = $8,
         permission_allow = $9, idle_minutes = $10, turn_timeout_minutes = $11, enabled = $12, updated_at = clock_timestamp()
       WHERE bot_id = $1 AND ($12 = false OR approval = 'approved') RETURNING ${BOT_COLUMNS}`,
      [botId, name, acpBotNameKey(name), input.description ?? null, input.command, input.args, input.cwd, input.mcpToolScopes,
        input.permissionAllow, input.idleMinutes, input.turnTimeoutMinutes, input.enabled]);
    if (result.rows[0]) return toBot(result.rows[0]);
    const exists = await db.query('SELECT 1 FROM acp_bots WHERE bot_id = $1', [botId]);
    if (exists.rowCount) throw new AcpBotRegistryError('NOT_APPROVED', 'A bot that is not approved cannot be enabled.');
    return null;
  } catch (error) {
    if (isNameKeyViolation(error)) throw new AcpBotRegistryError('NAME_TAKEN', 'A bot with this name exists.');
    throw error;
  }
}

/**
 * Deletes a bot. One statement: the queued turns of the bot become `cancelled`, its open permission requests become `cancelled`, the
 * bot row goes and its session row goes with it. The other turn rows stay. Returns whether a bot was deleted.
 */
export async function deleteBot(db: Queryable, botId: string): Promise<boolean> {
  const result = await db.query(
    `WITH cancelled_turns AS (
       UPDATE acp_bot_turns SET status = 'cancelled', error_code = 'ACP_CANCELLED', ended_at = clock_timestamp()
       WHERE bot_id = $1 AND status = 'queued' RETURNING turn_id
     ), cancelled_requests AS (
       UPDATE acp_bot_permission_requests SET decision = 'cancelled', decided_at = clock_timestamp()
       WHERE decision IS NULL AND turn_id IN (SELECT turn_id FROM acp_bot_turns WHERE bot_id = $1) RETURNING request_id
     )
     DELETE FROM acp_bots WHERE bot_id = $1 RETURNING bot_id`, [botId]);
  return (result.rowCount ?? 0) > 0;
}

export async function getBot(db: Queryable, botId: string): Promise<AcpBotRecord | null> {
  const result = await db.query<BotRow>(`SELECT ${BOT_COLUMNS} FROM acp_bots WHERE bot_id = $1`, [botId]);
  return result.rows[0] ? toBot(result.rows[0]) : null;
}

/** Every bot, newest registration last, with the counts that `/bot` and the settings page show. */
export async function listBots(db: Queryable): Promise<AcpBotWithCounts[]> {
  const result = await db.query<BotRow & { queued: string; running: string; open_requests: string }>(
    `SELECT ${BOT_COLUMNS.split(',').map((column) => `b.${column.trim()}`).join(', ')},
       (SELECT count(*) FROM acp_bot_turns t WHERE t.bot_id = b.bot_id AND t.status = 'queued') AS queued,
       (SELECT count(*) FROM acp_bot_turns t WHERE t.bot_id = b.bot_id AND t.status = 'running') AS running,
       (SELECT count(*) FROM acp_bot_permission_requests p JOIN acp_bot_turns t ON t.turn_id = p.turn_id
          WHERE t.bot_id = b.bot_id AND p.decision IS NULL) AS open_requests
     FROM acp_bots b ORDER BY b.created_at, b.bot_id`);
  return result.rows.map((row) => ({
    ...toBot(row), queuedTurns: Number(row.queued), runningTurns: Number(row.running), openPermissionRequests: Number(row.open_requests),
  }));
}

/**
 * The bot that a name routes to: NFC, case-insensitive, approved and enabled only. A disabled, unapproved or unknown name gives null
 * (the message is not intercepted).
 */
export async function getRoutableBotByName(db: Queryable, name: string): Promise<AcpBotRecord | null> {
  const result = await db.query<BotRow>(
    `SELECT ${BOT_COLUMNS} FROM acp_bots WHERE name_key = $1 AND approval = 'approved' AND enabled = true`, [acpBotNameKey(name)]);
  return result.rows[0] ? toBot(result.rows[0]) : null;
}

export interface AcpBotRegistrationResult {
  botId: string;
  approval: AcpBotApproval;
  /** True when an approved bot got a change request, or has one waiting. */
  changePending: boolean;
}

/** The fixed `registered_by` text of an MCP registration. */
export const ACP_MCP_REGISTRANT = 'local-client';

/**
 * Registration through MCP by the token-less local client. `registered_by` is the fixed text `local-client`.
 * - New name: a new row with approval `pending` and enabled false.
 * - Same name, MCP row (registered_by not NULL), not approved (pending or rejected): the content is overwritten and the row is `pending` again.
 * - Same name, MCP row, approved: the content goes to `pending_change` (it replaces an older request). The row is unchanged.
 * - Same name, manual row (registered_by NULL): NAME_TAKEN.
 */
export async function registerBotFromMcp(pool: Pool, content: AcpBotContent, description: string | null): Promise<AcpBotRegistrationResult> {
  const name = content.name.normalize('NFC');
  const nameKey = acpBotNameKey(name);
  return inTransaction(pool, async (client) => {
    const existing = await client.query<{ bot_id: string; approval: AcpBotApproval; registered_by: string | null }>(
      'SELECT bot_id, approval, registered_by FROM acp_bots WHERE name_key = $1 FOR UPDATE', [nameKey]);
    const row = existing.rows[0];
    if (!row) {
      const inserted = await client.query<{ bot_id: string }>(
        `INSERT INTO acp_bots (name, name_key, description, command, args, cwd, mcp_tool_scopes, permission_allow, enabled, approval, registered_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false, 'pending', $9) RETURNING bot_id`,
        [name, nameKey, description, content.command, content.args, content.cwd, content.mcpToolScopes, content.permissionAllow, ACP_MCP_REGISTRANT]);
      return { botId: inserted.rows[0]!.bot_id, approval: 'pending', changePending: false };
    }
    if (row.registered_by === null) throw new AcpBotRegistryError('NAME_TAKEN', 'A bot with this name exists.');
    if (row.approval === 'approved') {
      await client.query('UPDATE acp_bots SET pending_change = $2::jsonb, updated_at = clock_timestamp() WHERE bot_id = $1',
        [row.bot_id, pendingJson(content, description)]);
      return { botId: row.bot_id, approval: 'approved', changePending: true };
    }
    await client.query(
      `UPDATE acp_bots SET name = $2, description = $3, command = $4, args = $5, cwd = $6, mcp_tool_scopes = $7, permission_allow = $8,
         approval = 'pending', enabled = false, updated_at = clock_timestamp() WHERE bot_id = $1`,
      [row.bot_id, name, description, content.command, content.args, content.cwd, content.mcpToolScopes, content.permissionAllow]);
    return { botId: row.bot_id, approval: 'pending', changePending: false };
  });
}

/** The registration state of an MCP row (registered_by not NULL). A manual row and a missing id give null. */
export async function getBotRegistration(db: Queryable, botId: string): Promise<AcpBotRegistrationResult | null> {
  const result = await db.query<{ approval: AcpBotApproval; has_change: boolean }>(
    'SELECT approval, pending_change IS NOT NULL AS has_change FROM acp_bots WHERE bot_id = $1 AND registered_by IS NOT NULL', [botId]);
  const row = result.rows[0];
  return row ? { botId, approval: row.approval, changePending: row.has_change } : null;
}

/**
 * Approval in the settings page. A pending bot becomes `approved` and enabled. An approved bot with a change request takes the
 * new content (enabled stays as it is). Anything else: NOT_PENDING. A missing bot: NOT_FOUND.
 */
export async function approveBot(pool: Pool, botId: string): Promise<AcpBotRecord> {
  return inTransaction(pool, async (client) => {
    const found = await client.query<BotRow>(`SELECT ${BOT_COLUMNS} FROM acp_bots WHERE bot_id = $1 FOR UPDATE`, [botId]);
    const row = found.rows[0];
    if (!row) throw new AcpBotRegistryError('NOT_FOUND', 'No bot with this id.');
    if (row.approval === 'pending') {
      const updated = await client.query<BotRow>(
        `UPDATE acp_bots SET approval = 'approved', enabled = true, updated_at = clock_timestamp() WHERE bot_id = $1 RETURNING ${BOT_COLUMNS}`, [botId]);
      return toBot(updated.rows[0]!);
    }
    const change = row.approval === 'approved' ? toPendingChange(row.pending_change) : null;
    if (!change) throw new AcpBotRegistryError('NOT_PENDING', 'Nothing waits for approval.');
    const name = change.name.normalize('NFC');
    try {
      const updated = await client.query<BotRow>(
        `UPDATE acp_bots SET name = $2, name_key = $3, description = $4, command = $5, args = $6, cwd = $7, mcp_tool_scopes = $8,
           permission_allow = $9, pending_change = NULL, updated_at = clock_timestamp() WHERE bot_id = $1 RETURNING ${BOT_COLUMNS}`,
        [botId, name, acpBotNameKey(name), change.description, change.command, change.args, change.cwd, change.mcpToolScopes, change.permissionAllow]);
      return toBot(updated.rows[0]!);
    } catch (error) {
      if (isNameKeyViolation(error)) throw new AcpBotRegistryError('NAME_TAKEN', 'A bot with this name exists.');
      throw error;
    }
  });
}

/** Rejection in the settings page. A pending bot becomes `rejected` (not enabled). A change request of an approved bot is dropped. */
export async function rejectBot(pool: Pool, botId: string): Promise<AcpBotRecord> {
  return inTransaction(pool, async (client) => {
    const found = await client.query<BotRow>(`SELECT ${BOT_COLUMNS} FROM acp_bots WHERE bot_id = $1 FOR UPDATE`, [botId]);
    const row = found.rows[0];
    if (!row) throw new AcpBotRegistryError('NOT_FOUND', 'No bot with this id.');
    if (row.approval === 'pending') {
      const updated = await client.query<BotRow>(
        `UPDATE acp_bots SET approval = 'rejected', enabled = false, updated_at = clock_timestamp() WHERE bot_id = $1 RETURNING ${BOT_COLUMNS}`, [botId]);
      return toBot(updated.rows[0]!);
    }
    if (row.approval === 'approved' && row.pending_change !== null) {
      const updated = await client.query<BotRow>(
        `UPDATE acp_bots SET pending_change = NULL, updated_at = clock_timestamp() WHERE bot_id = $1 RETURNING ${BOT_COLUMNS}`, [botId]);
      return toBot(updated.rows[0]!);
    }
    throw new AcpBotRegistryError('NOT_PENDING', 'Nothing waits for approval.');
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------------------------------------------------

export async function getBotSession(db: Queryable, botId: string): Promise<AcpBotSessionRecord | null> {
  const result = await db.query<{ bot_id: string; acp_session_id: string; load_supported: boolean; updated_at: Date }>(
    'SELECT bot_id, acp_session_id, load_supported, updated_at FROM acp_bot_sessions WHERE bot_id = $1', [botId]);
  const row = result.rows[0];
  return row ? { botId: row.bot_id, acpSessionId: row.acp_session_id, loadSupported: row.load_supported, updatedAt: row.updated_at.toISOString() } : null;
}

/** Stores the session of a bot (one row per bot; an old row is replaced). A deleted bot gives false. */
export async function setBotSession(db: Queryable, botId: string, acpSessionId: string, loadSupported: boolean): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO acp_bot_sessions (bot_id, acp_session_id, load_supported) SELECT bot_id, $2, $3 FROM acp_bots WHERE bot_id = $1
     ON CONFLICT (bot_id) DO UPDATE SET acp_session_id = EXCLUDED.acp_session_id, load_supported = EXCLUDED.load_supported, updated_at = clock_timestamp()`,
    [botId, acpSessionId, loadSupported]);
  return (result.rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------------------------------------------------
// Turns (the queue)
// ---------------------------------------------------------------------------------------------------------------------

export interface EnqueueAcpTurnInput { botId: string; inboundMessageId: string; promptText: string; attachmentIds: string[] }
export interface EnqueueAcpTurnResult {
  turn: AcpBotTurnRecord;
  /** The number of queued and running turns of the bot before this turn. 0: it runs at once. */
  position: number;
  /** True when a turn for this inbound message existed already (nothing was written). */
  duplicate: boolean;
}

/** Adds one queued turn. Throws NOT_FOUND when the bot is gone. */
export async function enqueueTurn(pool: Pool, input: EnqueueAcpTurnInput): Promise<EnqueueAcpTurnResult> {
  return inTransaction(pool, async (client) => {
    // The row lock of the bot serializes the position count of two turns for the same bot.
    const bot = await client.query<{ name: string }>('SELECT name FROM acp_bots WHERE bot_id = $1 FOR UPDATE', [input.botId]);
    if (!bot.rows[0]) throw new AcpBotRegistryError('NOT_FOUND', 'No bot with this id.');
    const existing = await client.query<TurnRow>(`SELECT ${TURN_COLUMNS} FROM acp_bot_turns WHERE inbound_message_id = $1`, [input.inboundMessageId]);
    if (existing.rows[0]) return { turn: toTurn(existing.rows[0]), position: 0, duplicate: true };
    const ahead = await client.query<{ count: string }>(
      "SELECT count(*) FROM acp_bot_turns WHERE bot_id = $1 AND status IN ('queued', 'running')", [input.botId]);
    const inserted = await client.query<TurnRow>(
      `INSERT INTO acp_bot_turns (bot_id, bot_name, inbound_message_id, prompt_text, attachment_ids) VALUES ($1, $2, $3, $4, $5)
       RETURNING ${TURN_COLUMNS}`, [input.botId, bot.rows[0].name, input.inboundMessageId, input.promptText, input.attachmentIds]);
    return { turn: toTurn(inserted.rows[0]!), position: Number(ahead.rows[0]!.count), duplicate: false };
  });
}

/**
 * Takes the oldest queued turn of the bot and sets it `running`. The bot has no running turn, or the call returns null.
 * Two callers never take the same turn (FOR UPDATE SKIP LOCKED, and one running turn per bot by index).
 */
export async function claimNextTurn(db: Queryable, botId: string): Promise<AcpBotTurnRecord | null> {
  try {
    const result = await db.query<TurnRow>(
      `UPDATE acp_bot_turns SET status = 'running', started_at = clock_timestamp()
       WHERE turn_id = (
         SELECT turn_id FROM acp_bot_turns
         WHERE bot_id = $1 AND status = 'queued'
           AND NOT EXISTS (SELECT 1 FROM acp_bot_turns running WHERE running.bot_id = $1 AND running.status = 'running')
         ORDER BY created_at, seq LIMIT 1 FOR UPDATE SKIP LOCKED
       ) RETURNING ${TURN_COLUMNS}`, [botId]);
    return result.rows[0] ? toTurn(result.rows[0]) : null;
  } catch (error) {
    if (isUniqueViolation(error)) return null;
    throw error;
  }
}

export interface FinishAcpTurnInput {
  status: 'completed' | 'failed' | 'cancelled';
  stopReason?: AcpStopReason | null;
  resultText?: string | null;
  errorCode?: string | null;
}

/** Ends a running turn. A turn that is not running gives null (it ended already). The open permission requests of the turn become `cancelled`. */
export async function finishTurn(db: Queryable, turnId: string, input: FinishAcpTurnInput): Promise<AcpBotTurnRecord | null> {
  const result = await db.query<TurnRow>(
    `WITH finished AS (
       UPDATE acp_bot_turns SET status = $2, stop_reason = $3, result_text = $4, error_code = $5, ended_at = clock_timestamp()
       WHERE turn_id = $1 AND status = 'running' RETURNING ${TURN_COLUMNS}
     ), cancelled_requests AS (
       UPDATE acp_bot_permission_requests SET decision = 'cancelled', decided_at = clock_timestamp()
       WHERE decision IS NULL AND turn_id IN (SELECT turn_id FROM finished) RETURNING request_id
     )
     SELECT ${TURN_COLUMNS} FROM finished`,
    [turnId, input.status, input.stopReason ?? null, input.resultText ?? null, input.errorCode ?? null]);
  return result.rows[0] ? toTurn(result.rows[0]) : null;
}

export async function getTurn(db: Queryable, turnId: string): Promise<AcpBotTurnRecord | null> {
  const result = await db.query<TurnRow>(`SELECT ${TURN_COLUMNS} FROM acp_bot_turns WHERE turn_id = $1`, [turnId]);
  return result.rows[0] ? toTurn(result.rows[0]) : null;
}

/** The queued turns of a bot become `cancelled` (`/bot clear`, disable, delete). Returns the ids of the turns. */
export async function cancelQueuedTurnsOfBot(db: Queryable, botId: string): Promise<string[]> {
  const result = await db.query<{ turn_id: string }>(
    `UPDATE acp_bot_turns SET status = 'cancelled', error_code = 'ACP_CANCELLED', ended_at = clock_timestamp()
     WHERE bot_id = $1 AND status = 'queued' RETURNING turn_id`, [botId]);
  return result.rows.map((row) => row.turn_id);
}

/**
 * App start: no process exists, so every `running` turn becomes `failed` with ACP_PROCESS_EXITED, and its open permission requests become
 * `cancelled`. Queued turns stay. Returns the ids of the failed turns.
 */
export async function resetRunningTurnsOnStartup(db: Queryable): Promise<string[]> {
  const result = await db.query<{ turn_id: string }>(
    `WITH failed AS (
       UPDATE acp_bot_turns SET status = 'failed', error_code = 'ACP_PROCESS_EXITED', ended_at = clock_timestamp()
       WHERE status = 'running' RETURNING turn_id
     ), cancelled_requests AS (
       UPDATE acp_bot_permission_requests SET decision = 'cancelled', decided_at = clock_timestamp()
       WHERE decision IS NULL AND turn_id IN (SELECT turn_id FROM failed) RETURNING request_id
     )
     SELECT turn_id FROM failed`);
  return result.rows.map((row) => row.turn_id);
}

/** The bots that have at least one queued turn and no running turn (the service starts them after an App start). */
export async function listBotIdsWithQueuedTurns(db: Queryable): Promise<string[]> {
  const result = await db.query<{ bot_id: string }>(
    `SELECT DISTINCT q.bot_id FROM acp_bot_turns q JOIN acp_bots b ON b.bot_id = q.bot_id
     WHERE q.status = 'queued' AND NOT EXISTS (SELECT 1 FROM acp_bot_turns r WHERE r.bot_id = q.bot_id AND r.status = 'running')`);
  return result.rows.map((row) => row.bot_id);
}

// ---------------------------------------------------------------------------------------------------------------------
// Bot messages (quote routing)
// ---------------------------------------------------------------------------------------------------------------------

/** Records one LINE message that a bot reply produced. A repeat of the same message is ignored. */
export async function recordBotMessage(db: Queryable, input: { accountId: string; lineMessageId: string; botId: string; turnId: string }): Promise<void> {
  await db.query(
    `INSERT INTO acp_bot_messages (account_id, line_message_id, bot_id, turn_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
    [input.accountId, input.lineMessageId, input.botId, input.turnId]);
}

/** The bot that produced a quoted message. A deleted, disabled or unapproved bot gives null (the message is not intercepted). */
export async function findBotByQuotedMessage(db: Queryable, accountId: string, lineMessageId: string): Promise<AcpBotRecord | null> {
  const result = await db.query<BotRow>(
    `SELECT ${BOT_COLUMNS.split(',').map((column) => `b.${column.trim()}`).join(', ')}
     FROM acp_bot_messages m JOIN acp_bots b ON b.bot_id = m.bot_id
     WHERE m.account_id = $1 AND m.line_message_id = $2 AND b.approval = 'approved' AND b.enabled = true`, [accountId, lineMessageId]);
  return result.rows[0] ? toBot(result.rows[0]) : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Permission requests
// ---------------------------------------------------------------------------------------------------------------------

export interface CreateAcpPermissionRequestInput {
  turnId: string; toolCallId: string; title: string; kind: AcpPermissionKind; options: AcpPermissionOption[]; accountId: string;
}

export async function createPermissionRequest(db: Queryable, input: CreateAcpPermissionRequestInput): Promise<AcpBotPermissionRequestRecord> {
  const result = await db.query<{ request_id: string }>(
    `INSERT INTO acp_bot_permission_requests (turn_id, tool_call_id, title, kind, options, account_id) VALUES ($1, $2, $3, $4, $5::jsonb, $6)
     RETURNING request_id`,
    [input.turnId, input.toolCallId, input.title, input.kind, JSON.stringify(input.options), input.accountId]);
  const record = await getPermissionRequest(db, result.rows[0]!.request_id);
  return record!;
}

export async function getPermissionRequest(db: Queryable, requestId: string): Promise<AcpBotPermissionRequestRecord | null> {
  const result = await db.query<PermissionRow>(`${PERMISSION_SELECT} WHERE p.request_id = $1`, [requestId]);
  return result.rows[0] ? toPermission(result.rows[0]) : null;
}

/** Stores the id of the LINE message that carries the question. It is set once. Returns false when it was set already or the request is gone. */
export async function setPermissionRequestLineMessageId(db: Queryable, requestId: string, lineMessageId: string): Promise<boolean> {
  const result = await db.query(
    'UPDATE acp_bot_permission_requests SET line_message_id = $2 WHERE request_id = $1 AND line_message_id IS NULL', [requestId, lineMessageId]);
  return (result.rowCount ?? 0) > 0;
}

/** Sets the decision, once. Returns the request, or null when it has a decision already (or is gone). */
export async function decidePermissionRequest(db: Queryable, requestId: string, decision: AcpPermissionDecision): Promise<AcpBotPermissionRequestRecord | null> {
  const result = await db.query<{ request_id: string }>(
    `UPDATE acp_bot_permission_requests SET decision = $2, decided_at = clock_timestamp() WHERE request_id = $1 AND decision IS NULL RETURNING request_id`,
    [requestId, decision]);
  return result.rows[0] ? getPermissionRequest(db, requestId) : null;
}

/**
 * The question that a quoted LINE message carries. A request with a decision is returned too (decision not null), so the caller can answer
 * that the question is handled. A message that is no question gives null.
 */
export async function findPermissionRequestByQuotedMessage(db: Queryable, accountId: string, lineMessageId: string): Promise<AcpBotPermissionRequestRecord | null> {
  const result = await db.query<PermissionRow>(`${PERMISSION_SELECT} WHERE p.account_id = $1 AND p.line_message_id = $2`, [accountId, lineMessageId]);
  return result.rows[0] ? toPermission(result.rows[0]) : null;
}

/** The open requests of a turn become `cancelled` (timeout, `/bot stop`, process exit). Returns the cancelled requests. */
export async function cancelOpenPermissionRequestsOfTurn(db: Queryable, turnId: string): Promise<AcpBotPermissionRequestRecord[]> {
  const result = await db.query<{ request_id: string }>(
    `UPDATE acp_bot_permission_requests SET decision = 'cancelled', decided_at = clock_timestamp() WHERE turn_id = $1 AND decision IS NULL RETURNING request_id`,
    [turnId]);
  const records: AcpBotPermissionRequestRecord[] = [];
  for (const row of result.rows) {
    const record = await getPermissionRequest(db, row.request_id);
    if (record) records.push(record);
  }
  return records;
}
