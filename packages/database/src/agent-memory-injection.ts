import type { Pool, PoolClient } from 'pg';
import { resolveAgentMemoryActor } from './agent-memory-actor.js';
import { MEMORY_INJECT_BUDGET, buildDialogueStateBlock, buildMemoryContext, buildSkillIndex } from './agent-memory-prompts.js';
import { AgentMemoryRepository, type VectorMinMargin } from './agent-memory-repository.js';
import { AgentSkillRepository } from './agent-skill-repository.js';
import { DialogueStateRepository } from './dialogue-state-repository.js';
import type { MemoryEmbedder } from './memory-embedding.js';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/** The longest search text. A Turn of many messages gives a long text; the search uses the NEWEST characters of it (the end). */
const QUERY_TEXT_LIMIT = 2000;

/**
 * The blocks of memory, skill index and Dialogue State for one Agent run. The text goes into the user message, never into the system prompt.
 * - The principal comes from the job row (resolveAgentMemoryActor). A job without a principal gets an empty string.
 * - The memory search text is the text of the Turn of the job. A job without a Turn uses the job prompt.
 * - The Dialogue State is the state of the Session of the Turn. A job without a Turn has no Dialogue State.
 * - Each text goes through the injection screen (the builders in agent-memory-prompts.ts do it).
 * Call this for every run, so that a continuation, a failover and a rebuild of the prompt get fresh blocks.
 * The result starts with a blank line, or is an empty string.
 */
export async function buildMemoryInjection(db: Queryable, jobId: string, options: { embedder?: MemoryEmbedder; vectorMinMargin?: VectorMinMargin } = {}): Promise<string> {
  const actor = await resolveAgentMemoryActor(db, jobId);
  if (!actor) return '';
  const job = (await db.query<{ prompt: string; turn_id: string | null }>('SELECT prompt, turn_id FROM agent_jobs WHERE job_id = $1', [jobId])).rows[0];
  if (!job) return '';

  let queryText = job.prompt;
  let sessionId: string | null = null;
  if (job.turn_id) {
    const messages = (await db.query<{ text_content: string | null }>(
      `SELECT m.text_content FROM conversation_messages cm
         JOIN messages m ON m.account_id = cm.account_id AND m.message_id = cm.message_id
        WHERE cm.turn_id = $1 ORDER BY cm.occurred_at, cm.message_id`, [job.turn_id])).rows;
    queryText = messages.map((message) => message.text_content ?? '').filter((text) => text.trim() !== '').join('\n');
    sessionId = (await db.query<{ session_id: string }>('SELECT session_id FROM conversation_turns WHERE turn_id = $1', [job.turn_id])).rows[0]?.session_id ?? null;
  }
  // Keep the last characters: the newest messages of the Turn are the end of the text.
  const queryChars = Array.from(queryText);
  if (queryChars.length > QUERY_TEXT_LIMIT) queryText = queryChars.slice(-QUERY_TEXT_LIMIT).join('');

  const blocks: string[] = [];
  const memories = new AgentMemoryRepository(db, {
    ...(options.embedder ? { embedder: options.embedder } : {}),
    ...(options.vectorMinMargin ? { vectorMinMargin: options.vectorMinMargin } : {}),
  });
  if (queryText.trim() !== '') {
    const hits = await memories.search({ principalId: actor.principalId, query: queryText, limit: MEMORY_INJECT_BUDGET.topN }, db);
    const block = buildMemoryContext(hits.map((hit) => ({ id: hit.memory.id, text: hit.memory.text })));
    if (block) {
      blocks.push(block);
      // Count a retrieval only for the lines that the character budget kept.
      await memories.markRetrieved(actor.principalId, hits.map((hit) => hit.memory.id).filter((id) => block.includes(`[${id}] `)), db);
    }
  }
  const skillBlock = buildSkillIndex((await new AgentSkillRepository(db).listActive(actor.principalId, db)).map((skill) => ({ name: skill.name, description: skill.description })));
  if (skillBlock) blocks.push(skillBlock);
  if (sessionId) {
    const stateBlock = buildDialogueStateBlock(await new DialogueStateRepository(db).get(sessionId, db));
    if (stateBlock) blocks.push(stateBlock);
  }
  return blocks.length === 0 ? '' : `\n\n${blocks.join('\n\n')}`;
}
