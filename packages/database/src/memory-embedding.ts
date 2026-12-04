/**
 * Vector retrieval of memory (step P4). Pure helpers and the embedder contract. No database, no model.
 * The real embedder (model multilingual-e5-small) lives in the desktop main process. The repository only sees this interface.
 */

/** The model whose vectors the app stores. A vector of another model name is ignored by search. */
export const MEMORY_EMBEDDING_MODEL = 'intfloat/multilingual-e5-small';
/** The vector length of that model. */
export const MEMORY_EMBEDDING_DIMENSIONS = 384;
/**
 * How far the cosine of a row must be above the mean cosine of all rows with a vector in one search, so that the row uses its cosine.
 * This model gives 0.83 to 0.93 to unrelated pairs, so a fixed cosine threshold does not separate related rows.
 */
export const MEMORY_VECTOR_MIN_MARGIN = 0.025;
/** The model expects these prefixes: "passage: " for stored text and "query: " for a search text. */
export const E5_PASSAGE_PREFIX = 'passage: ';
export const E5_QUERY_PREFIX = 'query: ';

/**
 * Turns a text into a unit-length vector on the local machine.
 * embed gets the full input, prefix included. It returns null when the model is not ready (not downloaded, still loading, or failed).
 * It never sends the text to an outside service.
 */
export interface MemoryEmbedder {
  /** The model name. The repository stores it in embedding_model and compares it at search time. */
  readonly model: string;
  embed(input: string): Promise<readonly number[] | null>;
}

/** A vector is usable when it is not empty and every number is finite. */
export function isUsableEmbedding(vector: readonly number[] | null | undefined): vector is readonly number[] {
  return Array.isArray(vector) && vector.length > 0 && vector.every((value) => Number.isFinite(value));
}

/** Cosine of two vectors. Zero when the lengths differ or a vector has no length. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index]! * b[index]!;
    normA += a[index]! * a[index]!;
    normB += b[index]! * b[index]!;
  }
  return normA === 0 || normB === 0 ? 0 : dot / (Math.sqrt(normA) * Math.sqrt(normB));
}
