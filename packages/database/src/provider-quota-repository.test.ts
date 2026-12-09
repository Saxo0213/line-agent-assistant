import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AccountRepository } from './account-repository.js';
import { CommunityMemberGrantRepository } from './community-member-grant-repository.js';
import { MessageRepository } from './message-repository.js';
import { ProviderQuotaRepository } from './provider-quota-repository.js';
import { createTestDatabase } from './test-database.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const snapshotAt = (fetchedAt: Date, usedPercent: number) => ({
  fetchedAt: fetchedAt.toISOString(), stale: false, error: null, availabilityKnown: true,
  windows: [{ usedPercent, resetsAt: null, blocksProvider: true }],
});

database('provider quota repository (failover state)', () => {
  it('sets lastUsageFetchedAt to the failure time on a quota failure (D20) and ignores other failure classes', async () => {
    const { pool, close } = await createTestDatabase();
    try {
      const repo = new ProviderQuotaRepository(pool);
      const failedAt = new Date('2026-11-19T10:00:00Z');
      expect(await repo.recordQuotaFailure({ sourceId: 'claude', kind: 'transient_rate_limit', observedAt: failedAt.toISOString(), recoveryAt: null, evidence: 'HTTP 429' }))
        .toEqual({ blocked: false });
      expect(await repo.recordQuotaFailure({ sourceId: 'claude', kind: 'non_quota', observedAt: failedAt.toISOString(), recoveryAt: null, evidence: 'timeout' }))
        .toEqual({ blocked: false });
      expect((await repo.get('claude'))?.blocked).toBe(false);
      await repo.recordQuotaFailure({ sourceId: 'claude', kind: 'quota_exhausted', observedAt: failedAt.toISOString(), recoveryAt: '2026-11-19T15:00:00Z', evidence: 'Authorization: Bearer secret-value' });
      expect(await repo.get('claude')).toMatchObject({
        blocked: true, blockedAt: failedAt.toISOString(), lastUsageFetchedAt: failedAt.toISOString(), recoveryAt: '2026-11-19T15:00:00.000Z',
        failureKind: 'quota_exhausted', failureCount: 1, lastProbeAt: null, evidence: 'provider failure (sensitive details redacted)',
      });
      await repo.recordQuotaFailure({ sourceId: 'claude', kind: 'quota_exhausted', observedAt: '2026-11-19T11:00:00Z', recoveryAt: null, evidence: 'limit again' });
      expect((await repo.get('claude'))?.failureCount).toBe(2);
      expect((await repo.list()).find((row) => row.sourceId === 'claude')?.blocked).toBe(true);
    } finally { await close(); }
  });

  it('unblocks on newer usage below ninety percent and keeps the block on older usage', async () => {
    const { pool, close } = await createTestDatabase();
    try {
      const repo = new ProviderQuotaRepository(pool);
      const failedAt = new Date('2026-11-19T10:00:00Z');
      await repo.recordQuotaFailure({ sourceId: 'codex', kind: 'quota_exhausted', observedAt: failedAt.toISOString(), recoveryAt: null, evidence: 'limit' });
      const older = await repo.observe({ sourceId: 'codex', requestedAt: failedAt.toISOString(), now: new Date('2026-11-19T10:05:00Z'),
        snapshot: snapshotAt(new Date('2026-11-19T09:59:00Z'), 5) });
      expect(older).toEqual({ blocked: true, unblocked: false });
      const newer = await repo.observe({ sourceId: 'codex', requestedAt: failedAt.toISOString(), now: new Date('2026-11-19T10:05:00Z'),
        snapshot: snapshotAt(new Date('2026-11-19T10:01:00Z'), 89) });
      expect(newer).toEqual({ blocked: false, unblocked: true });
      expect(await repo.get('codex')).toMatchObject({ blocked: false, recoveryAt: null, evidence: null, lastUsageFetchedAt: '2026-11-19T10:01:00.000Z' });
      const again = await repo.observe({ sourceId: 'codex', requestedAt: failedAt.toISOString(), now: new Date('2026-11-19T10:06:00Z'),
        snapshot: snapshotAt(new Date('2026-11-19T10:02:00Z'), 99) });
      expect(again).toEqual({ blocked: false, unblocked: false });
    } finally { await close(); }
  });

  it('lets only one caller win a probe claim', async () => {
    const { pool, close } = await createTestDatabase();
    try {
      const repo = new ProviderQuotaRepository(pool);
      const failedAt = new Date('2026-11-19T10:00:00Z');
      expect(await repo.claimProbe('claude', failedAt)).toBe(false);
      await repo.recordQuotaFailure({ sourceId: 'claude', kind: 'quota_exhausted', observedAt: failedAt.toISOString(), recoveryAt: '2026-11-19T10:10:00Z', evidence: 'limit' });
      expect(await repo.claimProbe('claude', new Date('2026-11-19T10:09:59Z'))).toBe(false);
      const due = new Date('2026-11-19T10:10:00Z');
      const results = await Promise.all([repo.claimProbe('claude', due), repo.claimProbe('claude', due), repo.claimProbe('claude', due)]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect((await repo.get('claude'))?.lastProbeAt).toBe(due.toISOString());
      expect(await repo.claimProbe('claude', new Date('2026-11-19T10:14:59Z'))).toBe(false);
      expect(await repo.claimProbe('claude', new Date('2026-11-19T10:15:00Z'))).toBe(true);
    } finally { await close(); }
  });

  it('validates the notice authority of a community job by its member grant', async () => {
    const { pool, close } = await createTestDatabase();
    try {
      const accountId = 'quota-community-account';
      const chatId = `m${'1'.repeat(32)}`;
      const squareMid = `s${'2'.repeat(32)}`;
      const memberMid = `p${'3'.repeat(32)}`;
      const accounts = new AccountRepository(pool);
      await accounts.ensureAccount(accountId);
      await pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = $1", [accountId]);
      await accounts.activateControl(accountId, 1);
      await accounts.bindWorker({ accountId, workerInstanceId: 'quota-worker', controlEpoch: 1 });
      await accounts.applyWorkerLogin({ accountId, workerInstanceId: 'quota-worker', controlEpoch: 1 }, 'quota-own-mid', 'Quota account');
      await new MessageRepository(pool).ingestSquareBatch({ accountId, batchId: 'q-1', tokenBefore: null, tokenAfter: 'token-1',
        envelopes: [{ eventId: 'q-event', accountId, chatType: 'community', chatId, senderId: memberMid, senderName: 'Quota Member', messageId: 'q-9001', kind: 'text', text: 'work',
          mentionIds: [], mentionRanges: [], replyToMessageId: null, ingestion: { source: 'live', cursor: null },
          occurredAt: '2026-10-15T00:00:00.000Z', attachments: [], raw: { square: { eventType: 'RECEIVE_MESSAGE', own: false } } }],
        titles: [{ chatId, title: 'Community', squareMid }] });
      const grant = await new CommunityMemberGrantRepository(pool).setGrant({ accountId, chatId, memberMid, role: 'MEMBER', level: 'AGENT_USE', status: 'ACTIVE' });
      const jobId = randomUUID();
      await pool.query(`INSERT INTO agent_jobs(job_id, account_id, chat_type, chat_id, provider, source_type, source_message_id, source_sender_id, prompt,
        workspace_path, generation, status, creation_epoch, direct_friend_grant_id, direct_friend_grant_version)
        VALUES($1, $2, 'community', $3, 'claude', 'line', 'q-9001', $4, 'work', 'C:\\work', 0, 'failed', 1, $5, $6)`,
      [jobId, accountId, chatId, memberMid, grant.grantId, grant.version]);
      const repo = new ProviderQuotaRepository(pool);
      const authority = { jobId, accountId, workerInstanceId: 'quota-worker', controlEpoch: 1 };
      expect(await repo.validateJobNoticeAuthority(authority)).toBe(true);
      await pool.query("UPDATE community_member_grants SET status = 'REVOKED' WHERE account_id = $1 AND member_mid = $2", [accountId, memberMid]);
      expect(await repo.validateJobNoticeAuthority(authority)).toBe(false);
      await pool.query("UPDATE community_member_grants SET status = 'ACTIVE' WHERE account_id = $1 AND member_mid = $2", [accountId, memberMid]);
      expect(await repo.validateJobNoticeAuthority(authority)).toBe(true);
      await pool.query('UPDATE community_member_grants SET version = version + 1 WHERE account_id = $1 AND member_mid = $2', [accountId, memberMid]);
      expect(await repo.validateJobNoticeAuthority(authority)).toBe(false);
    } finally { await close(); }
  });
});
