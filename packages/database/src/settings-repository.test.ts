import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AGENT_RUNTIME_DEFAULTS, resolveAgentRuntimeSettings, resolveMemoryThresholds, SettingsRepository } from './settings-repository.js';
import { createTestDatabase } from './test-database.js';
import { DEFAULT_AGENT_RESIDENT_LIMITS, DEFAULT_AGENT_STATUS_ICONS, DEFAULT_DOWNLOAD_BRIDGE_INTERVALS } from '@line-agent/contracts';

describe('memory threshold settings', () => {
  it('reads the duplicate threshold from 0 to 1 and the vector margin from 0 to 0.5, and leaves a missing or invalid value absent (the code default applies)', () => {
    expect(resolveMemoryThresholds({})).toEqual({});
    expect(resolveMemoryThresholds({ memory_duplicate_threshold: 0.8, memory_vector_min_margin: 0.03 })).toEqual({ duplicateThreshold: 0.8, vectorMinMargin: 0.03 });
    expect(resolveMemoryThresholds({ memory_duplicate_threshold: 1, memory_vector_min_margin: 0.5 })).toEqual({ duplicateThreshold: 1, vectorMinMargin: 0.5 });
    expect(resolveMemoryThresholds({ memory_duplicate_threshold: 0, memory_vector_min_margin: 0 })).toEqual({ duplicateThreshold: 0, vectorMinMargin: 0 });
    expect(resolveMemoryThresholds({ memory_duplicate_threshold: 1.5, memory_vector_min_margin: 0.6 })).toEqual({});
    expect(resolveMemoryThresholds({ memory_duplicate_threshold: '0.8', memory_vector_min_margin: -0.1 })).toEqual({});
    expect(resolveMemoryThresholds({ memory_vector_min_margin: Number.NaN })).toEqual({});
  });
});

describe('agent runtime settings', () => {
  it('gives the defaults when no value is set', () => {
    expect(resolveAgentRuntimeSettings({})).toEqual(AGENT_RUNTIME_DEFAULTS);
    expect(AGENT_RUNTIME_DEFAULTS).toEqual({ turnTimeoutSeconds: 900, turnStallSeconds: 120, idleTimeoutSeconds: 600,
      autoSlimEnabled: true, autoSlimMaxTurns: 120, autoSlimMaxTranscriptBytes: 8_000_000 });
  });
  it('clamps the values and ignores malformed values', () => {
    expect(resolveAgentRuntimeSettings({ agent_turn_timeout_seconds: 5 }).turnTimeoutSeconds).toBe(30);
    expect(resolveAgentRuntimeSettings({ agent_turn_timeout_seconds: 99999 }).turnTimeoutSeconds).toBe(7200);
    expect(resolveAgentRuntimeSettings({ agent_turn_stall_seconds: 0 }).turnStallSeconds).toBe(0);
    expect(resolveAgentRuntimeSettings({ agent_turn_stall_seconds: 10 }).turnStallSeconds).toBe(30);
    expect(resolveAgentRuntimeSettings({ agent_idle_timeout_seconds: 10 }).idleTimeoutSeconds).toBe(60);
    expect(resolveAgentRuntimeSettings({ agent_auto_slim_enabled: false }).autoSlimEnabled).toBe(false);
    expect(resolveAgentRuntimeSettings({ agent_auto_slim_enabled: 'no', agent_idle_timeout_seconds: 'x' })).toEqual(AGENT_RUNTIME_DEFAULTS);
  });
});

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

database('conversation settings repository', () => {
  let pool: Awaited<ReturnType<typeof createTestDatabase>>['pool'];
  let close: () => Promise<void>;
  let repository: SettingsRepository;

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    repository = new SettingsRepository(pool);
  });
  afterAll(async () => { await close?.(); });

  it('uses defaults when keys are absent and commits both validated values together', async () => {
    expect(await repository.getConversationSettings()).toEqual({ attachmentAutoAttemptLimit: 3, showAgentStatusMarkers: true,
      agentStatusIcons: DEFAULT_AGENT_STATUS_ICONS, agentStatusRotationIntervalSeconds: 10 });
    const customIcons = { ...DEFAULT_AGENT_STATUS_ICONS, running: '🤖', completed: '🏁' };
    await repository.setConversationSettings({ attachmentAutoAttemptLimit: 7, showAgentStatusMarkers: false, agentStatusIcons: customIcons,
      agentStatusRotationIntervalSeconds: 5 });
    expect(await repository.getConversationSettings()).toEqual({ attachmentAutoAttemptLimit: 7, showAgentStatusMarkers: false,
      agentStatusIcons: customIcons, agentStatusRotationIntervalSeconds: 5 });
    expect((await pool.query('SELECT key FROM app_settings ORDER BY key')).rows).toEqual([
      { key: 'agent_status_icons' }, { key: 'agent_status_rotation_interval_seconds' }, { key: 'attachment_auto_attempt_limit' }, { key: 'show_agent_status_markers' },
    ]);
  });

  it.each([2, 11, 3.5, '5', null])('rejects an invalid automatic attempt limit: %s', async (limit) => {
    await expect(repository.setConversationSettings({
      attachmentAutoAttemptLimit: limit as number,
      showAgentStatusMarkers: true,
      agentStatusIcons: DEFAULT_AGENT_STATUS_ICONS,
    })).rejects.toThrow();
  });

  it('rejects invalid icons without partially saving other conversation settings', async () => {
    const before = await repository.getConversationSettings();
    await expect(repository.setConversationSettings({
      ...before,
      attachmentAutoAttemptLimit: 9,
      agentStatusIcons: { ...DEFAULT_AGENT_STATUS_ICONS, failed: '\n' },
    })).rejects.toThrow();
    expect(await repository.getConversationSettings()).toEqual(before);
  });

  it.each([4, 5.5, '6', null, 86_401])('rejects an invalid status icon rotation interval: %s', async (seconds) => {
    await expect(repository.setConversationSettings({
      ...(await repository.getConversationSettings()), agentStatusRotationIntervalSeconds: seconds as number,
    })).rejects.toThrow();
  });

  it('stores the official LINE build trust document under its single app_settings key', async () => {
    expect(await repository.getOfficialBuildTrust()).toBeNull();
    const trust = { acceptedBuilds: [{ version: '26.5.0.3975', bytes: 30700001, sha256: 'c'.repeat(64), acceptedAt: '2026-10-20T00:00:00.000Z' }],
      pinnedThumbprints: ['A'.repeat(40)], lastObserved: { version: '26.5.0.3975', verdict: 'accepted', reason: null, at: '2026-10-20T00:00:00.000Z' } };
    await repository.setOfficialBuildTrust(trust);
    expect(await repository.getOfficialBuildTrust()).toEqual(trust);
    await repository.setOfficialBuildTrust({ ...trust, pinnedThumbprints: [] });
    expect(await repository.getOfficialBuildTrust()).toEqual({ ...trust, pinnedThumbprints: [] });
    expect((await pool.query("SELECT count(*)::int AS count FROM app_settings WHERE key = 'official_line_build_trust'")).rows).toEqual([{ count: 1 }]);
    await expect(repository.getAppSetting('official_line_build_trust')).rejects.toThrow('App setting not allowed');
  });

  it('gives the default download bridge intervals, saves valid ones and falls back to the defaults for an invalid row', async () => {
    expect(await repository.getExternalBridgeDownloadIntervals()).toEqual(DEFAULT_DOWNLOAD_BRIDGE_INTERVALS);
    const custom = { image: { minSeconds: 0, maxSeconds: 0 }, file: { minSeconds: 5, maxSeconds: 600 } };
    await repository.setExternalBridgeDownloadIntervals(custom);
    expect(await repository.getExternalBridgeDownloadIntervals()).toEqual(custom);
    await expect(repository.setExternalBridgeDownloadIntervals({ ...custom, image: { minSeconds: 9, maxSeconds: 3 } })).rejects.toThrow();
    await expect(repository.setExternalBridgeDownloadIntervals({ ...custom, file: { minSeconds: 0, maxSeconds: 601 } })).rejects.toThrow();
    expect(await repository.getExternalBridgeDownloadIntervals()).toEqual(custom);
    for (const bad of [{ image: { minSeconds: 9, maxSeconds: 3 }, file: custom.file }, 'text', { image: custom.image }]) {
      await pool.query("UPDATE app_settings SET value = $1::jsonb WHERE key = 'external_bridge_download_intervals'", [JSON.stringify(bad)]);
      expect(await repository.getExternalBridgeDownloadIntervals()).toEqual(DEFAULT_DOWNLOAD_BRIDGE_INTERVALS);
    }
  });

  it('gives the default resident limits, saves valid ones and falls back to the defaults for an invalid row', async () => {
    expect(await repository.getAgentResidentLimits()).toEqual(DEFAULT_AGENT_RESIDENT_LIMITS);
    await repository.setAgentResidentLimits({ maxResidents: 2, idleMinutes: 30 });
    expect(await repository.getAgentResidentLimits()).toEqual({ maxResidents: 2, idleMinutes: 30 });
    await expect(repository.setAgentResidentLimits({ maxResidents: 6, idleMinutes: 10 })).rejects.toThrow();
    await expect(repository.setAgentResidentLimits({ maxResidents: 2, idleMinutes: 0 })).rejects.toThrow();
    expect(await repository.getAgentResidentLimits()).toEqual({ maxResidents: 2, idleMinutes: 30 });
    await pool.query("UPDATE app_settings SET value = '{\"maxResidents\":9,\"idleMinutes\":10}'::jsonb WHERE key = 'agent_resident_limits'");
    expect(await repository.getAgentResidentLimits()).toEqual(DEFAULT_AGENT_RESIDENT_LIMITS);
  });

  it('keeps the community receive setting off by default and stores only a boolean', async () => {
    expect(await repository.getLineSquareReceive()).toBe(false);
    await repository.setLineSquareReceive(true);
    expect(await repository.getLineSquareReceive()).toBe(true);
    await expect(repository.setLineSquareReceive('yes' as never)).rejects.toThrow();
    await pool.query("UPDATE app_settings SET value = '\"text\"'::jsonb WHERE key = 'line_square_receive'");
    expect(await repository.getLineSquareReceive()).toBe(false);
    await repository.setLineSquareReceive(false);
    expect(await repository.getLineSquareReceive()).toBe(false);
  });

  it('keeps the add friend from chat setting off by default and stores only a boolean', async () => {
    expect(await repository.getLineAddFriendBasis()).toBe(false);
    await repository.setLineAddFriendBasis(false);
    expect(await repository.getLineAddFriendBasis()).toBe(false);
    await repository.setLineAddFriendBasis(true);
    expect(await repository.getLineAddFriendBasis()).toBe(true);
    await expect(repository.setLineAddFriendBasis('yes' as never)).rejects.toThrow();
    await pool.query("UPDATE app_settings SET value = '\"text\"'::jsonb WHERE key = 'line_add_friend_basis'");
    expect(await repository.getLineAddFriendBasis()).toBe(false);
    await repository.setLineAddFriendBasis(false);
    expect(await repository.getLineAddFriendBasis()).toBe(false);
  });

  it('keeps one validated add-friend ticket for each account', async () => {
    expect(await repository.getLineOwnTicket('account-a')).toBeNull();
    await repository.setLineOwnTicket('account-a', 'ticket_A-1');
    await repository.setLineOwnTicket('account-b', 'ticket_B-1');
    await repository.setLineOwnTicket('account-a', 'ticket_A-2');
    expect(await repository.getLineOwnTicket('account-a')).toBe('ticket_A-2');
    expect(await repository.getLineOwnTicket('account-b')).toBe('ticket_B-1');
    await expect(repository.setLineOwnTicket('account-a', '')).rejects.toThrow();
    await repository.setLineOwnTicket('account-a', 'any ticket/id');
    expect(await repository.getLineOwnTicket('account-a')).toBe('any ticket/id');
    await pool.query("UPDATE app_settings SET value = '\"text\"'::jsonb WHERE key = 'line_own_ticket'");
    expect(await repository.getLineOwnTicket('account-a')).toBeNull();
    await repository.setLineOwnTicket('account-a', 'ticket_A-4');
    expect(await repository.getLineOwnTicket('account-a')).toBe('ticket_A-4');
    await pool.query(`UPDATE app_settings SET value = '{"accounts":{"account-a":{"ticketId":""}}}'::jsonb WHERE key = 'line_own_ticket'`);
    expect(await repository.getLineOwnTicket('account-a')).toBeNull();
  });

  it('reads a stored add-friend ticket entry that still has an ownMid key', async () => {
    await pool.query(`INSERT INTO app_settings (key, value) VALUES ('line_own_ticket', '{"accounts":{"account-a":{"ownMid":"u${'a'.repeat(32)}","ticketId":"old_Ticket-1"}}}'::jsonb)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    expect(await repository.getLineOwnTicket('account-a')).toBe('old_Ticket-1');
  });
});
