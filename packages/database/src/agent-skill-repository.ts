import type { Pool, PoolClient } from 'pg';
import { diceSimilarity, queryRelevance } from './text-similarity.js';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export type AgentSkillState = 'active' | 'stale' | 'archived';
export type AgentSkillCreatedBy = 'seed' | 'user' | 'agent';

export interface AgentSkill {
  id: string;
  ownerPrincipalId: string | null;
  name: string;
  description: string;
  content: string;
  enabled: boolean;
  state: AgentSkillState;
  pinned: boolean;
  createdBy: AgentSkillCreatedBy;
  useCount: number;
  lastUsedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SkillHit { skill: AgentSkill; score: number }

/** The failures of a skill change. The code is the real reason; callers never merge codes. */
export class AgentSkillError extends Error {
  constructor(public readonly code: 'conflict' | 'not_found' | 'pinned' | 'invalid', message: string) {
    super(message);
    this.name = 'AgentSkillError';
  }
}

interface SkillRow {
  id: string; owner_principal_id: string | null; name: string; description: string; content: string; enabled: boolean; state: AgentSkillState;
  pinned: boolean; created_by: AgentSkillCreatedBy; use_count: number; last_used_at: Date | null; created_at: Date; updated_at: Date;
}

const COLUMNS = 'id, owner_principal_id, name, description, content, enabled, state, pinned, created_by, use_count, last_used_at, created_at, updated_at';
const DAY_MS = 86_400_000;
export const SKILL_STALE_DAYS = 30;
export const SKILL_ARCHIVE_DAYS = 30;

const toSkill = (row: SkillRow): AgentSkill => ({
  id: row.id, ownerPrincipalId: row.owner_principal_id, name: row.name, description: row.description, content: row.content, enabled: row.enabled,
  state: row.state, pinned: row.pinned, createdBy: row.created_by, useCount: row.use_count, lastUsedAt: row.last_used_at, createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/**
 * The skills of one person (migration 150). Every change names the owner and the SQL filters by it, so a person changes only the own
 * skills. A seed skill has no owner: every person reads it, no person changes it.
 */
export class AgentSkillRepository {
  /** A Pool, or a PoolClient that already runs a transaction. */
  constructor(private readonly pool: Queryable) {}

  /** Creates a skill. Throws AgentSkillError conflict when the owner has a skill with this name already (any state). */
  async create(input: { ownerPrincipalId: string; name: string; description: string; content: string; createdBy?: 'user' | 'agent' }, db: Queryable = this.pool): Promise<AgentSkill> {
    try {
      const row = (await db.query<SkillRow>(
        `INSERT INTO agent_skills (owner_principal_id, name, description, content, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING ${COLUMNS}`,
        [input.ownerPrincipalId, input.name, input.description, input.content, input.createdBy ?? 'agent'])).rows[0]!;
      return toSkill(row);
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw new AgentSkillError('conflict', 'The owner has a skill with this name already.');
      throw error;
    }
  }

  /** Inserts one seed skill (no owner) or leaves an existing seed skill of the same name as it is. Returns true when a row was inserted. */
  async insertSeed(input: { name: string; description: string; content: string }, db: Queryable = this.pool): Promise<boolean> {
    const result = await db.query(
      `INSERT INTO agent_skills (owner_principal_id, name, description, content, created_by) VALUES (NULL, $1, $2, $3, 'seed')
       ON CONFLICT (COALESCE(owner_principal_id, ''), name) DO NOTHING`, [input.name, input.description, input.content]);
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Changes the description or the content of an own skill. A skill that is stale becomes active again (the Agent works on it).
   * Throws not_found when the owner has no such skill.
   */
  async update(input: { ownerPrincipalId: string; name: string; description?: string; content?: string }, db: Queryable = this.pool): Promise<AgentSkill> {
    const row = (await db.query<SkillRow>(
      `UPDATE agent_skills
          SET description = COALESCE($3, description), content = COALESCE($4, content), updated_at = now(),
              state = CASE WHEN state = 'stale' THEN 'active' ELSE state END
        WHERE owner_principal_id = $1 AND name = $2 AND state <> 'archived' RETURNING ${COLUMNS}`,
      [input.ownerPrincipalId, input.name, input.description ?? null, input.content ?? null])).rows[0];
    if (!row) throw new AgentSkillError('not_found', 'The owner has no active skill with this name.');
    return toSkill(row);
  }

  /** Removes an own skill. Returns false when the owner has no such skill. A seed skill has no owner and is never removed. */
  async remove(input: { ownerPrincipalId: string; name: string }, db: Queryable = this.pool): Promise<boolean> {
    const result = await db.query('DELETE FROM agent_skills WHERE owner_principal_id = $1 AND name = $2', [input.ownerPrincipalId, input.name]);
    return (result.rowCount ?? 0) > 0;
  }

  /** Pins or unpins an own skill. A pinned skill is not tidied. Throws not_found when the owner has no such skill. */
  async setPinned(input: { ownerPrincipalId: string; name: string; pinned: boolean }, db: Queryable = this.pool): Promise<AgentSkill> {
    const row = (await db.query<SkillRow>(
      `UPDATE agent_skills SET pinned = $3, updated_at = now() WHERE owner_principal_id = $1 AND name = $2 RETURNING ${COLUMNS}`,
      [input.ownerPrincipalId, input.name, input.pinned])).rows[0];
    if (!row) throw new AgentSkillError('not_found', 'The owner has no skill with this name.');
    return toSkill(row);
  }

  /**
   * Archives an own skill after a full copy in agent_skill_backups (same transaction scope of the caller). A pinned skill is refused.
   * Throws not_found or pinned. Archiving an archived skill returns it as it is.
   */
  async archive(input: { ownerPrincipalId: string; name: string }, db: Queryable = this.pool): Promise<AgentSkill> {
    const row = (await db.query<SkillRow>(
      `SELECT ${COLUMNS} FROM agent_skills WHERE owner_principal_id = $1 AND name = $2 FOR UPDATE`, [input.ownerPrincipalId, input.name])).rows[0];
    if (!row) throw new AgentSkillError('not_found', 'The owner has no skill with this name.');
    if (row.state === 'archived') return toSkill(row);
    if (row.pinned) throw new AgentSkillError('pinned', 'The skill is pinned. Unpin it first.');
    await this.backup(row, db);
    const archived = (await db.query<SkillRow>(`UPDATE agent_skills SET state = 'archived', updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`, [row.id])).rows[0]!;
    return toSkill(archived);
  }

  /** Brings an archived or stale own skill back to active and counts it as used now. Throws not_found. */
  async restore(input: { ownerPrincipalId: string; name: string }, db: Queryable = this.pool): Promise<AgentSkill> {
    const row = (await db.query<SkillRow>(
      `UPDATE agent_skills SET state = 'active', last_used_at = now(), updated_at = now()
        WHERE owner_principal_id = $1 AND name = $2 RETURNING ${COLUMNS}`, [input.ownerPrincipalId, input.name])).rows[0];
    if (!row) throw new AgentSkillError('not_found', 'The owner has no skill with this name.');
    return toSkill(row);
  }

  /**
   * The skills that a person sees: the own skills and the enabled seed skills. Archived skills only when includeArchived is true.
   * Order: pinned first, then by name.
   */
  async list(input: { ownerPrincipalId: string; includeArchived?: boolean; name?: string }, db: Queryable = this.pool): Promise<AgentSkill[]> {
    const rows = (await db.query<SkillRow>(
      `SELECT ${COLUMNS} FROM agent_skills
        WHERE (owner_principal_id = $1 OR (owner_principal_id IS NULL AND enabled))
          AND ($2::boolean OR state <> 'archived') AND ($3::text IS NULL OR name = $3)
        ORDER BY pinned DESC, name`, [input.ownerPrincipalId, input.includeArchived === true, input.name ?? null])).rows;
    return rows.map(toSkill);
  }

  /** The active, enabled skills that a person sees (the prompt index). */
  async listActive(ownerPrincipalId: string, db: Queryable = this.pool): Promise<AgentSkill[]> {
    const rows = (await db.query<SkillRow>(
      `SELECT ${COLUMNS} FROM agent_skills
        WHERE (owner_principal_id = $1 OR owner_principal_id IS NULL) AND enabled AND state IN ('active', 'stale') ORDER BY pinned DESC, last_used_at DESC NULLS LAST, name`,
      [ownerPrincipalId])).rows;
    return rows.map(toSkill);
  }

  /**
   * Searches the active and stale, enabled skills that a person sees. Relevance is 1 for a substring hit in name, description or
   * content, else the best Dice score of name plus description or of the content. The best score comes first.
   */
  async search(input: { ownerPrincipalId: string; query: string; limit?: number }, db: Queryable = this.pool): Promise<SkillHit[]> {
    const skills = await this.listActive(input.ownerPrincipalId, db);
    const hits: SkillHit[] = [];
    for (const skill of skills) {
      const head = `${skill.name.replaceAll('-', ' ')} ${skill.description}`;
      const score = Math.max(queryRelevance(input.query, head), queryRelevance(input.query, skill.name), queryRelevance(input.query, skill.content) * 0.9);
      if (score > 0) hits.push({ skill, score });
    }
    hits.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
    return hits.slice(0, Math.min(20, Math.max(1, input.limit ?? 5)));
  }

  /** The skill that is most like a text (Dice over name and description), for a check before create. Null when no skill passes the minimum. */
  async findSimilar(input: { ownerPrincipalId: string; text: string; minimum?: number }, db: Queryable = this.pool): Promise<SkillHit | null> {
    let best: SkillHit | null = null;
    for (const skill of await this.listActive(input.ownerPrincipalId, db)) {
      const score = diceSimilarity(`${skill.name.replaceAll('-', ' ')} ${skill.description}`, input.text);
      if (score >= (input.minimum ?? 0.5) && (best === null || score > best.score)) best = { skill, score };
    }
    return best;
  }

  /**
   * Counts one use of each own skill: use_count + 1, last_used_at now. A stale skill becomes active.
   * Only rows of the owner change. A seed skill (no owner) never changes.
   */
  async markUsed(ownerPrincipalId: string, ids: readonly string[], now: Date = new Date(), db: Queryable = this.pool): Promise<void> {
    if (ids.length === 0) return;
    await db.query(
      `UPDATE agent_skills SET use_count = use_count + 1, last_used_at = $3, state = CASE WHEN state = 'stale' THEN 'active' ELSE state END
        WHERE owner_principal_id = $1 AND id = ANY($2::uuid[])`,
      [ownerPrincipalId, [...ids], now]);
  }

  /**
   * Skill tidy. Only skills that the Agent made (created_by agent), that are not pinned and not seed, and that are enabled.
   * An active skill that nobody used for staleDays (last use, else creation) becomes stale. A stale skill that stayed unused for archiveDays
   * more days (from the moment it became stale) is copied to agent_skill_backups and becomes archived. Nothing is deleted.
   * The caller gives the time. The function is not scheduled in S1.
   */
  async tidySkills(now: Date, options: { staleDays?: number; archiveDays?: number } = {}, db: Queryable = this.pool): Promise<{ staled: number; archived: number }> {
    // On a Pool each statement would be its own transaction and the row locks of FOR UPDATE would end at once: a concurrent pin, use or
    // update could change a selected skill before the archive. So selection, backup and archive run in one transaction on one checked-out
    // client, and the row locks stay until the commit. A caller that passes its own client runs in the transaction of that client.
    if ('totalCount' in db) {
      const client = await (db as Pool).connect();
      try {
        await client.query('BEGIN');
        const result = await this.tidyLocked(now, options, client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally { client.release(); }
    }
    return this.tidyLocked(now, options, db);
  }

  /** The tidy inside a transaction. The rows that it archives are locked (FOR UPDATE) until the commit. */
  private async tidyLocked(now: Date, options: { staleDays?: number; archiveDays?: number }, db: Queryable): Promise<{ staled: number; archived: number }> {
    const staleBefore = new Date(now.getTime() - (options.staleDays ?? SKILL_STALE_DAYS) * DAY_MS);
    const archiveBefore = new Date(now.getTime() - (options.archiveDays ?? SKILL_ARCHIVE_DAYS) * DAY_MS);
    const eligible = `created_by = 'agent' AND NOT pinned AND enabled AND state = 'stale' AND GREATEST(updated_at, COALESCE(last_used_at, created_at)) < $1`;
    const candidates = (await db.query<{ id: string }>(`SELECT id FROM agent_skills WHERE ${eligible} ORDER BY id FOR UPDATE`, [archiveBefore])).rows;
    let archived = 0;
    for (const candidate of candidates) {
      // The eligibility is checked again on the locked row, and the backup is a copy of that row as it is now.
      const locked = (await db.query<SkillRow>(`SELECT ${COLUMNS} FROM agent_skills WHERE id = $2 AND ${eligible} FOR UPDATE`, [archiveBefore, candidate.id])).rows[0];
      if (!locked) continue;
      await this.backup(locked, db);
      await db.query("UPDATE agent_skills SET state = 'archived', updated_at = $2 WHERE id = $1", [locked.id, now]);
      archived += 1;
    }
    const staled = await db.query(
      `UPDATE agent_skills SET state = 'stale', updated_at = $2
        WHERE created_by = 'agent' AND NOT pinned AND enabled AND state = 'active'
          AND GREATEST(updated_at, COALESCE(last_used_at, created_at)) < $1`, [staleBefore, now]);
    return { staled: staled.rowCount ?? 0, archived };
  }

  /** The backup copies of one skill, oldest first. */
  async listBackups(skillId: string, db: Queryable = this.pool): Promise<Array<{ name: string; description: string; content: string; backedUpAt: Date }>> {
    const rows = (await db.query<{ name: string; description: string; content: string; backed_up_at: Date }>(
      'SELECT name, description, content, backed_up_at FROM agent_skill_backups WHERE skill_id = $1 ORDER BY backed_up_at, backup_id', [skillId])).rows;
    return rows.map((row) => ({ name: row.name, description: row.description, content: row.content, backedUpAt: row.backed_up_at }));
  }

  private async backup(row: SkillRow, db: Queryable): Promise<void> {
    await db.query(
      'INSERT INTO agent_skill_backups (skill_id, owner_principal_id, name, description, content) VALUES ($1, $2, $3, $4, $5)',
      [row.id, row.owner_principal_id, row.name, row.description, row.content]);
  }
}
