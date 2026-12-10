import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

/**
 * Member grants of the communities (Square) of an Agent account (docs/architecture/agent-community-receive.md, C2).
 * A community member is known by a Square member MID (p...). That MID is never mapped to a Talk MID.
 * The authorization of a community comes only from the table community_member_grants.
 */
export type CommunityMemberRole = 'MEMBER' | 'PRIMARY_ADMIN';
export type CommunityGrantStatus = 'ACTIVE' | 'REVOKED';
/** The one level of a member grant: the same as the capability of a group whitelist grant of scope CHAT. */
export const COMMUNITY_GRANT_LEVELS = ['AGENT_USE'] as const;
export type CommunityGrantLevel = typeof COMMUNITY_GRANT_LEVELS[number];

const SQUARE_MID = /^s[0-9a-f]{32}$/;
const MEMBER_MID = /^p[0-9a-f]{32}$/;

export class CommunityGrantError extends Error {
  constructor(readonly code: 'INVALID_INPUT' | 'NOT_AGENT_ACCOUNT' | 'NOT_A_COMMUNITY' | 'NOT_A_MEMBER' | 'OWN_MEMBER', message: string) {
    super(message);
    this.name = 'CommunityGrantError';
  }
}

export interface CommunityMemberGrant {
  squareMid: string;
  memberMid: string;
  grantId: string;
  version: number;
  role: CommunityMemberRole;
  level: CommunityGrantLevel;
  status: CommunityGrantStatus;
  updatedAt: string;
}

/** One row of the member list of a community chat. `grant` is null when the member has no grant row. */
export interface CommunityMemberRow {
  memberMid: string;
  nickname: string | null;
  grant: CommunityMemberGrant | null;
}

/** The ACTIVE grant of a sender in a community chat. */
export interface CommunityActor {
  squareMid: string;
  memberMid: string;
  role: CommunityMemberRole;
  level: CommunityGrantLevel;
  grantId: string;
  version: number;
}

export interface CommunityPermissionChat {
  chatId: string;
  squareMid: string;
  title: string;
  /** The members with an ACTIVE grant, with their names. */
  members: Array<{ memberMid: string; name: string; role: CommunityMemberRole }>;
}

export interface SetCommunityMemberGrantInput {
  accountId: string;
  chatId: string;
  memberMid: string;
  role: CommunityMemberRole;
  level: CommunityGrantLevel;
  status: CommunityGrantStatus;
}

interface GrantRow {
  square_mid: string; member_mid: string; grant_id: string; version: string;
  role: CommunityMemberRole; level: CommunityGrantLevel; status: CommunityGrantStatus; updated_at: Date;
}
const grantColumns = 'square_mid, member_mid, grant_id, version, role, level, status, updated_at';
const toGrant = (row: GrantRow): CommunityMemberGrant => ({ squareMid: row.square_mid, memberMid: row.member_mid, grantId: row.grant_id,
  version: Number(row.version), role: row.role, level: row.level, status: row.status, updatedAt: row.updated_at.toISOString() });

/** The audit row of one grant change. The audit trigger allows no member field, so request_id holds the grant id. */
async function auditGrantChange(client: PoolClient, accountId: string, grantId: string): Promise<void> {
  await client.query('INSERT INTO audit_logs(action, actor, details) VALUES ($1, $2, $3::jsonb)',
    ['community_member_grant_change', 'user', JSON.stringify({ account_id: accountId, correlation_id: randomUUID(), request_id: grantId,
      phase: 'observed', reason_code: 'operator_action', result_code: 'allowed' })]);
}

export class CommunityMemberGrantRepository {
  constructor(private readonly pool: Pool) {}

  /** The community id (s...) of a community chat (m...), or null when the chat is unknown or has no community id. */
  async resolveSquareMid(accountId: string, chatId: string): Promise<string | null> {
    const result = await this.pool.query<{ square_mid: string | null }>(
      `SELECT native_metadata->>'communityId' AS square_mid FROM conversations
       WHERE account_id=$1 AND chat_type='community' AND chat_id=$2`, [accountId, chatId]);
    const mid = result.rows[0]?.square_mid ?? null;
    return mid !== null && SQUARE_MID.test(mid) ? mid : null;
  }

  /**
   * The own member of the Agent account in the community of a chat, or null when no row exists (then no mention matches).
   * `chatId` is a community chat (m...) or a thread MID: the thread row carries the community id of its community chat.
   */
  async resolveOwnMember(accountId: string, chatId: string): Promise<{ squareMid: string; ownMemberMid: string } | null> {
    const result = await this.pool.query<{ square_mid: string; own_member_mid: string }>(
      `SELECT o.square_mid, o.own_member_mid FROM conversations c
       JOIN community_own_members o ON o.account_id=c.account_id AND o.square_mid=c.native_metadata->>'communityId'
       WHERE c.account_id=$1 AND c.chat_type IN ('community','thread') AND c.chat_id=$2`, [accountId, chatId]);
    const row = result.rows[0];
    return row ? { squareMid: row.square_mid, ownMemberMid: row.own_member_mid } : null;
  }

  /** Every grant row (active and revoked) of one community. */
  async listGrants(accountId: string, squareMid: string): Promise<CommunityMemberGrant[]> {
    if (!SQUARE_MID.test(squareMid)) return [];
    const result = await this.pool.query<GrantRow>(
      `SELECT ${grantColumns} FROM community_member_grants WHERE account_id=$1 AND square_mid=$2 ORDER BY member_mid`, [accountId, squareMid]);
    return result.rows.map(toGrant);
  }

  /**
   * The members of one community chat for the App: every member MID that the ingest stored with a nickname, plus every member
   * that has a grant row, each with the current grant. The list is sorted by nickname, then by MID.
   */
  async listMembers(accountId: string, chatId: string): Promise<{ squareMid: string; members: CommunityMemberRow[] } | null> {
    const squareMid = await this.resolveSquareMid(accountId, chatId);
    if (squareMid === null) return null;
    const names = await this.pool.query<{ member_id: string; display_name: string | null }>(
      `SELECT member_id, NULLIF(display_name, '') AS display_name FROM conversation_members
       WHERE account_id=$1 AND chat_type='community' AND chat_id=$2 AND member_id ~ '^p[0-9a-f]{32}$'`, [accountId, chatId]);
    const grants = new Map((await this.listGrants(accountId, squareMid)).map((grant) => [grant.memberMid, grant]));
    const rows = new Map<string, CommunityMemberRow>();
    for (const row of names.rows) rows.set(row.member_id, { memberMid: row.member_id, nickname: row.display_name, grant: grants.get(row.member_id) ?? null });
    for (const [memberMid, grant] of grants) if (!rows.has(memberMid)) rows.set(memberMid, { memberMid, nickname: null, grant });
    // The Agent's own member is not a person to grant: it stays out of the list.
    const own = await this.pool.query<{ own_member_mid: string }>(
      'SELECT own_member_mid FROM community_own_members WHERE account_id=$1 AND square_mid=$2', [accountId, squareMid]);
    if (own.rows[0]) rows.delete(own.rows[0].own_member_mid);
    const members = [...rows.values()].sort((a, b) => (a.nickname ?? '￿').localeCompare(b.nickname ?? '￿') || a.memberMid.localeCompare(b.memberMid));
    return { squareMid, members };
  }

  /**
   * Sets the grant of one member in one transaction, with the audit row. A new ACTIVE PRIMARY_ADMIN revokes the old one of the same
   * community in the same transaction. The member must be a known member of the chat (a nickname row) or already hold a grant row.
   * Returns the grant after the change. A change that alters nothing writes no row and no audit.
   */
  async setGrant(input: SetCommunityMemberGrantInput): Promise<CommunityMemberGrant> {
    if (!MEMBER_MID.test(input.memberMid) || (input.role !== 'MEMBER' && input.role !== 'PRIMARY_ADMIN')
      || !(COMMUNITY_GRANT_LEVELS as readonly string[]).includes(input.level) || (input.status !== 'ACTIVE' && input.status !== 'REVOKED')) {
      throw new CommunityGrantError('INVALID_INPUT', 'The community member grant is not valid.');
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout = '2000ms'");
      await client.query("SET LOCAL lock_timeout = '1000ms'");
      const account = await client.query("SELECT 1 FROM line_accounts WHERE account_id=$1 AND product_role='AGENT' FOR SHARE", [input.accountId]);
      if (!account.rowCount) throw new CommunityGrantError('NOT_AGENT_ACCOUNT', 'Community grants can only be changed for the Agent account.');
      const chat = await client.query<{ square_mid: string | null }>(
        `SELECT native_metadata->>'communityId' AS square_mid FROM conversations WHERE account_id=$1 AND chat_type='community' AND chat_id=$2`,
        [input.accountId, input.chatId]);
      const squareMid = chat.rows[0]?.square_mid ?? null;
      if (squareMid === null || !SQUARE_MID.test(squareMid)) throw new CommunityGrantError('NOT_A_COMMUNITY', 'The selected chat is not a community of the Agent account.');
      // One lock per community: the one-ACTIVE-PRIMARY_ADMIN rule is checked and changed under it.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 5))', [JSON.stringify(['community-grant', input.accountId, squareMid])]);
      const ownMember = await client.query('SELECT 1 FROM community_own_members WHERE account_id=$1 AND square_mid=$2 AND own_member_mid=$3',
        [input.accountId, squareMid, input.memberMid]);
      if (ownMember.rowCount) throw new CommunityGrantError('OWN_MEMBER', 'The own member of the Agent account cannot get a grant.');
      const current = (await client.query<GrantRow>(
        `SELECT ${grantColumns} FROM community_member_grants WHERE account_id=$1 AND square_mid=$2 AND member_mid=$3 FOR UPDATE`,
        [input.accountId, squareMid, input.memberMid])).rows[0];
      if (!current) {
        const known = await client.query(
          `SELECT 1 FROM conversation_members WHERE account_id=$1 AND chat_type='community' AND chat_id=$2 AND member_id=$3 LIMIT 1`,
          [input.accountId, input.chatId, input.memberMid]);
        if (!known.rowCount) throw new CommunityGrantError('NOT_A_MEMBER', 'The member is not known in this community chat.');
      }
      if (current && current.role === input.role && current.level === input.level && current.status === input.status) {
        await client.query('COMMIT');
        return toGrant(current);
      }
      if (input.role === 'PRIMARY_ADMIN' && input.status === 'ACTIVE') {
        const replaced = await client.query<{ grant_id: string }>(
          `UPDATE community_member_grants SET status='REVOKED', version=version+1, updated_at=clock_timestamp()
           WHERE account_id=$1 AND square_mid=$2 AND role='PRIMARY_ADMIN' AND status='ACTIVE' AND member_mid<>$3 RETURNING grant_id`,
          [input.accountId, squareMid, input.memberMid]);
        for (const row of replaced.rows) await auditGrantChange(client, input.accountId, row.grant_id);
      }
      const saved = current
        ? await client.query<GrantRow>(
          `UPDATE community_member_grants SET role=$4, level=$5, status=$6, version=version+1, updated_at=clock_timestamp()
           WHERE account_id=$1 AND square_mid=$2 AND member_mid=$3 RETURNING ${grantColumns}`,
          [input.accountId, squareMid, input.memberMid, input.role, input.level, input.status])
        : await client.query<GrantRow>(
          `INSERT INTO community_member_grants(account_id, square_mid, member_mid, role, level, status) VALUES ($1,$2,$3,$4,$5,$6)
           RETURNING ${grantColumns}`,
          [input.accountId, squareMid, input.memberMid, input.role, input.level, input.status]);
      await auditGrantChange(client, input.accountId, saved.rows[0]!.grant_id);
      await client.query('COMMIT');
      return toGrant(saved.rows[0]!);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * The ACTIVE grant of a member in the community of a chat, or null (no grant, a revoked grant, an unknown chat, or an account that
   * is not the Agent). The role and level come from the same row, so a revoked grant ends the authority at once.
   */
  async resolveCommunityActor(accountId: string, chatId: string, memberMid: string): Promise<CommunityActor | null> {
    return resolveCommunityActor(this.pool, accountId, chatId, memberMid);
  }

  /**
   * The community chats for the `/權限` target list: the chats of the account with at least one grant row or a Primary Admin mark,
   * each with its members that hold an ACTIVE grant. A chat without an ACTIVE member is still listed, with no members.
   */
  async listPermissionChats(accountId: string): Promise<CommunityPermissionChat[]> {
    const chats = await this.pool.query<{ chat_id: string; square_mid: string; title: string }>(
      `SELECT c.chat_id, c.native_metadata->>'communityId' AS square_mid, COALESCE(NULLIF(c.title, ''), c.chat_id) AS title
       FROM conversations c JOIN line_accounts a ON a.account_id=c.account_id AND a.product_role='AGENT'
       WHERE c.account_id=$1 AND c.chat_type='community' AND c.native_metadata->>'communityId' IS NOT NULL
         AND EXISTS (SELECT 1 FROM community_member_grants g WHERE g.account_id=c.account_id AND g.square_mid=c.native_metadata->>'communityId')
       ORDER BY 3, c.chat_id`, [accountId]);
    const result: CommunityPermissionChat[] = [];
    for (const chat of chats.rows) {
      const members = await this.pool.query<{ member_mid: string; role: CommunityMemberRole; name: string }>(
        `SELECT g.member_mid, g.role,
           COALESCE((SELECT NULLIF(cm.display_name, '') FROM conversation_members cm
             WHERE cm.account_id=g.account_id AND cm.chat_type='community' AND cm.chat_id=$3 AND cm.member_id=g.member_mid LIMIT 1), g.member_mid) AS name
         FROM community_member_grants g WHERE g.account_id=$1 AND g.square_mid=$2 AND g.status='ACTIVE' ORDER BY 3, g.member_mid`,
        [accountId, chat.square_mid, chat.chat_id]);
      result.push({ chatId: chat.chat_id, squareMid: chat.square_mid, title: chat.title,
        members: members.rows.map((row) => ({ memberMid: row.member_mid, name: row.name, role: row.role })) });
    }
    return result;
  }
}

/**
 * The ACTIVE grant of a member for the community of a chat. Runs on a pool or inside a caller's transaction (no lock).
 * `chatId` is a community chat (m...) or a thread MID: a thread has the grants of the community that holds it.
 */
export async function resolveCommunityActor(queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>,
  accountId: string, chatId: string, memberMid: string): Promise<CommunityActor | null> {
  if (!MEMBER_MID.test(memberMid)) return null;
  const result = await queryable.query<{ square_mid: string; role: CommunityMemberRole; level: CommunityGrantLevel; grant_id: string; version: string }>(
    `SELECT g.square_mid, g.role, g.level, g.grant_id, g.version
     FROM conversations c
     JOIN line_accounts a ON a.account_id=c.account_id AND a.product_role='AGENT'
     JOIN community_member_grants g ON g.account_id=c.account_id AND g.square_mid=c.native_metadata->>'communityId'
       AND g.member_mid=$3 AND g.status='ACTIVE'
     WHERE c.account_id=$1 AND c.chat_type IN ('community','thread') AND c.chat_id=$2`, [accountId, chatId, memberMid]);
  const row = result.rows[0];
  return row ? { squareMid: row.square_mid, memberMid, role: row.role, level: row.level, grantId: row.grant_id, version: Number(row.version) } : null;
}
