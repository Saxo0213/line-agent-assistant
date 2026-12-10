import { LOCAL_AGENT_ROOM_CHAT_ID, AGENT_PERSONA_MAX_LENGTH, AgentLivelinessSchema, AgentResidentLimitsSchema, DEFAULT_AGENT_RESIDENT_LIMITS, type AgentResidentLimits, type AgentLiveliness, AGENT_STATUS_ROTATION_INTERVAL_SECONDS_MAX,AGENT_STATUS_ROTATION_INTERVAL_SECONDS_MIN, AgentStatusIconsSchema, DEFAULT_AGENT_STATUS_ICONS, type AgentProvider,type AgentStatusIcons, type ConversationKey, DEFAULT_DOWNLOAD_BRIDGE_INTERVALS, DownloadBridgeIntervalsSchema, type DownloadBridgeIntervals } from '@line-agent/contracts';
import type { Pool } from 'pg';
import { currentRoleAccountSql } from './account-ref.js';
import { resolveThreadParentChatId } from './agent-permissions.js';

/** The Claude model aliases a chat may select with /model. */
export type ClaudeModelAlias = 'haiku' | 'sonnet' | 'opus';

/** App setting keys of the resident Claude runtime (CliTalkAgent config.rs). Read once at startup; there is no UI. */
export const AGENT_RUNTIME_SETTING_KEYS = ['agent_turn_timeout_seconds', 'agent_turn_stall_seconds', 'agent_idle_timeout_seconds',
  'agent_auto_slim_enabled', 'agent_auto_slim_max_turns', 'agent_auto_slim_max_transcript_bytes'] as const;

export interface AgentRuntimeSettings {
  turnTimeoutSeconds: number;
  /** 0 = stall check off. */
  turnStallSeconds: number;
  idleTimeoutSeconds: number;
  autoSlimEnabled: boolean;
  autoSlimMaxTurns: number;
  autoSlimMaxTranscriptBytes: number;
}
export const AGENT_RUNTIME_DEFAULTS: AgentRuntimeSettings = { turnTimeoutSeconds: 900, turnStallSeconds: 120, idleTimeoutSeconds: 600,
  autoSlimEnabled: true, autoSlimMaxTurns: 120, autoSlimMaxTranscriptBytes: 8_000_000 };

const finiteNumber = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : undefined;

/** Applies defaults and clamps to raw setting values. A missing or malformed value gives the default. Pure function. */
export function resolveAgentRuntimeSettings(raw: Readonly<Record<string, unknown>>): AgentRuntimeSettings {
  const turnTimeout = finiteNumber(raw.agent_turn_timeout_seconds);
  const stall = finiteNumber(raw.agent_turn_stall_seconds);
  const idle = finiteNumber(raw.agent_idle_timeout_seconds);
  const maxTurns = finiteNumber(raw.agent_auto_slim_max_turns);
  const maxBytes = finiteNumber(raw.agent_auto_slim_max_transcript_bytes);
  const defaults = AGENT_RUNTIME_DEFAULTS;
  return {
    turnTimeoutSeconds: turnTimeout === undefined ? defaults.turnTimeoutSeconds : Math.min(7200, Math.max(30, turnTimeout)),
    turnStallSeconds: stall === undefined ? defaults.turnStallSeconds : stall <= 0 ? 0 : Math.max(30, stall),
    idleTimeoutSeconds: idle === undefined ? defaults.idleTimeoutSeconds : Math.max(60, idle),
    autoSlimEnabled: typeof raw.agent_auto_slim_enabled === 'boolean' ? raw.agent_auto_slim_enabled : defaults.autoSlimEnabled,
    autoSlimMaxTurns: maxTurns === undefined ? defaults.autoSlimMaxTurns : Math.max(1, maxTurns),
    autoSlimMaxTranscriptBytes: maxBytes === undefined ? defaults.autoSlimMaxTranscriptBytes : Math.max(1, maxBytes),
  };
}

/** Switch of the automatic provider and source failover (P5, plan D26). Stored as a raw boolean; a missing or malformed row means true. */
export const AGENT_AUTO_FAILOVER_KEY = 'agent_auto_failover_enabled';

/** Which providers run a direct-chat job in segments (plan, item, closing). A missing or malformed row means 'codex'. */
export const CONVERSATION_SEGMENT_MODE_KEY = 'conversation_segment_mode';
export type ConversationSegmentMode = 'codex' | 'all';

/**
 * App setting keys of the memory thresholds. The duplicate threshold is a number from 0 to 1. The vector margin is a number from 0 to 0.5
 * (how far a cosine must be above the mean cosine of the search). No value or an invalid value means the code default. There is no UI.
 */
export const MEMORY_DUPLICATE_THRESHOLD_KEY = 'memory_duplicate_threshold';
export const MEMORY_VECTOR_MIN_MARGIN_KEY = 'memory_vector_min_margin';

export interface MemoryThresholds { duplicateThreshold?: number; vectorMinMargin?: number }

const rangeNumber = (max: number) => (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : undefined;
const unitNumber = rangeNumber(1);
const marginNumber = rangeNumber(0.5);

/** Reads the two memory thresholds from raw setting values. A field is absent when the value is missing or outside its range. Pure function. */
export function resolveMemoryThresholds(raw: Readonly<Record<string, unknown>>): MemoryThresholds {
  const duplicate = unitNumber(raw[MEMORY_DUPLICATE_THRESHOLD_KEY]);
  const margin = marginNumber(raw[MEMORY_VECTOR_MIN_MARGIN_KEY]);
  return { ...(duplicate === undefined ? {} : { duplicateThreshold: duplicate }), ...(margin === undefined ? {} : { vectorMinMargin: margin }) };
}

const appSettingKeys = new Set([MEMORY_DUPLICATE_THRESHOLD_KEY, MEMORY_VECTOR_MIN_MARGIN_KEY, 'default_provider', 'workspace_path', 'attachment_root', 'attachment_auto_attempt_limit', 'show_agent_status_markers', 'agent_status_icons', 'agent_status_rotation_interval_seconds', 'manual_unsend_window', 'agent_persona_description', 'agent_persona_liveliness', AGENT_AUTO_FAILOVER_KEY, CONVERSATION_SEGMENT_MODE_KEY, ...AGENT_RUNTIME_SETTING_KEYS]);

export type ConversationSettings = { attachmentAutoAttemptLimit: number; showAgentStatusMarkers: boolean; agentStatusIcons: AgentStatusIcons; agentStatusRotationIntervalSeconds: number };

function validateConversationSettings(settings: ConversationSettings): void {
  if (!Number.isInteger(settings.attachmentAutoAttemptLimit) || settings.attachmentAutoAttemptLimit < 3 || settings.attachmentAutoAttemptLimit > 10) {
    throw new Error('Attachment automatic attempt limit must be an integer from 3 to 10');
  }
  if (typeof settings.showAgentStatusMarkers !== 'boolean') throw new Error('Agent status marker preference must be a boolean');
  AgentStatusIconsSchema.parse(settings.agentStatusIcons);
  if (!Number.isInteger(settings.agentStatusRotationIntervalSeconds)
    || settings.agentStatusRotationIntervalSeconds < AGENT_STATUS_ROTATION_INTERVAL_SECONDS_MIN
    || settings.agentStatusRotationIntervalSeconds > AGENT_STATUS_ROTATION_INTERVAL_SECONDS_MAX) {
    throw new Error('Agent status icon rotation interval must be an integer from 5 to 86400 seconds');
  }
}

/** Switch of the LEGY encrypted transport for the Agent (DESKTOPWIN) worker. Value: {"enabled": boolean}. A missing row means false (plain transport). */
export const LINE_LEGY_ENCRYPTED_KEY = 'line_legy_encrypted';

/** Switch of community (Square) message receive for the Agent (DESKTOPWIN) worker. Value: {"enabled": boolean}. A missing row means false. */
export const LINE_SQUARE_RECEIVE_KEY = 'line_square_receive';

/** Switch of the manual add-friend from a chat (Agent account only). Value: {"enabled": boolean}. A missing row means false. */
export const LINE_ADD_FRIEND_BASIS_KEY = 'line_add_friend_basis';

/** The add-friend ticket of each Agent account, kept for reuse. Value: {"accounts": {"<accountId>": {"ticketId"}}}. An older entry may also hold an `ownMid` key; it is ignored. A missing or malformed row or entry means no ticket. */
export const LINE_OWN_TICKET_KEY = 'line_own_ticket';

export const OFFICIAL_LINE_BUILD_TRUST_KEY = 'official_line_build_trust';
export const OFFICIAL_THUMB_KEY = 'official_thumb_key';
/** Toggle of the automatic download of new External Monitor attachments through the download bridge. Value: {"enabled": boolean}. */
export const EXTERNAL_BRIDGE_AUTO_DOWNLOAD_KEY = 'external_bridge_auto_download';

/** Intervals between two non-live bridge downloads, in seconds, for each kind. Value: {image:{minSeconds,maxSeconds},file:{minSeconds,maxSeconds}}. A missing or invalid row means the defaults. */
export const EXTERNAL_BRIDGE_DOWNLOAD_INTERVALS_KEY = 'external_bridge_download_intervals';

/** Switch that allows every Chrome extension download of the bridge. Value: {"enabled": boolean}. A missing row means false. */
export const EXTERNAL_BRIDGE_DOWNLOAD_ENABLED_KEY = 'external_bridge_download_enabled';

/** Limits of the resident Claude processes (most live, idle minutes). Value: {maxResidents, idleMinutes}. A missing or invalid row means the defaults. */
export const AGENT_RESIDENT_LIMITS_KEY = 'agent_resident_limits';

/** Settings of the Jev task-message judge. Value: {"enabled": boolean, "dailyLimit": integer 1..1000000 | null}. A missing or malformed row means off, no limit. The API key is not here; it is in the secret store. */
export const JEV_SETTINGS_KEY = 'jev_settings';

/** Usage record of the Jev judge (Asia/Taipei day and month counters, last failure code). It never holds message text or the key. */
export const JEV_USAGE_KEY = 'jev_usage';

export class SettingsRepository {
  constructor(private readonly pool: Pool) {}

  async getJevEnabled(): Promise<boolean> {
    const result = await this.pool.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [JEV_SETTINGS_KEY]);
    const value = result.rows[0]?.value;
    return typeof value === 'object' && value !== null && (value as { enabled?: unknown }).enabled === true;
  }

  /** Merges the fields into the jev_settings object, so the other fields (enabled, dailyLimit) stay. */
  private async mergeJevSettings(fields: Record<string, unknown>): Promise<void> {
    await this.pool.query(
      `INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = CASE WHEN jsonb_typeof(app_settings.value) = 'object' THEN app_settings.value ELSE '{}'::jsonb END || EXCLUDED.value, updated_at = now()`,
      [JEV_SETTINGS_KEY, JSON.stringify(fields)],
    );
  }

  async setJevEnabled(enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') throw new Error('Jev enabled must be a boolean');
    await this.mergeJevSettings({ enabled });
  }

  /** A whole number from 1 to 1,000,000, or null for no limit. A missing or malformed field means null. */
  async getJevDailyLimit(): Promise<number | null> {
    const result = await this.pool.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [JEV_SETTINGS_KEY]);
    const value = result.rows[0]?.value;
    const limit = typeof value === 'object' && value !== null ? (value as { dailyLimit?: unknown }).dailyLimit : undefined;
    return typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= 1_000_000 ? limit : null;
  }

  async setJevDailyLimit(dailyLimit: number | null): Promise<void> {
    if (dailyLimit !== null && (!Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 1_000_000)) throw new Error('Jev daily limit must be a whole number from 1 to 1000000, or null');
    await this.mergeJevSettings({ dailyLimit });
  }

  /** The raw usage record (see jev-usage.ts). Null when there is no row. The caller validates it. */
  async getJevUsage(): Promise<unknown> {
    const result = await this.pool.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [JEV_USAGE_KEY]);
    return result.rows[0]?.value ?? null;
  }

  async setJevUsage(record: unknown): Promise<void> {
    await this.pool.query(
      'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      [JEV_USAGE_KEY, JSON.stringify(record)],
    );
  }

  /** A missing or invalid row means the defaults. */
  async getAgentResidentLimits(): Promise<AgentResidentLimits> {
    const result = await this.pool.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [AGENT_RESIDENT_LIMITS_KEY]);
    const parsed = AgentResidentLimitsSchema.safeParse(result.rows[0]?.value);
    return parsed.success ? parsed.data : DEFAULT_AGENT_RESIDENT_LIMITS;
  }

  async setAgentResidentLimits(limits: AgentResidentLimits): Promise<void> {
    const parsed = AgentResidentLimitsSchema.parse(limits);
    await this.pool.query(
      'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      [AGENT_RESIDENT_LIMITS_KEY, JSON.stringify(parsed)],
    );
  }

  /** The single persisted official-LINE build trust document (validated by the desktop main process). */
  async getOfficialBuildTrust(): Promise<unknown | null> {
    const result = await this.pool.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [OFFICIAL_LINE_BUILD_TRUST_KEY]);
    return result.rows[0]?.value ?? null;
  }

  /** The single persisted official-LINE thumbnail key record (the key is DPAPI-protected by the desktop main process). */
  async getOfficialThumbKey(): Promise<unknown | null> {
    const result = await this.pool.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [OFFICIAL_THUMB_KEY]);
    return result.rows[0]?.value ?? null;
  }

  /** A null value removes the row. */
  async setOfficialThumbKey(value: object | null): Promise<void> {
    if (value === null) {
      await this.pool.query('DELETE FROM app_settings WHERE key = $1', [OFFICIAL_THUMB_KEY]);
      return;
    }
    await this.pool.query(
      'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      [OFFICIAL_THUMB_KEY, JSON.stringify(value)],
    );
  }

  async setOfficialBuildTrust(value: object): Promise<void> {
    await this.pool.query(
      'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      [OFFICIAL_LINE_BUILD_TRUST_KEY, JSON.stringify(value)],
    );
  }

  /** A missing or malformed row means false. */
  async getExternalBridgeAutoDownload(): Promise<boolean> {
    const result = await this.pool.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [EXTERNAL_BRIDGE_AUTO_DOWNLOAD_KEY]);
    const value = result.rows[0]?.value;
    return typeof value === 'object' && value !== null && (value as { enabled?: unknown }).enabled === true;
  }

  async setExternalBridgeAutoDownload(enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') throw new Error('External bridge auto download must be a boolean');
    await this.pool.query(
      'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      [EXTERNAL_BRIDGE_AUTO_DOWNLOAD_KEY, JSON.stringify({ enabled })],
    );
  }

  /** A missing or invalid row means the defaults. */
  async getExternalBridgeDownloadIntervals(): Promise<DownloadBridgeIntervals> {
    const result = await this.pool.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [EXTERNAL_BRIDGE_DOWNLOAD_INTERVALS_KEY]);
    const parsed = DownloadBridgeIntervalsSchema.safeParse(result.rows[0]?.value);
    return parsed.success ? parsed.data : DEFAULT_DOWNLOAD_BRIDGE_INTERVALS;
  }

  async setExternalBridgeDownloadIntervals(intervals: DownloadBridgeIntervals): Promise<void> {
    const parsed = DownloadBridgeIntervalsSchema.parse(intervals);
    await this.pool.query(
      'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      [EXTERNAL_BRIDGE_DOWNLOAD_INTERVALS_KEY, JSON.stringify(parsed)],
    );
  }

  /** A missing or malformed row means false. */
  async getLineLegyEncrypted(): Promise<boolean> {
    const result = await this.pool.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [LINE_LEGY_ENCRYPTED_KEY]);
    const value = result.rows[0]?.value;
    return typeof value === 'object' && value !== null && (value as { enabled?: unknown }).enabled === true;
  }

  async setLineLegyEncrypted(enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') throw new Error('LEGY encrypted transport must be a boolean');
    await this.pool.query(
      'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      [LINE_LEGY_ENCRYPTED_KEY, JSON.stringify({ enabled })],
    );
  }

  /** A missing or malformed row means false. */
  async getLineSquareReceive(): Promise<boolean> {
    const result = await this.pool.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [LINE_SQUARE_RECEIVE_KEY]);
    const value = result.rows[0]?.value;
    return typeof value === 'object' && value !== null && (value as { enabled?: unknown }).enabled === true;
  }

  async setLineSquareReceive(enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') throw new Error('Community message receive must be a boolean');
    await this.pool.query(
      'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      [LINE_SQUARE_RECEIVE_KEY, JSON.stringify({ enabled })],
    );
  }

  /** A missing row means false (default off). A stored {"enabled": true} means true. A stored false or a malformed row means false. */
  async getLineAddFriendBasis(): Promise<boolean> {
    const result = await this.pool.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [LINE_ADD_FRIEND_BASIS_KEY]);
    const value = result.rows[0]?.value;
    return typeof value === 'object' && value !== null && (value as { enabled?: unknown }).enabled === true;
  }

  async setLineAddFriendBasis(enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') throw new Error('Add friend from chat must be a boolean');
    await this.pool.query(
      'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      [LINE_ADD_FRIEND_BASIS_KEY, JSON.stringify({ enabled })],
    );
  }

  /** A missing or malformed row or entry means null. */
  async getLineOwnTicket(accountId: string): Promise<string | null> {
    const result = await this.pool.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [LINE_OWN_TICKET_KEY]);
    const value = result.rows[0]?.value;
    if (typeof value !== 'object' || value === null) return null;
    const accounts = (value as { accounts?: unknown }).accounts;
    if (typeof accounts !== 'object' || accounts === null || !Object.prototype.hasOwnProperty.call(accounts, accountId)) return null;
    const entry = (accounts as Record<string, unknown>)[accountId];
    if (typeof entry !== 'object' || entry === null) return null;
    const ticketId = (entry as { ticketId?: unknown }).ticketId;
    return typeof ticketId === 'string' && ticketId.length > 0 ? ticketId : null;
  }

  /** One statement keeps the entries of the other accounts. A malformed row is replaced. */
  async setLineOwnTicket(accountId: string, ticketId: string): Promise<void> {
    if (typeof accountId !== 'string' || accountId.length === 0) throw new Error('Own ticket account id must be a non-empty string');
    if (typeof ticketId !== 'string' || ticketId.length === 0) throw new Error('Own ticket id must be a non-empty string');
    await this.pool.query(
      `INSERT INTO app_settings (key, value) VALUES ($1, jsonb_build_object('accounts', jsonb_build_object($2::text, $3::jsonb)))
       ON CONFLICT (key) DO UPDATE SET value = jsonb_set(
         CASE WHEN jsonb_typeof(app_settings.value -> 'accounts') = 'object' THEN app_settings.value ELSE '{"accounts":{}}'::jsonb END,
         ARRAY['accounts', $2::text], $3::jsonb), updated_at = now()`,
      [LINE_OWN_TICKET_KEY, accountId, JSON.stringify({ ticketId })],
    );
  }

  /** A missing or malformed row means false. */
  async getExternalBridgeDownloadEnabled(): Promise<boolean> {
    const result = await this.pool.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [EXTERNAL_BRIDGE_DOWNLOAD_ENABLED_KEY]);
    const value = result.rows[0]?.value;
    return typeof value === 'object' && value !== null && (value as { enabled?: unknown }).enabled === true;
  }

  async setExternalBridgeDownloadEnabled(enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') throw new Error('External bridge download enabled must be a boolean');
    await this.pool.query(
      'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      [EXTERNAL_BRIDGE_DOWNLOAD_ENABLED_KEY, JSON.stringify({ enabled })],
    );
  }

  /** The resident Claude runtime settings with defaults and clamps applied. */
  async getAgentRuntimeSettings(): Promise<AgentRuntimeSettings> {
    const result = await this.pool.query<{ key: string; value: unknown }>(
      'SELECT key, value FROM app_settings WHERE key = ANY($1::text[])', [[...AGENT_RUNTIME_SETTING_KEYS]]);
    return resolveAgentRuntimeSettings(Object.fromEntries(result.rows.map((row) => [row.key, row.value])));
  }

  /** The memory thresholds, read at each call so a change applies without a restart. An absent field means the code default. */
  async getMemoryThresholds(): Promise<MemoryThresholds> {
    const result = await this.pool.query<{ key: string; value: unknown }>(
      'SELECT key, value FROM app_settings WHERE key = ANY($1::text[])', [[MEMORY_DUPLICATE_THRESHOLD_KEY, MEMORY_VECTOR_MIN_MARGIN_KEY]]);
    return resolveMemoryThresholds(Object.fromEntries(result.rows.map((row) => [row.key, row.value])));
  }

  async getConversationSettings(): Promise<ConversationSettings> {
    const result = await this.pool.query<{ key: string; value: unknown }>(
      "SELECT key, value FROM app_settings WHERE key = ANY($1::text[])",
      [['attachment_auto_attempt_limit', 'show_agent_status_markers', 'agent_status_icons', 'agent_status_rotation_interval_seconds']],
    );
    const values = new Map(result.rows.map((row) => [row.key, row.value]));
    const limit = values.has('attachment_auto_attempt_limit') ? values.get('attachment_auto_attempt_limit') : 3;
    const markers = values.has('show_agent_status_markers') ? values.get('show_agent_status_markers') : true;
    const icons = values.has('agent_status_icons') ? values.get('agent_status_icons') : DEFAULT_AGENT_STATUS_ICONS;
    const rotationInterval = values.has('agent_status_rotation_interval_seconds') ? values.get('agent_status_rotation_interval_seconds') : 10;
    const settings = { attachmentAutoAttemptLimit: limit, showAgentStatusMarkers: markers, agentStatusIcons: icons,
      agentStatusRotationIntervalSeconds: rotationInterval } as ConversationSettings;
    validateConversationSettings(settings);
    return settings;
  }

  async setConversationSettings(settings: ConversationSettings): Promise<void> {
    validateConversationSettings(settings);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb), ($3, $4::jsonb), ($5, $6::jsonb), ($7, $8::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
        ['attachment_auto_attempt_limit', JSON.stringify(settings.attachmentAutoAttemptLimit),
          'show_agent_status_markers', JSON.stringify(settings.showAgentStatusMarkers),
          'agent_status_icons', JSON.stringify(settings.agentStatusIcons),
          'agent_status_rotation_interval_seconds', JSON.stringify(settings.agentStatusRotationIntervalSeconds)],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  /**
   * The per-chat Agent settings belong to the Agent role (docs/design/agent-role-binding.md, migration 141). They are stored under
   * (chat_type, chat_id) in agent_chat_settings. The account id of the key only passes the gate: a read or a write applies only when
   * that account holds the AGENT role now and has the conversation, so Primary Admin monitor traffic never uses these settings.
   * `provider` is the chat's override set by the Primary Administrator's /agent command; null follows the global default.
   * A chat without a row is off, except the local Agent room, which is on.
   */
  /**
   * The chat whose settings apply: a thread uses the settings of its community chat (docs/architecture/agent-community-receive.md, C4),
   * every other chat its own. A thread without a stored community chat keeps its own key (no settings, so the defaults apply).
   */
  private async settingsKey(key: ConversationKey): Promise<ConversationKey> {
    if (key.chatType !== 'thread') return key;
    const parent = await resolveThreadParentChatId(this.pool, key.accountId, key.chatId);
    return parent === null ? key : { accountId: key.accountId, chatType: 'community', chatId: parent };
  }

  async getConversationAgent(threadOrChat: ConversationKey): Promise<{ enabled: boolean; provider: AgentProvider | null } | null> {
    const key = await this.settingsKey(threadOrChat);
    const result = await this.pool.query<{ agent_enabled: boolean; default_provider: AgentProvider | null }>(
      `SELECT COALESCE(s.agent_enabled, c.chat_id = $4::text) AS agent_enabled, s.default_provider
       FROM conversations c
       LEFT JOIN agent_chat_settings s ON s.chat_type = c.chat_type AND s.chat_id = c.chat_id
       WHERE c.account_id = $1 AND c.chat_type = $2 AND c.chat_id = $3 AND ${currentRoleAccountSql('$1', 'AGENT')}`,
      [key.accountId, key.chatType, key.chatId, LOCAL_AGENT_ROOM_CHAT_ID],
    );
    const row = result.rows[0];
    return row ? { enabled: row.agent_enabled, provider: row.default_provider } : null;
  }

  async setConversationAgent(settings: ConversationKey & { enabled: boolean; provider: AgentProvider | null }): Promise<void> {
    const written = await this.upsertAgentChatSettings(settings, { agent_enabled: settings.enabled, default_provider: settings.provider });
    if (!written) throw new Error(`Conversation not found: ${settings.accountId}/${settings.chatId}`);
  }

  /** Sets (or with null clears) the chat's Agent override. Resolves false when the account is not the Agent or has no such conversation. */
  async setConversationProvider(key: ConversationKey, provider: AgentProvider | null): Promise<boolean> {
    return this.upsertAgentChatSettings(key, { default_provider: provider });
  }

  /** The chat's Claude model set by the Primary Administrator's /model command; null follows the bridge default (or the account is not the Agent). */
  async getConversationClaudeModel(threadOrChat: ConversationKey): Promise<ClaudeModelAlias | null> {
    const key = await this.settingsKey(threadOrChat);
    const result = await this.pool.query<{ claude_model: ClaudeModelAlias | null }>(
      `SELECT claude_model FROM agent_chat_settings WHERE chat_type = $2 AND chat_id = $3 AND ${currentRoleAccountSql('$1', 'AGENT')}`,
      [key.accountId, key.chatType, key.chatId]);
    return result.rows[0]?.claude_model ?? null;
  }

  /** Sets (or with null clears) the chat's Claude model. Resolves false when the account is not the Agent or has no such conversation. */
  async setConversationClaudeModel(key: ConversationKey, model: ClaudeModelAlias | null): Promise<boolean> {
    return this.upsertAgentChatSettings(key, { claude_model: model });
  }

  /** The chat's Codex model set by the Primary Administrator's /model command; null follows the Codex default (or the account is not the Agent). */
  async getConversationCodexModel(threadOrChat: ConversationKey): Promise<string | null> {
    const key = await this.settingsKey(threadOrChat);
    const result = await this.pool.query<{ codex_model: string | null }>(
      `SELECT codex_model FROM agent_chat_settings WHERE chat_type = $2 AND chat_id = $3 AND ${currentRoleAccountSql('$1', 'AGENT')}`,
      [key.accountId, key.chatType, key.chatId]);
    return result.rows[0]?.codex_model ?? null;
  }

  /** Sets (or with null clears) the chat's Codex model. Resolves false when the account is not the Agent or has no such conversation. */
  async setConversationCodexModel(key: ConversationKey, model: string | null): Promise<boolean> {
    return this.upsertAgentChatSettings(key, { codex_model: model });
  }

  /** The chat's persona overrides set by the Primary Administrator's /persona; a null field follows the global value. Null when the account is not the Agent or has no such conversation. */
  async getConversationPersona(threadOrChat: ConversationKey): Promise<{ description: string | null; liveliness: AgentLiveliness | null } | null> {
    const key = await this.settingsKey(threadOrChat);
    const result = await this.pool.query<{ persona_description: string | null; persona_liveliness: AgentLiveliness | null }>(
      `SELECT s.persona_description, s.persona_liveliness
       FROM conversations c
       LEFT JOIN agent_chat_settings s ON s.chat_type = c.chat_type AND s.chat_id = c.chat_id
       WHERE c.account_id = $1 AND c.chat_type = $2 AND c.chat_id = $3 AND ${currentRoleAccountSql('$1', 'AGENT')}`,
      [key.accountId, key.chatType, key.chatId]);
    const row = result.rows[0];
    return row ? { description: row.persona_description, liveliness: row.persona_liveliness } : null;
  }

  /** Sets (or with null clears) the given override fields only. Resolves false when the account is not the Agent or has no such conversation. */
  async setConversationPersona(key: ConversationKey, override: { description?: string | null; liveliness?: AgentLiveliness | null }): Promise<boolean> {
    const fields: Record<string, unknown> = {};
    if (override.description !== undefined) {
      if (override.description !== null && override.description.length > AGENT_PERSONA_MAX_LENGTH) throw new Error('Persona description is too long');
      fields.persona_description = override.description;
    }
    if (override.liveliness !== undefined) {
      if (override.liveliness !== null) AgentLivelinessSchema.parse(override.liveliness);
      fields.persona_liveliness = override.liveliness;
    }
    if (Object.keys(fields).length === 0) return (await this.getConversationPersona(key)) !== null;
    return this.upsertAgentChatSettings(key, fields);
  }

  /**
   * Writes the given columns of agent_chat_settings for the chat of the key. Nothing is written (false) unless the account holds the
   * AGENT role now and has the conversation. A new row starts with the defaults. The column names are fixed by the callers above.
   */
  private async upsertAgentChatSettings(key: ConversationKey, fields: Record<string, unknown>): Promise<boolean> {
    const names = Object.keys(fields);
    const cast = (name: string): string => name === 'agent_enabled' ? '::boolean' : '::text';
    const values: unknown[] = [key.accountId, key.chatType, key.chatId];
    const columns = ['chat_type', 'chat_id'];
    const selects = ['c.chat_type', 'c.chat_id'];
    if (!names.includes('agent_enabled')) {
      values.push(LOCAL_AGENT_ROOM_CHAT_ID);
      columns.push('agent_enabled');
      selects.push(`c.chat_id = $${values.length}::text`);
    }
    for (const name of names) {
      values.push(fields[name]);
      columns.push(name);
      selects.push(`$${values.length}${cast(name)}`);
    }
    const result = await this.pool.query(
      `INSERT INTO agent_chat_settings (${columns.join(', ')})
       SELECT ${selects.join(', ')} FROM conversations c
       WHERE c.account_id = $1 AND c.chat_type = $2 AND c.chat_id = $3 AND ${currentRoleAccountSql('$1', 'AGENT')}
       ON CONFLICT (chat_type, chat_id) DO UPDATE SET ${names.map((name) => `${name} = EXCLUDED.${name}`).join(', ')}, updated_at = now()`,
      values);
    return result.rowCount === 1;
  }

  async getAppSetting(key: string): Promise<unknown | null> {
    if (!appSettingKeys.has(key)) throw new Error(`App setting not allowed: ${key}`);
    const result = await this.pool.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [key]);
    return result.rows[0]?.value ?? null;
  }

  /** Automatic provider and source failover (D26). A missing or non-boolean row means true. */
  async getAgentAutoFailoverEnabled(): Promise<boolean> {
    const value = await this.getAppSetting(AGENT_AUTO_FAILOVER_KEY);
    return typeof value === 'boolean' ? value : true;
  }

  async setAgentAutoFailoverEnabled(enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') throw new Error('Agent auto failover must be a boolean');
    await this.setAppSetting(AGENT_AUTO_FAILOVER_KEY, enabled);
  }

  /** Segment mode of direct-chat jobs. A missing or invalid row means 'codex'. */
  async getConversationSegmentMode(): Promise<ConversationSegmentMode> {
    const value = await this.getAppSetting(CONVERSATION_SEGMENT_MODE_KEY);
    return value === 'all' ? 'all' : 'codex';
  }

  async setConversationSegmentMode(mode: ConversationSegmentMode): Promise<void> {
    if (mode !== 'codex' && mode !== 'all') throw new Error("Conversation segment mode must be 'codex' or 'all'");
    await this.setAppSetting(CONVERSATION_SEGMENT_MODE_KEY, mode);
  }

  async setAppSetting(key: string, value: string | boolean | number): Promise<void> {
    if (!appSettingKeys.has(key)) throw new Error(`App setting not allowed: ${key}`);
    await this.pool.query(
      'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      [key, JSON.stringify(value)],
    );
  }
}
