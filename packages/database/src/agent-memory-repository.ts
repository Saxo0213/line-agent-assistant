import { DEFAULT_MEMORY_SCOPE } from '@line-agent/contracts';
import type { Pool, PoolClient } from 'pg';
import { MEMORY_DUPLICATE_THRESHOLD, diceSimilarity, queryRelevance, trustWeightedScore } from './text-similarity.js';
import {
  E5_PASSAGE_PREFIX, E5_QUERY_PREFIX, MEMORY_VECTOR_MIN_MARGIN, cosineSimilarity, isUsableEmbedding, type MemoryEmbedder,
} from './memory-embedding.js';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export type AgentMemoryVisibility = 'private' | 'archived';
export type AgentMemorySource = 'chat' | 'session-distill';

export interface AgentMemory {
  id: string;
  principalId: string;
  scope: string;
  visibility: AgentMemoryVisibility;
  text: string;
  tags: string[];
  source: AgentMemorySource;
  trustScore: number;
  helpfulCount: number;
  retrievalCount: number;
  createdAt: Date;
}

export interface SaveMemoryInput {
  principalId: string;
  text: string;
  tags?: readonly string[];
  scope?: string;
  source?: AgentMemorySource;
  /** Start trust. Default 0.5 (also for the session-distill source). */
  trustScore?: number;
  /** A saved memory of the same principal and scope with at least this Dice score is returned instead of a new row. */
  duplicateThreshold?: number;
}

/** The cosine margin of search: a number, or a function that reads it at each search (undefined: the code default). */
export type VectorMinMargin = number | (() => number | undefined | Promise<number | undefined>);

export interface SaveMemoryResult { memory: AgentMemory; duplicate: boolean }
export interface MemoryHit { memory: AgentMemory; score: number }

interface MemoryRow {
  id: string; principal_id: string; scope: string; visibility: AgentMemoryVisibility; text: string; tags: string[]; source: AgentMemorySource;
  trust_score: number; helpful_count: number; retrieval_count: number; created_at: Date;
  /** Only the search scan reads these two columns (migration 151). */
  embedding?: number[] | null; embedding_model?: string | null;
}

const COLUMNS = 'id, principal_id, scope, visibility, text, tags, source, trust_score, helpful_count, retrieval_count, created_at';
const VECTOR_COLUMNS = `${COLUMNS}, embedding, embedding_model`;
/** The rows that one backfill call embeds when the caller gives no limit. */
const BACKFILL_DEFAULT_LIMIT = 200;
const BACKFILL_DEFAULT_BATCH = 20;
/** The rows that one duplicate check or one search reads in one query. The scan goes on until every row of the principal was read. */
const SCAN_BATCH = 500;
export const SESSION_DISTILL_TRUST = 0.5;
export const MEMORY_TRUST_UP = 0.05;
export const MEMORY_TRUST_DOWN = 0.1;

const toMemory = (row: MemoryRow): AgentMemory => ({
  id: row.id, principalId: row.principal_id, scope: row.scope, visibility: row.visibility, text: row.text, tags: row.tags, source: row.source,
  trustScore: row.trust_score, helpfulCount: row.helpful_count, retrievalCount: row.retrieval_count, createdAt: row.created_at,
});

const normalizeTags = (tags: readonly string[] | undefined): string[] => [...new Set((tags ?? []).map((tag) => tag.trim()).filter((tag) => tag !== ''))];

/**
 * The memory of one person (migration 150). Every method names the principal and the SQL filters by it: a memory of one principal
 * never reaches another. No method deletes a memory; archive hides it.
 */
export class AgentMemoryRepository {
  /**
   * A Pool, or a PoolClient that already runs a transaction.
   * The embedder is optional. Without it, or while it is not ready, the repository uses only the word similarity.
   * vectorMinMargin is the default margin of search (MEMORY_VECTOR_MIN_MARGIN when absent).
   */
  constructor(private readonly pool: Queryable, private readonly options: { embedder?: MemoryEmbedder; vectorMinMargin?: VectorMinMargin } = {}) {}

  /** The vector of a text, or null when there is no embedder, the model is not ready, or the embedder fails. The repository never throws for this. */
  private async embed(prefix: string, text: string): Promise<number[] | null> {
    const embedder = this.options.embedder;
    if (!embedder || text.trim() === '') return null;
    try {
      const vector = await embedder.embed(prefix + text);
      return isUsableEmbedding(vector) ? [...vector] : null;
    } catch {
      return null;
    }
  }

  /**
   * Saves one memory. When a private memory of the same principal and scope has a Dice score at or above the threshold with the new
   * text, nothing is written and that memory is returned with duplicate true. An archived memory is not a duplicate.
   * The vector of the new text is stored with the row. When the embedder is not ready, the vector is NULL and backfillEmbeddings fills it later.
   */
  async save(input: SaveMemoryInput, db?: Queryable): Promise<SaveMemoryResult> {
    // The model call runs before the transaction lock, so a slow model never holds the lock.
    const embedding = await this.embed(E5_PASSAGE_PREFIX, input.text);
    if (db) return this.saveLocked(input, db, embedding);
    // No transaction was given. A Pool gets its own transaction so that the lock holds until the insert is committed.
    if ('totalCount' in this.pool) {
      const client = await (this.pool as Pool).connect();
      try {
        await client.query('BEGIN');
        const result = await this.saveLocked(input, client, embedding);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }
    return this.saveLocked(input, this.pool, embedding);
  }

  /**
   * The duplicate check and the insert, after a transaction lock for the principal and the scope: two saves of the same text at the same
   * time cannot both insert. The caller must run db inside a transaction.
   */
  private async saveLocked(input: SaveMemoryInput, db: Queryable, embedding: readonly number[] | null): Promise<SaveMemoryResult> {
    const scope = input.scope ?? DEFAULT_MEMORY_SCOPE;
    const threshold = input.duplicateThreshold ?? MEMORY_DUPLICATE_THRESHOLD;
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`agent-memory\u001f${input.principalId}\u001f${scope}`]);
    let best = null as { row: MemoryRow; score: number } | null;
    await this.scan(db, input.principalId, scope, false, (row) => {
      const score = diceSimilarity(row.text, input.text);
      if (score >= threshold && (best === null || score > best.score)) best = { row, score };
    });
    if (best) return { memory: toMemory(best.row), duplicate: true };
    const source = input.source ?? 'chat';
    const trust = input.trustScore ?? (source === 'session-distill' ? SESSION_DISTILL_TRUST : 0.5);
    const inserted = (await db.query<MemoryRow>(
      `INSERT INTO agent_memories (principal_id, scope, text, tags, source, trust_score, embedding, embedding_model)
       VALUES ($1, $2, $3, $4, $5, $6, $7::real[], $8) RETURNING ${COLUMNS}`,
      [input.principalId, scope, input.text, normalizeTags(input.tags), source, Math.min(1, Math.max(0, trust)),
        embedding, embedding ? this.options.embedder!.model : null])).rows[0]!;
    return { memory: toMemory(inserted), duplicate: false };
  }

  /**
   * Searches the private memories of the principal.
   * Every row gets the word score of stage S: relevance is 1 for a substring hit, else the Dice score over text and tags
   * (tags count 0.8 times; below 0.1 the relevance is 0). Relevance is in the range 0 to 1.
   * The scan computes the cosine of the query vector to every row with a vector of the current model, and the mean of these cosines.
   * A row uses its cosine only when cosine - mean is at least the margin. With fewer than 2 such rows, no row uses its cosine.
   * The row relevance is the higher of the word score and the admitted cosine. A row without a vector (not computed yet, or another
   * model), and every row when the embedder is not ready, has the word score only.
   * Both scores are the same kind of value: a number from 0 to 1 times (0.5 + trust). So the merge compares them directly.
   * The margin comes from input.vectorMinMargin, else the constructor option, else MEMORY_VECTOR_MIN_MARGIN (0.025).
   * The best score comes first; a tie goes to the newer memory.
   */
  async search(input: { principalId: string; query: string; limit?: number; scope?: string; vectorMinMargin?: number }, db: Queryable = this.pool): Promise<MemoryHit[]> {
    const limit = Math.max(1, input.limit ?? 5);
    const order = (a: MemoryHit, b: MemoryHit): number => b.score - a.score || b.memory.createdAt.getTime() - a.memory.createdAt.getTime();
    const option = this.options.vectorMinMargin;
    // A function reads the setting at the time of the search, so a change applies without a restart.
    const minMargin = input.vectorMinMargin ?? (typeof option === 'function' ? await option() : option) ?? MEMORY_VECTOR_MIN_MARGIN;
    const queryVector = await this.embed(E5_QUERY_PREFIX, input.query);
    const model = this.options.embedder?.model ?? null;
    // Pass 1: the scan keeps, for each row, the word relevance and the cosine (null without a usable vector). The mean needs all cosines.
    const candidates: Array<{ row: MemoryRow; relevance: number; cosine: number | null }> = [];
    let cosineSum = 0;
    let cosineCount = 0;
    await this.scan(db, input.principalId, input.scope ?? null, queryVector !== null, (row) => {
      const relevance = Math.max(queryRelevance(input.query, row.text), queryRelevance(input.query, row.tags.join(' ')) * 0.8);
      let cosine: number | null = null;
      if (queryVector !== null && isUsableEmbedding(row.embedding) && row.embedding_model === model) {
        cosine = cosineSimilarity(queryVector, row.embedding);
        cosineSum += cosine;
        cosineCount += 1;
      }
      // A row without a word match and without a vector can never reach a positive score. Drop it now.
      if (relevance <= 0 && cosine === null) return;
      // Keep the row without the vector columns.
      const { embedding: _embedding, embedding_model: _model, ...light } = row;
      candidates.push({ row: light, relevance, cosine });
    });
    // Pass 2: a cosine counts only when it is at least the margin above the mean. Fewer than 2 vector rows admit no row.
    const mean = cosineCount >= 2 ? cosineSum / cosineCount : null;
    const hits: MemoryHit[] = [];
    for (const { row, relevance, cosine } of candidates) {
      const value = mean !== null && cosine !== null && cosine - mean >= minMargin ? Math.max(relevance, cosine) : relevance;
      if (value <= 0) continue;
      hits.push({ memory: toMemory(row), score: trustWeightedScore(value, row.trust_score) });
    }
    return hits.sort(order).slice(0, limit);
  }

  /**
   * Fills the vector of memories that have none (a save while the model was not ready). Run it from a timer or after the model becomes ready.
   * It works on all principals: the vector is a property of the text, and nothing is returned to a caller.
   * It embeds the oldest rows first, in batches, and stops after limit rows (default 200), when no row is left, or when the embedder
   * is not ready. It never throws for an embedder failure.
   * Returns embedded (rows filled in this call), remaining (rows still without a vector) and ready (false when the embedder stopped it).
   */
  async backfillEmbeddings(options: { limit?: number; batchSize?: number } = {}, db: Queryable = this.pool): Promise<{ embedded: number; remaining: number; ready: boolean }> {
    const embedder = this.options.embedder;
    const limit = Math.max(1, options.limit ?? BACKFILL_DEFAULT_LIMIT);
    const batchSize = Math.max(1, options.batchSize ?? BACKFILL_DEFAULT_BATCH);
    let embedded = 0;
    let ready = embedder !== undefined;
    while (ready && embedded < limit) {
      const rows = (await db.query<{ id: string; text: string }>(
        'SELECT id, text FROM agent_memories WHERE embedding IS NULL ORDER BY created_at, id LIMIT $1', [Math.min(batchSize, limit - embedded)])).rows;
      if (rows.length === 0) break;
      let progress = 0;
      for (const row of rows) {
        const vector = await this.embed(E5_PASSAGE_PREFIX, row.text);
        if (vector === null) { ready = false; break; }
        const updated = await db.query(
          'UPDATE agent_memories SET embedding = $2::real[], embedding_model = $3 WHERE id = $1 AND embedding IS NULL', [row.id, vector, embedder!.model]);
        progress += updated.rowCount ?? 0;
      }
      embedded += progress;
      if (progress === 0) break;
    }
    const remaining = Number((await db.query<{ count: string }>('SELECT count(*) AS count FROM agent_memories WHERE embedding IS NULL')).rows[0]!.count);
    return { embedded, remaining, ready };
  }

  /**
   * Reads every private memory of the principal (and the scope when given) in batches, newest first, and calls visit for each row.
   * withVectors adds the vector columns; a duplicate check does not need them.
   */
  private async scan(db: Queryable, principalId: string, scope: string | null, withVectors: boolean, visit: (row: MemoryRow) => void): Promise<void> {
    let cursor: { at: string; id: string } | null = null;
    for (;;) {
      const rows: Array<MemoryRow & { cursor_at: string }> = (await db.query<MemoryRow & { cursor_at: string }>(
        `SELECT ${withVectors ? VECTOR_COLUMNS : COLUMNS}, created_at::text AS cursor_at FROM agent_memories
          WHERE principal_id = $1 AND visibility = 'private' AND ($2::text IS NULL OR scope = $2)
            AND ($3::text IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
          ORDER BY created_at DESC, id DESC LIMIT ${SCAN_BATCH}`, [principalId, scope, cursor?.at ?? null, cursor?.id ?? null])).rows;
      for (const row of rows) visit(row);
      if (rows.length < SCAN_BATCH) return;
      const last: MemoryRow & { cursor_at: string } = rows[rows.length - 1]!;
      cursor = { at: last.cursor_at, id: last.id };
    }
  }

  /** Counts one retrieval for each memory of the principal (the prompt injection calls it). */
  async markRetrieved(principalId: string, ids: readonly string[], db: Queryable = this.pool): Promise<void> {
    if (ids.length === 0) return;
    await db.query('UPDATE agent_memories SET retrieval_count = retrieval_count + 1 WHERE principal_id = $1 AND id = ANY($2::uuid[])', [principalId, [...ids]]);
  }

  /**
   * Rates one private memory of the principal. Helpful adds 0.05 to trust and 1 to helpful_count; not helpful subtracts 0.10.
   * Trust stays between 0 and 1. Returns null when the principal has no such memory.
   */
  async rate(input: { principalId: string; id: string; helpful: boolean }, db: Queryable = this.pool): Promise<AgentMemory | null> {
    const row = (await db.query<MemoryRow>(
      `UPDATE agent_memories
          SET trust_score = LEAST(GREATEST(trust_score + $3, 0), 1), helpful_count = helpful_count + $4, retrieval_count = retrieval_count + 1
        WHERE id = $1 AND principal_id = $2 AND visibility = 'private' RETURNING ${COLUMNS}`,
      [input.id, input.principalId, input.helpful ? MEMORY_TRUST_UP : -MEMORY_TRUST_DOWN, input.helpful ? 1 : 0])).rows[0];
    return row ? toMemory(row) : null;
  }

  /** Hides one memory of the principal (visibility archived). Returns false when the principal has no such private memory. */
  async archive(input: { principalId: string; id: string }, db: Queryable = this.pool): Promise<boolean> {
    const result = await db.query(
      "UPDATE agent_memories SET visibility = 'archived' WHERE id = $1 AND principal_id = $2 AND visibility = 'private'", [input.id, input.principalId]);
    return (result.rowCount ?? 0) > 0;
  }

  /** The count of the private memories of the principal (`/記憶` page count). */
  async countPrivate(principalId: string, db: Queryable = this.pool): Promise<number> {
    const row = (await db.query<{ count: string }>("SELECT count(*) AS count FROM agent_memories WHERE principal_id = $1 AND visibility = 'private'", [principalId])).rows[0];
    return Number(row?.count ?? 0);
  }

  /** The memories of the principal, newest first. Archived memories only when includeArchived is true. */
  async list(input: { principalId: string; includeArchived?: boolean; limit?: number; offset?: number }, db: Queryable = this.pool): Promise<AgentMemory[]> {
    const rows = (await db.query<MemoryRow>(
      `SELECT ${COLUMNS} FROM agent_memories WHERE principal_id = $1 AND ($2::boolean OR visibility = 'private') ORDER BY created_at DESC, id LIMIT $3 OFFSET $4`,
      [input.principalId, input.includeArchived === true, Math.max(1, input.limit ?? 100), Math.max(0, input.offset ?? 0)])).rows;
    return rows.map(toMemory);
  }
}
