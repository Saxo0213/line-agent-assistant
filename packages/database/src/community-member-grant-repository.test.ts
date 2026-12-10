import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { createTestDatabase } from './test-database.js';
import { AccountRepository } from './account-repository.js';
import { lockAndCheckAgentAuthorization, lockAndCheckCommunityPrimaryAdmin } from './agent-authorization.js';
import { CommunityMemberGrantRepository, resolveCommunityActor } from './community-member-grant-repository.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const accountId = 'community-grant-account';
const chatId = `m${'1'.repeat(32)}`;
const noIdChatId = `m${'2'.repeat(32)}`;
const squareMid = `s${'3'.repeat(32)}`;
const memberA = `p${'a'.repeat(32)}`;
const memberB = `p${'b'.repeat(32)}`;

database('community member grants on PostgreSQL (migration 174)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let repo: CommunityMemberGrantRepository;
  const set = (memberMid: string, role: 'MEMBER' | 'PRIMARY_ADMIN', status: 'ACTIVE' | 'REVOKED') =>
    repo.setGrant({ accountId, chatId, memberMid, role, level: 'AGENT_USE', status });

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    repo = new CommunityMemberGrantRepository(pool);
    await new AccountRepository(pool).ensureAccount(accountId);
    await pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = $1", [accountId]);
    await pool.query(`INSERT INTO conversations(account_id, chat_type, chat_id, title, native_metadata) VALUES
      ($1, 'community', $2, 'Community', jsonb_build_object('midType', NULL::text, 'parentChatId', NULL::text, 'communityId', $4::text)),
      ($1, 'community', $3, 'No id', jsonb_build_object('midType', NULL::text, 'parentChatId', NULL::text, 'communityId', NULL::text))`,
    [accountId, chatId, noIdChatId, squareMid]);
    await pool.query(`INSERT INTO conversation_members(account_id, chat_type, chat_id, member_id, display_name)
      VALUES ($1, 'community', $2, $3, 'Member A'), ($1, 'community', $2, $4, 'Member B')`, [accountId, chatId, memberA, memberB]);
  });
  afterAll(async () => { await close?.(); });

  it('applies migration 174: the permission tables accept community and the grant table exists', async () => {
    const check = await pool.query(`SELECT conrelid::regclass::text AS tbl, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE contype = 'c' AND conrelid IN ('agent_permission_rules'::regclass, 'room_free_mode'::regclass) AND conname LIKE '%_chat_type_check'`);
    expect(check.rows.map((row) => row.tbl).sort()).toEqual(['agent_permission_rules', 'room_free_mode']);
    for (const row of check.rows) expect(row.def).toContain('community');
    expect((await pool.query("SELECT to_regclass('community_member_grants') AS t")).rows[0]?.t).toBe('community_member_grants');
  });

  it('returns no actor without an ACTIVE grant and for a chat without a community id', async () => {
    expect(await resolveCommunityActor(pool, accountId, chatId, memberA)).toBeNull();
    await set(memberA, 'MEMBER', 'ACTIVE');
    expect(await resolveCommunityActor(pool, accountId, chatId, memberA)).toMatchObject({ role: 'MEMBER', level: 'AGENT_USE', squareMid });
    expect(await resolveCommunityActor(pool, accountId, noIdChatId, memberA)).toBeNull();
    expect(await resolveCommunityActor(pool, accountId, chatId, 'u' + 'a'.repeat(32))).toBeNull();
  });

  it('sets a MEMBER grant, revokes it, and grows the version on every change', async () => {
    const active = (await resolveCommunityActor(pool, accountId, chatId, memberA))!;
    const revoked = await set(memberA, 'MEMBER', 'REVOKED');
    expect(revoked.status).toBe('REVOKED');
    expect(revoked.version).toBeGreaterThan(active.version);
    expect(await resolveCommunityActor(pool, accountId, chatId, memberA)).toBeNull();
    const again = await set(memberA, 'MEMBER', 'ACTIVE');
    expect(again.version).toBeGreaterThan(revoked.version);
  });

  it('revokes the first PRIMARY_ADMIN when a second one is set in the same community', async () => {
    await set(memberA, 'PRIMARY_ADMIN', 'ACTIVE');
    await set(memberB, 'PRIMARY_ADMIN', 'ACTIVE');
    const grants = new Map((await repo.listGrants(accountId, squareMid)).map((grant) => [grant.memberMid, grant]));
    expect(grants.get(memberB)).toMatchObject({ role: 'PRIMARY_ADMIN', status: 'ACTIVE' });
    expect(grants.get(memberA)?.status).toBe('REVOKED');
    const active = await pool.query("SELECT count(*)::int n FROM community_member_grants WHERE account_id=$1 AND square_mid=$2 AND role='PRIMARY_ADMIN' AND status='ACTIVE'", [accountId, squareMid]);
    expect(active.rows[0]?.n).toBe(1);
  });

  it('writes an audit row with the action community_member_grant_change', async () => {
    const before = (await pool.query("SELECT count(*)::int n FROM audit_logs WHERE action='community_member_grant_change'")).rows[0]!.n as number;
    await set(memberA, 'MEMBER', 'ACTIVE');
    const after = (await pool.query("SELECT count(*)::int n FROM audit_logs WHERE action='community_member_grant_change'")).rows[0]!.n as number;
    expect(after).toBeGreaterThan(before);
  });

  it('admits a community PRIMARY_ADMIN job only while that member holds the ACTIVE mark', async () => {
    const check = async (memberMid: string) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        return await lockAndCheckCommunityPrimaryAdmin(client, accountId, chatId, memberMid);
      } finally { await client.query('ROLLBACK'); client.release(); }
    };
    await set(memberA, 'PRIMARY_ADMIN', 'ACTIVE');
    expect(await check(memberA)).toBe(true);
    expect(await check(memberB)).toBe(false);
    await set(memberB, 'PRIMARY_ADMIN', 'ACTIVE');
    expect(await check(memberA)).toBe(false);
    expect(await check(memberB)).toBe(true);
    await set(memberA, 'MEMBER', 'ACTIVE');
  });

  it('fails the admission re-check when the grant is revoked or its version changed', async () => {
    const grant = (await resolveCommunityActor(pool, accountId, chatId, memberA))!;
    const check = async (version: number) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        return await lockAndCheckAgentAuthorization(client, accountId, 'community', chatId, memberA, { directGrantId: grant.grantId, directGrantVersion: version });
      } finally { await client.query('ROLLBACK'); client.release(); }
    };
    expect(await check(grant.version)).toBe(true);
    expect(await check(grant.version - 1)).toBe(false);
    await set(memberA, 'MEMBER', 'REVOKED');
    expect(await check(grant.version)).toBe(false);
    const regranted = await set(memberA, 'MEMBER', 'ACTIVE');
    expect(await check(grant.version)).toBe(false);
    expect(await check(regranted.version)).toBe(true);
  });

  it('leaves the own member of the Agent out of the list and refuses a grant for it', async () => {
    const ownMember = `p${'c'.repeat(32)}`;
    await pool.query(`INSERT INTO conversation_members(account_id, chat_type, chat_id, member_id, display_name)
      VALUES ($1, 'community', $2, $3, 'Agent itself')`, [accountId, chatId, ownMember]);
    await pool.query('INSERT INTO community_own_members(account_id, square_mid, own_member_mid) VALUES ($1, $2, $3)', [accountId, squareMid, ownMember]);
    const listed = await repo.listMembers(accountId, chatId);
    expect(listed?.members.map((member) => member.memberMid)).not.toContain(ownMember);
    expect(listed?.members.map((member) => member.memberMid)).toContain(memberA);
    await expect(set(ownMember, 'MEMBER', 'ACTIVE')).rejects.toMatchObject({ code: 'OWN_MEMBER' });
    await expect(set(ownMember, 'PRIMARY_ADMIN', 'ACTIVE')).rejects.toMatchObject({ code: 'OWN_MEMBER' });
  });
});
