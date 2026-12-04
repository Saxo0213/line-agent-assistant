/**
 * Text similarity of memory and skill text. Pure functions, no database.
 * The database locale is C, so pg_trgm is not used. The app does the work: it splits the text into tokens and compares the token sets
 * with the Dice coefficient.
 * Tokens: each run of CJK characters gives its bigrams (a run of one character gives that character); each run of Latin letters or
 * digits gives one lower-case word.
 */

/** Default of the duplicate threshold of memory (CliTalkAgent starts at 0.9 with trigrams). One place for the value. */
export const MEMORY_DUPLICATE_THRESHOLD = 0.9;

/** The lowest relevance that a search keeps. A substring hit has relevance 1. */
export const SEARCH_MIN_RELEVANCE = 0.1;

const CJK = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Bopomofo}]';
const CJK_RUN = new RegExp(`${CJK}+|(?:(?!${CJK})[\\p{L}\\p{N}])+`, 'gu');
const CJK_CHARACTER = new RegExp(`^${CJK}`, 'u');

/** The token set of a text. */
export function similarityTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const run of text.toLowerCase().normalize('NFKC').match(CJK_RUN) ?? []) {
    if (!CJK_CHARACTER.test(run)) { tokens.add(run); continue; }
    const characters = [...run];
    if (characters.length === 1) { tokens.add(characters[0]!); continue; }
    for (let index = 0; index < characters.length - 1; index += 1) tokens.add(characters[index]! + characters[index + 1]!);
  }
  return tokens;
}

/** Dice coefficient of two token sets: 2 * |A and B| / (|A| + |B|). Zero when a set is empty. */
export function diceOfTokens(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return (2 * shared) / (a.size + b.size);
}

/** Dice coefficient of two texts, from 0 to 1. Two texts that are equal after case and width folding give 1. */
export function diceSimilarity(a: string, b: string): number {
  const tokensA = similarityTokens(a);
  const tokensB = similarityTokens(b);
  if (tokensA.size === 0 && tokensB.size === 0) return a.trim().toLowerCase().normalize('NFKC') === b.trim().toLowerCase().normalize('NFKC') && a.trim() !== '' ? 1 : 0;
  return diceOfTokens(tokensA, tokensB);
}

/** Relevance of a text to a query: 1 when the text contains the query, else the Dice coefficient. Zero below SEARCH_MIN_RELEVANCE. */
export function queryRelevance(query: string, haystack: string): number {
  const folded = query.trim().toLowerCase().normalize('NFKC');
  if (folded === '') return 0;
  if (haystack.toLowerCase().normalize('NFKC').includes(folded)) return 1;
  const score = diceSimilarity(query, haystack);
  return score >= SEARCH_MIN_RELEVANCE ? score : 0;
}

/** Search score: relevance weighted by trust. Trust 0 gives weight 0.5, trust 1 gives weight 1.5 (as CliTalkAgent). */
export const trustWeightedScore = (relevance: number, trust: number): number => relevance * (0.5 + trust);
