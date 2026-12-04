import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentMemoryRepository } from './agent-memory-repository.js';
import { MEMORY_VECTOR_MIN_MARGIN, cosineSimilarity, isUsableEmbedding, type MemoryEmbedder } from './memory-embedding.js';
import { createTestDatabase } from './test-database.js';

/** A unit vector in 2 dimensions with the given cosine against [1, 0]. */
const withCosine = (cosine: number): number[] => [cosine, Math.sqrt(1 - cosine * cosine)];

/** A fake model. The table maps the text (prefix removed) to a vector. It records every input. A text outside the table gives null. */
function fakeEmbedder(table: Record<string, number[]>, model = 'fake-model', fallback: number[] | null = null): MemoryEmbedder & { inputs: string[]; ready: boolean } {
  const embedder = {
    model, inputs: [] as string[], ready: true,
    async embed(input: string): Promise<readonly number[] | null> {
      embedder.inputs.push(input);
      if (!embedder.ready) return null;
      return table[input.replace(/^(passage|query): /, '')] ?? fallback;
    },
  };
  return embedder;
}

describe('vector helpers', () => {
  it('computes the cosine and refuses unusable vectors', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([2, 0], withCosine(0.9))).toBeCloseTo(0.9);
    expect(cosineSimilarity([1, 0], [1, 0, 0])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
    expect(isUsableEmbedding([])).toBe(false);
    expect(isUsableEmbedding([1, Number.NaN])).toBe(false);
    expect(isUsableEmbedding(null)).toBe(false);
    expect(isUsableEmbedding([0.5, 0.5])).toBe(true);
    expect(MEMORY_VECTOR_MIN_MARGIN).toBe(0.025);
  });
});

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

database('memory vector retrieval (migration 151, real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  beforeAll(async () => { ({ pool, close } = await createTestDatabase()); });
  afterAll(async () => { await close?.(); });
  const principal = (): string => `acct-P4:${randomUUID()}`;
  const stored = async (id: string): Promise<{ embedding: number[] | null; embedding_model: string | null }> =>
    (await pool.query<{ embedding: number[] | null; embedding_model: string | null }>('SELECT embedding, embedding_model FROM agent_memories WHERE id = $1', [id])).rows[0]!;

  it('stores the passage vector with the model name and uses the passage prefix', async () => {
    const embedder = fakeEmbedder({ 'drinks coffee': [1, 0] });
    const repository = new AgentMemoryRepository(pool, { embedder });
    const saved = await repository.save({ principalId: principal(), text: 'drinks coffee' });
    expect(embedder.inputs).toEqual(['passage: drinks coffee']);
    const row = await stored(saved.memory.id);
    expect(row.embedding).toEqual([1, 0]);
    expect(row.embedding_model).toBe('fake-model');
  });

  it('stores NULL when the embedder is not ready, and still saves', async () => {
    const embedder = fakeEmbedder({ 'drinks tea': [1, 0] });
    embedder.ready = false;
    const repository = new AgentMemoryRepository(pool, { embedder });
    const saved = await repository.save({ principalId: principal(), text: 'drinks tea' });
    expect(saved.duplicate).toBe(false);
    expect(await stored(saved.memory.id)).toEqual({ embedding: null, embedding_model: null });
    const throwing = new AgentMemoryRepository(pool, { embedder: { model: 'x', embed: async () => { throw new Error('boom'); } } });
    const second = await throwing.save({ principalId: principal(), text: 'drinks milk' });
    expect((await stored(second.memory.id)).embedding).toBeNull();
  });

  it('keeps the word duplicate check of stage S and writes no row for a duplicate', async () => {
    const repository = new AgentMemoryRepository(pool, { embedder: fakeEmbedder({ 'same text here': [1, 0] }) });
    const p = principal();
    const first = await repository.save({ principalId: p, text: 'same text here' });
    const again = await repository.save({ principalId: p, text: 'same text here' });
    expect(again.duplicate).toBe(true);
    expect(again.memory.id).toBe(first.memory.id);
  });

  /** Five rows whose cosines to the query "margin query" are 0.78, 0.78, 0.80, 0.83 and 0.81 (mean 0.80). No row shares a word with the query. */
  const margin5 = async (p: string): Promise<{ repository: AgentMemoryRepository; plus003: string; plus001: string }> => {
    const embedder = fakeEmbedder({
      'row alpha': withCosine(0.78), 'row beta': withCosine(0.78), 'row gamma': withCosine(0.8), 'row delta': withCosine(0.83), 'row epsilon': withCosine(0.81),
      'margin query': [1, 0],
    });
    const repository = new AgentMemoryRepository(pool, { embedder });
    for (const text of ['row alpha', 'row beta', 'row gamma']) await repository.save({ principalId: p, text, trustScore: 0.5 });
    const plus003 = (await repository.save({ principalId: p, text: 'row delta', trustScore: 0.5 })).memory.id;
    const plus001 = (await repository.save({ principalId: p, text: 'row epsilon', trustScore: 0.5 })).memory.id;
    return { repository, plus003, plus001 };
  };

  it('admits a cosine only at the mean plus 0.025 or more and scores it as cosine times (0.5 + trust)', async () => {
    const p = principal();
    const { repository, plus003 } = await margin5(p);
    const hits = await repository.search({ principalId: p, query: 'margin query' });
    // Mean 0.80: the row at +0.03 is admitted, the row at +0.01 is not, and rows without a word hit and without an admitted cosine are dropped.
    expect(hits.map((hit) => hit.memory.id)).toEqual([plus003]);
    expect(hits[0]!.score).toBeCloseTo(0.83 * (0.5 + 0.5));
  });

  it('admits no row by vector when fewer than 2 rows have a vector', async () => {
    const embedder = fakeEmbedder({ 'lonely row': withCosine(0.99), 'margin query': [1, 0] });
    const repository = new AgentMemoryRepository(pool, { embedder });
    const p = principal();
    await repository.save({ principalId: p, text: 'lonely row' });
    expect(await repository.search({ principalId: p, query: 'margin query' })).toEqual([]);
  });

  it('gives a row with a vector the higher of the vector score and the word score', async () => {
    const embedder = fakeEmbedder({
      'blue sky note': [1, 0], 'plain note': [1, 0], 'other thing': [0, 1], 'sky': withCosine(0.9),
    });
    const repository = new AgentMemoryRepository(pool, { embedder });
    const p = principal();
    const note = await repository.save({ principalId: p, text: 'blue sky note', trustScore: 0.5 });
    const plain = await repository.save({ principalId: p, text: 'plain note', trustScore: 0.5 });
    await repository.save({ principalId: p, text: 'other thing', trustScore: 0.5 });
    // Query "sky": cosines are 0.9, 0.9 and 0.44 (mean 0.75), so the first two rows pass the margin. The first row has a substring hit
    // (word score 1) and cosine 0.9: the higher value is 1. The second has the vector score 0.9. The third row is dropped.
    const hits = await repository.search({ principalId: p, query: 'sky' });
    expect(hits.map((hit) => hit.memory.id)).toEqual([note.memory.id, plain.memory.id]);
    expect(hits[0]!.score).toBeCloseTo(1.0);
    expect(hits[1]!.score).toBeCloseTo(0.9);
    // A word hit still counts for a row that has a vector.
    const word = await repository.search({ principalId: p, query: 'blue sky note' });
    expect(word.map((hit) => hit.memory.id)).toContain(note.memory.id);
  });

  it('takes the margin from the search input, then the constructor option, then 0.025', async () => {
    const p = principal();
    const { repository, plus003, plus001 } = await margin5(p);
    const ids = async (r: AgentMemoryRepository, margin?: number): Promise<string[]> =>
      (await r.search({ principalId: p, query: 'margin query', ...(margin === undefined ? {} : { vectorMinMargin: margin }) })).map((hit) => hit.memory.id);
    expect(await ids(repository)).toEqual([plus003]);
    expect(await ids(repository, 0.005)).toEqual([plus003, plus001]);
    expect(await ids(repository, 0.05)).toEqual([]);
    // The option applies when the input has no margin; the input wins over the option.
    const strict = new AgentMemoryRepository(pool, { embedder: fakeEmbedder({ 'margin query': [1, 0] }), vectorMinMargin: 0.05 });
    expect(await ids(strict)).toEqual([]);
    expect(await ids(strict, 0.005)).toEqual([plus003, plus001]);
  });

  it('scores a row without a vector by word similarity, merges both lists and applies the limit', async () => {
    // A second vector row ("filler row", cosine 0.31) lowers the mean, so the first vector row passes the margin.
    const embedder = fakeEmbedder({ 'vector row': [1, 0], 'filler row': [0, 1], 'coffee notes': withCosine(0.95) });
    const withVectors = new AgentMemoryRepository(pool, { embedder });
    const p = principal();
    const vectorRow = await withVectors.save({ principalId: p, text: 'vector row', trustScore: 0.9 });
    await withVectors.save({ principalId: p, text: 'filler row', trustScore: 0.5 });
    // No embedder: this row has no vector (saved before the model was ready).
    const plain = await new AgentMemoryRepository(pool).save({ principalId: p, text: 'my coffee notes are long', trustScore: 0.5 });
    const second = await new AgentMemoryRepository(pool).save({ principalId: p, text: 'my coffee notes', trustScore: 0.5 });
    const hits = await withVectors.search({ principalId: p, query: 'coffee notes' });
    // The vector row has cosine 0.95 and trust 0.9: score 0.95 * 1.4. The two word rows have a substring hit (relevance 1) and trust 0.5: score 1.0.
    expect(hits.map((hit) => hit.memory.id)).toEqual([vectorRow.memory.id, second.memory.id, plain.memory.id]);
    expect(hits[0]!.score).toBeCloseTo(0.95 * 1.4);
    expect(hits[1]!.score).toBeCloseTo(1.0);
    expect((await withVectors.search({ principalId: p, query: 'coffee notes', limit: 2 })).map((hit) => hit.memory.id)).toEqual([vectorRow.memory.id, second.memory.id]);
  });

  it('uses only the word similarity when the embedder is not ready, and ignores a vector of another model', async () => {
    const embedder = fakeEmbedder({ 'word match target': [1, 0], 'word match': [1, 0] });
    const repository = new AgentMemoryRepository(pool, { embedder });
    const p = principal();
    const saved = await repository.save({ principalId: p, text: 'word match target' });
    embedder.ready = false;
    expect((await repository.search({ principalId: p, query: 'word match' })).map((hit) => hit.memory.id)).toEqual([saved.memory.id]);
    // A row with a vector of another model counts as a row without a vector.
    embedder.ready = true;
    const other = new AgentMemoryRepository(pool, { embedder: fakeEmbedder({ 'word match': [1, 0] }, 'other-model') });
    expect((await other.search({ principalId: p, query: 'word match' })).map((hit) => hit.memory.id)).toEqual([saved.memory.id]);
    expect(await other.search({ principalId: p, query: 'no relation at all' })).toEqual([]);
  });

  it('backfills rows without a vector in batches, stops at the limit and stops when the embedder is not ready', async () => {
    const plain = new AgentMemoryRepository(pool);
    const p = principal();
    const ids: string[] = [];
    for (let n = 1; n <= 5; n += 1) ids.push((await plain.save({ principalId: p, text: `backfill row ${n} 填充` })).memory.id);
    // Rows of earlier tests in this schema have no vector too, and the pass reads the oldest rows first: the fake gives every text a vector.
    const embedder = fakeEmbedder({}, 'fake-model', [1, 0]);
    const repository = new AgentMemoryRepository(pool, { embedder });
    const before = Number((await pool.query<{ count: string }>('SELECT count(*) AS count FROM agent_memories WHERE embedding IS NULL')).rows[0]!.count);
    const first = await repository.backfillEmbeddings({ limit: 2, batchSize: 1 });
    expect(first).toEqual({ embedded: 2, remaining: before - 2, ready: true });
    expect(embedder.inputs.every((input) => input.startsWith('passage: '))).toBe(true);
    embedder.ready = false;
    const stopped = await repository.backfillEmbeddings();
    expect(stopped).toMatchObject({ embedded: 0, ready: false });
    embedder.ready = true;
    const rest = await repository.backfillEmbeddings({ limit: 1000 });
    expect(rest.ready).toBe(true);
    expect(rest.remaining).toBe(0);
    for (const id of ids) expect(await stored(id)).toEqual({ embedding: [1, 0], embedding_model: 'fake-model' });
    // Without an embedder the pass does nothing.
    expect((await plain.backfillEmbeddings()).ready).toBe(false);
  });
});
