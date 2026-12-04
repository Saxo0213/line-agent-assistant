import { randomUUID } from 'node:crypto';
import {
  AGENT_MEMORY_LIMITS, CHECKPOINT_SESSION_TOOL_NAME, ManageSkillInputSchema, RATE_MEMORY_TOOL_NAME, RateMemoryInputSchema, SAVE_MEMORY_TOOL_NAME, SEARCH_MEMORY_TOOL_NAME,
  SEARCH_SKILLS_TOOL_NAME, SET_SESSION_STATE_TOOL_NAME, SaveMemoryInputSchema, SearchMemoryInputSchema, SearchSkillsInputSchema,
  SetSessionStateInputSchema, MANAGE_SKILL_TOOL_NAME,
  type AgentMemoryErrorCode, type AgentMemoryToolName, type DialogueStateFields,
} from '@line-agent/contracts';
import type { Pool, PoolClient } from 'pg';
import type { AgentMemoryActor } from './agent-memory-actor.js';
import { AgentMemoryRepository, type AgentMemory } from './agent-memory-repository.js';
import { AgentSkillError, AgentSkillRepository, type AgentSkill } from './agent-skill-repository.js';
import { DialogueStateRepository, type DialogueStateUpdate } from './dialogue-state-repository.js';
import { sanitizeLine } from './injection-screen.js';
import type { MemoryEmbedder } from './memory-embedding.js';
import { MEMORY_DUPLICATE_THRESHOLD } from './text-similarity.js';

export type AgentMemoryToolResult = { data: Record<string, unknown> } | { error: { code: AgentMemoryErrorCode; message: string } };

export interface AgentMemoryToolOptions {
  /** The Dice threshold of the duplicate check of save_memory. Default MEMORY_DUPLICATE_THRESHOLD. */
  duplicateThreshold?: number;
  /** The local embedder of the app. Without it, the memory tools use the word similarity only. */
  embedder?: MemoryEmbedder;
  /** The cosine margin of search_memory. Absent: the code default (MEMORY_VECTOR_MIN_MARGIN). */
  vectorMinMargin?: number;
}

const fail = (code: AgentMemoryErrorCode, message: string): { error: { code: AgentMemoryErrorCode; message: string } } => ({ error: { code, message } });

/**
 * The text of a memory or skill as the Agent reads it back. Each line goes through the injection screen: a line with a strong pattern
 * shows BLOCKED_LINE, a weak pattern is neutralized in place. Line breaks stay (skill content has steps on separate lines).
 */
const safeText = (text: string): string => text.split('\n').map((line) => (line.trim() === '' ? line : sanitizeLine(line))).join('\n');

const memoryView = (memory: AgentMemory) => ({
  id: memory.id, scope: safeText(memory.scope), text: safeText(memory.text), tags: memory.tags.map(safeText), source: memory.source,
  trustScore: Number(memory.trustScore.toFixed(2)), helpfulCount: memory.helpfulCount,
});

const skillIndexView = (skill: AgentSkill) => ({
  name: skill.name, description: safeText(skill.description), state: skill.state, pinned: skill.pinned, seed: skill.ownerPrincipalId === null,
});
const skillFullView = (skill: AgentSkill) => ({ ...skillIndexView(skill), content: safeText(skill.content) });

/** Writes one event of the Session and records its type in `written`. The payload holds field names and counts only: no text and no MID. */
async function appendEvent(client: PoolClient, sessionId: string, type: string, jobId: string | null, payload: Record<string, unknown>, written: string[]): Promise<void> {
  written.push(type);
  await client.query(
    // clock_timestamp() keeps the order of the events of one transaction.
    `INSERT INTO conversation_events (session_id, type, payload, idempotency_key, job_id, created_at)
     VALUES ($1, $2, $3, $4, $5, clock_timestamp()) ON CONFLICT (idempotency_key) DO NOTHING`,
    [sessionId, type, JSON.stringify(payload), `${type}:${jobId ?? 'none'}:${randomUUID()}`, jobId]);
}

/** The actor name of the events that the Turn review of the app writes. */
export const TURN_REVIEW_ACTOR = 'system:turn-review' as const;

/**
 * Applies fields to the Dialogue State of a Session and writes the events of the change, in one transaction: CONTEXT_UPDATED (field names),
 * TOPIC_CHANGED and INTENT_CHANGED. A call that changes nothing writes no event. The payload holds field names only: no text and no MID.
 * DialogueStateTooLargeError (interactionState) rolls the transaction back and is thrown to the caller.
 */
export async function writeDialogueStateWithEvents(
  pool: Pool, input: { sessionId: string; jobId: string | null; actor: string; fields: DialogueStateFields },
): Promise<{ update: DialogueStateUpdate; events: string[] }> {
  const client = await pool.connect();
  const events: string[] = [];
  try {
    await client.query('BEGIN');
    const update = await new DialogueStateRepository(client).update(input.sessionId, input.fields);
    if (update.changed.length > 0) {
      await appendEvent(client, input.sessionId, 'CONTEXT_UPDATED', input.jobId, { fields: update.changed, actor: input.actor }, events);
      if (update.topicChanged) await appendEvent(client, input.sessionId, 'TOPIC_CHANGED', input.jobId, { actor: input.actor }, events);
      if (update.intentChanged) await appendEvent(client, input.sessionId, 'INTENT_CHANGED', input.jobId, { actor: input.actor }, events);
    }
    await client.query('COMMIT');
    return { update, events };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

/** The Session of the job: the Session of its Turn. Null for a job without a Turn. */
export async function sessionOfTurn(client: Pick<PoolClient, 'query'>, turnId: string | null): Promise<string | null> {
  if (turnId === null) return null;
  const row = (await client.query<{ session_id: string }>('SELECT session_id FROM conversation_turns WHERE turn_id = $1', [turnId])).rows[0];
  return row?.session_id ?? null;
}

/**
 * Runs one memory, skill or Session tool for the actor, inside the transaction of the client. The actor was checked by the MCP gate.
 * Returns the result and the types of the events that the call wrote (no text, no MID), so that the app can write one `[conv]` log line for each.
 * An invalid input or a refusal returns an error with the real code; the transaction stays valid. Events go to conversation_events when the
 * Session of the job is known.
 */
export async function runAgentMemoryTool(
  client: PoolClient, actor: AgentMemoryActor, toolName: AgentMemoryToolName, rawArguments: Record<string, unknown>, options: AgentMemoryToolOptions = {},
): Promise<{ result: AgentMemoryToolResult; events: string[] }> {
  const events: string[] = [];
  const result = await runTool(client, actor, toolName, rawArguments, options, events);
  return { result, events };
}

async function runTool(
  client: PoolClient, actor: AgentMemoryActor, toolName: AgentMemoryToolName, rawArguments: Record<string, unknown>, options: AgentMemoryToolOptions, events: string[],
): Promise<AgentMemoryToolResult> {
  const invalid = (error: { issues: ReadonlyArray<{ message: string }> }) => fail('invalid_argument', error.issues[0]?.message ?? 'Invalid arguments.');
  const memories = new AgentMemoryRepository(client, {
    ...(options.embedder ? { embedder: options.embedder } : {}),
    ...(options.vectorMinMargin === undefined ? {} : { vectorMinMargin: options.vectorMinMargin }),
  });
  const skills = new AgentSkillRepository(client);
  const principalId = actor.principalId;

  // checkpoint_session sets a flag on the live resident: the app does it (McpService), never this function.
  if (toolName === CHECKPOINT_SESSION_TOOL_NAME) return fail('not_permitted', 'checkpoint_session is handled by the app.');

  if (toolName === SAVE_MEMORY_TOOL_NAME) {
    const parsed = SaveMemoryInputSchema.safeParse(rawArguments);
    if (!parsed.success) return invalid(parsed.error);
    const saved = await memories.save({ principalId, text: parsed.data.text, tags: parsed.data.tags,
      ...(parsed.data.scope === undefined ? {} : { scope: parsed.data.scope }), duplicateThreshold: options.duplicateThreshold ?? MEMORY_DUPLICATE_THRESHOLD });
    if (!saved.duplicate) {
      const sessionId = await sessionOfTurn(client, actor.turnId);
      if (sessionId) await appendEvent(client, sessionId, 'MEMORY_SAVED', actor.jobId, { memoryId: saved.memory.id }, events);
    }
    return { data: { toolName, saved: !saved.duplicate, duplicate: saved.duplicate, memory: memoryView(saved.memory) } };
  }

  if (toolName === SEARCH_MEMORY_TOOL_NAME) {
    const parsed = SearchMemoryInputSchema.safeParse(rawArguments);
    if (!parsed.success) return invalid(parsed.error);
    const hits = await memories.search({ principalId, query: parsed.data.query, limit: parsed.data.limit ?? AGENT_MEMORY_LIMITS.defaultSearchLimit });
    return { data: { toolName, memories: hits.map((hit) => ({ ...memoryView(hit.memory), score: Number(hit.score.toFixed(3)) })) } };
  }

  if (toolName === RATE_MEMORY_TOOL_NAME) {
    const parsed = RateMemoryInputSchema.safeParse(rawArguments);
    if (!parsed.success) return invalid(parsed.error);
    const rated = await memories.rate({ principalId, id: parsed.data.id, helpful: parsed.data.helpful });
    return rated ? { data: { toolName, memory: memoryView(rated) } } : fail('not_found', 'The person has no memory with this id.');
  }

  if (toolName === MANAGE_SKILL_TOOL_NAME) {
    const parsed = ManageSkillInputSchema.safeParse(rawArguments);
    if (!parsed.success) return invalid(parsed.error);
    const input = parsed.data;
    // A failed insert (duplicate name) would abort the transaction of the gate. The savepoint keeps it valid.
    await client.query('SAVEPOINT manage_skill');
    try {
      let result: Record<string, unknown>;
      let eventAction: string | null = null;
      switch (input.action) {
        case 'list': {
          const rows = await skills.list({ ownerPrincipalId: principalId, includeArchived: true, ...(input.name === undefined ? {} : { name: input.name }) });
          if (input.name !== undefined) await skills.markUsed(principalId, rows.filter((row) => row.state !== 'archived').map((row) => row.id));
          result = { skills: rows.map((row) => (input.name === undefined ? skillIndexView(row) : skillFullView(row))) };
          break;
        }
        case 'create': {
          const created = await skills.create({ ownerPrincipalId: principalId, name: input.name!, description: input.description!, content: input.content!, createdBy: 'agent' });
          result = { skill: skillIndexView(created) };
          eventAction = 'create';
          break;
        }
        case 'update': {
          const updated = await skills.update({ ownerPrincipalId: principalId, name: input.name!,
            ...(input.description === undefined ? {} : { description: input.description }), ...(input.content === undefined ? {} : { content: input.content }) });
          result = { skill: skillIndexView(updated) };
          eventAction = 'update';
          break;
        }
        case 'remove': {
          if (!(await skills.remove({ ownerPrincipalId: principalId, name: input.name! }))) {
            await client.query('RELEASE SAVEPOINT manage_skill');
            return fail('not_found', 'The person has no skill with this name.');
          }
          result = { removed: input.name };
          eventAction = 'remove';
          break;
        }
        case 'pin':
        case 'unpin': {
          result = { skill: skillIndexView(await skills.setPinned({ ownerPrincipalId: principalId, name: input.name!, pinned: input.action === 'pin' })) };
          eventAction = input.action;
          break;
        }
        case 'archive': {
          result = { skill: skillIndexView(await skills.archive({ ownerPrincipalId: principalId, name: input.name! })) };
          eventAction = 'archive';
          break;
        }
        case 'restore': {
          result = { skill: skillIndexView(await skills.restore({ ownerPrincipalId: principalId, name: input.name! })) };
          eventAction = 'restore';
          break;
        }
      }
      if (eventAction !== null) {
        const sessionId = await sessionOfTurn(client, actor.turnId);
        if (sessionId) await appendEvent(client, sessionId, 'SKILL_SAVED', actor.jobId, { action: eventAction }, events);
      }
      await client.query('RELEASE SAVEPOINT manage_skill');
      return { data: { toolName, action: input.action, ...result } };
    } catch (error) {
      if (error instanceof AgentSkillError) {
        await client.query('ROLLBACK TO SAVEPOINT manage_skill');
        return fail(error.code === 'pinned' ? 'archive_refused' : error.code === 'invalid' ? 'invalid_argument' : error.code, error.message);
      }
      throw error;
    }
  }

  if (toolName === SEARCH_SKILLS_TOOL_NAME) {
    const parsed = SearchSkillsInputSchema.safeParse(rawArguments);
    if (!parsed.success) return invalid(parsed.error);
    const hits = await skills.search({ ownerPrincipalId: principalId, query: parsed.data.query, limit: parsed.data.limit ?? AGENT_MEMORY_LIMITS.defaultSearchLimit });
    await skills.markUsed(principalId, hits.map((hit) => hit.skill.id));
    return { data: { toolName, skills: hits.map((hit) => ({ ...skillFullView(hit.skill), score: Number(hit.score.toFixed(3)) })) } };
  }

  // The Session tool needs the Session of the job.
  const sessionId = await sessionOfTurn(client, actor.turnId);
  if (sessionId === null) return fail('no_session', 'This job has no conversation session.');

  // set_session_state: the only value is suspended.
  const parsed = SetSessionStateInputSchema.safeParse(rawArguments);
  if (!parsed.success) return invalid(parsed.error);
  // The tool does not change the Session state. It sets a request; the end-of-turn code reads it with consumeSuspendRequest.
  const moved = await client.query(
    `UPDATE conversation_sessions SET suspend_requested = true
      WHERE session_id = $1 AND closed_at IS NULL AND state IN ('processing', 'responding')`, [sessionId]);
  if ((moved.rowCount ?? 0) === 0) return fail('conflict', 'The session is not in a state that can be suspended.');
  // The event SESSION_PAUSED is written at the end of the Turn, when the state becomes suspended (ConversationService.nextStateInLock).
  return { data: { toolName: SET_SESSION_STATE_TOOL_NAME, state: 'suspended', requested: true } };
}
