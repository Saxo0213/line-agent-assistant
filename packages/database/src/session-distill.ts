import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { memoryPrincipalId } from './agent-memory-actor.js';
import { findSharedAdminChat } from './agent-repository.js';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/** The most Turns (or room jobs) that one distill reads for one principal: the newest ones. Older undistilled ones are marked and not read. */
export const DISTILL_MAX_ITEMS = 40;

/** The prefix of the request id of a distill run. A schedule job needs the prefix `schedule:` (database check). */
const DISTILL_REQUEST_PREFIX = 'schedule:session-distill:';
export const sessionDistillRequestId = (jobId: string): string => `${DISTILL_REQUEST_PREFIX}${jobId}`;

/** True for the request id of a distill run. The schedule run context has nothing to add for such a job. */
export const isSessionDistillRequestId = (requestId: string | null | undefined): boolean =>
  typeof requestId === 'string' && requestId.startsWith(DISTILL_REQUEST_PREFIX);

/**
 * The resident process whose work a distill reads (CliTalkAgent: the buffer of one process holds the turns that this process completed).
 * `chat`: the resident of a direct chat, identity ['line', 'direct', chatId], at this provider and generation. It ran the LINE Turns of that chat
 * and, while the chat is the shared admin chat, the Agent room jobs too (a room job runs on the resident of the shared admin chat).
 * `room`: the resident of the Agent room, identity ['ui'] (the room while it does not share the admin chat): its room jobs.
 * A distill never mixes principals: each principal (`<accountId>:<mid>`) has its own claim and its own run.
 */
export type DistillTarget =
  | { kind: 'chat'; chatId: string; provider: 'codex' | 'claude' | 'agy'; generation: number }
  | { kind: 'room'; provider: 'codex' | 'claude' | 'agy'; generation: number };

/** One Turn or room job for the distill: the texts of the person and the reply of the Agent. No injected block is part of them. */
export interface DistillItem { itemId: string; at: Date; userTexts: string[]; assistantText: string }

export interface DistillClaim {
  /** The memory principal (`<accountId>:<mid>`) that owns the facts of this claim. */
  principalId: string;
  /** The newest items (at most DISTILL_MAX_ITEMS), oldest first. */
  items: DistillItem[];
}

interface Candidate { itemId: string; kind: 'turn' | 'job'; at: Date }

/**
 * Claims the undistilled items of the resident inside the caller's transaction, one claim for each principal. Per principal it takes an advisory
 * lock (the principal is in the lock key), reads the newest DISTILL_MAX_ITEMS and marks every undistilled item of that principal as distilled
 * (conversation_distilled_items), also the older ones that are not read. An item is distilled once; a concurrent claim waits and then finds the
 * items marked. A cancelled or failed job is not an item. The claims come sorted by principal. The result is empty when nothing is undistilled.
 */
export async function claimDistillItems(client: PoolClient, target: DistillTarget): Promise<DistillClaim[]> {
  const shared = await findSharedAdminChat(client);
  const roomPrincipal = shared ? memoryPrincipalId(shared.accountId, shared.adminMid) : null;
  // A room job runs on the resident of the shared admin chat: its Turns resident, not the ['ui'] one, while the room shares that chat.
  const includeRoom = target.kind === 'room' ? roomPrincipal !== null : shared !== null && target.chatId === shared.adminMid;
  const turnAccounts = target.kind === 'chat' ? (await client.query<{ account_id: string }>(
    `SELECT DISTINCT s.account_id
       FROM conversation_turns t JOIN conversation_sessions s ON s.session_id = t.session_id
      WHERE s.chat_id = $1 AND ${turnIsCompleted('$2', '$3')} AND NOT EXISTS (SELECT 1 FROM conversation_distilled_items d WHERE d.item_id = t.turn_id)`,
    [target.chatId, target.provider, target.generation])).rows.map((row) => row.account_id) : [];
  const principals = new Map<string, string | null>();
  if (target.kind === 'chat') for (const accountId of turnAccounts) principals.set(memoryPrincipalId(accountId, target.chatId), accountId);
  if (includeRoom && roomPrincipal !== null && (await roomCandidates(client, target)).length > 0 && !principals.has(roomPrincipal)) principals.set(roomPrincipal, null);

  const claims: DistillClaim[] = [];
  for (const [principalId, accountId] of [...principals].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`distill:${principalId}:${target.provider}:${target.generation}`]);
    const candidates: Candidate[] = [];
    if (target.kind === 'chat' && accountId !== null) candidates.push(...await turnCandidates(client, target, accountId));
    if (includeRoom && principalId === roomPrincipal) candidates.push(...await roomCandidates(client, target));
    if (candidates.length === 0) continue;
    candidates.sort((a, b) => a.at.getTime() - b.at.getTime() || (a.itemId < b.itemId ? -1 : 1));
    // Every candidate is marked, also the ones older than the newest DISTILL_MAX_ITEMS: they are not read and not read later.
    for (const candidate of candidates) {
      await client.query('INSERT INTO conversation_distilled_items (item_id, kind) VALUES ($1, $2) ON CONFLICT DO NOTHING', [candidate.itemId, candidate.kind]);
    }
    const items: DistillItem[] = [];
    for (const candidate of candidates.slice(-DISTILL_MAX_ITEMS)) {
      items.push(candidate.kind === 'turn' ? await readTurnItem(client, candidate.itemId, candidate.at, target) : await readJobItem(client, candidate.itemId, candidate.at));
    }
    claims.push({ principalId, items });
  }
  return claims;
}

/** The SQL condition: the Turn has a completed job of this provider and generation (a cancelled or failed job is not a completed item). */
const turnIsCompleted = (provider: string, generation: string): string =>
  `EXISTS (SELECT 1 FROM agent_jobs j WHERE j.turn_id = t.turn_id AND j.status = 'completed' AND j.folded_into IS NULL
     AND j.source_type = 'line' AND j.provider = ${provider} AND j.generation = ${generation})`;

async function turnCandidates(client: Queryable, target: { chatId: string; provider: string; generation: number }, accountId: string): Promise<Candidate[]> {
  const rows = (await client.query<{ turn_id: string; created_at: Date }>(
    `SELECT t.turn_id, t.created_at
       FROM conversation_turns t JOIN conversation_sessions s ON s.session_id = t.session_id
      WHERE s.chat_id = $1 AND s.account_id = $4 AND ${turnIsCompleted('$2', '$3')}
        AND NOT EXISTS (SELECT 1 FROM conversation_distilled_items d WHERE d.item_id = t.turn_id)
      ORDER BY t.created_at, t.turn_id`, [target.chatId, target.provider, target.generation, accountId])).rows;
  return rows.map((row) => ({ itemId: row.turn_id, kind: 'turn' as const, at: row.created_at }));
}

async function roomCandidates(client: Queryable, target: { provider: string; generation: number }): Promise<Candidate[]> {
  const rows = (await client.query<{ job_id: string; created_at: Date }>(
    `SELECT j.job_id, j.created_at FROM agent_jobs j JOIN agent_outputs o ON o.job_id = j.job_id
      WHERE j.source_type = 'ui' AND j.status = 'completed' AND j.folded_into IS NULL AND j.provider = $1 AND j.generation = $2
        AND NOT EXISTS (SELECT 1 FROM conversation_distilled_items d WHERE d.item_id = j.job_id)
      ORDER BY j.created_at, j.job_id`, [target.provider, target.generation])).rows;
  return rows.map((row) => ({ itemId: row.job_id, kind: 'job' as const, at: row.created_at }));
}

async function readTurnItem(client: Queryable, turnId: string, at: Date, target: { provider: 'codex' | 'claude' | 'agy'; generation: number }): Promise<DistillItem> {
  const messages = (await client.query<{ kind: string; text_content: string | null }>(
    `SELECT m.kind, m.text_content FROM conversation_messages cm
       JOIN messages m ON m.account_id = cm.account_id AND m.message_id = cm.message_id
      WHERE cm.turn_id = $1 ORDER BY cm.occurred_at, cm.message_id`, [turnId])).rows;
  const replies = (await client.query<{ final_text: string }>(
    `SELECT o.final_text FROM agent_jobs j JOIN agent_outputs o ON o.job_id = j.job_id
      WHERE j.turn_id = $1 AND j.status = 'completed' AND j.folded_into IS NULL AND j.provider = $2 AND j.generation = $3
      ORDER BY j.created_at, j.queue_position`, [turnId, target.provider, target.generation])).rows;
  return { itemId: turnId, at, userTexts: messages.flatMap((message) => message.kind === 'text' && message.text_content ? [message.text_content] : []),
    assistantText: replies.map((reply) => reply.final_text).join('\n') };
}

async function readJobItem(client: Queryable, jobId: string, at: Date): Promise<DistillItem> {
  const row = (await client.query<{ prompt: string; final_text: string }>(
    'SELECT j.prompt, o.final_text FROM agent_jobs j JOIN agent_outputs o ON o.job_id = j.job_id WHERE j.job_id = $1', [jobId])).rows[0];
  return { itemId: jobId, at, userTexts: row?.prompt ? [row.prompt] : [], assistantText: row?.final_text ?? '' };
}

/**
 * Makes the distill run inside the caller's transaction (the transaction that claimed the items): a schedule-queue job with the prompt, and the
 * row that holds the principal and the scope. Returns the job id.
 */
export async function createDistillRun(client: PoolClient, input: { provider: 'codex' | 'claude' | 'agy'; workspacePath: string; prompt: string; principalId: string; scope: string }): Promise<string> {
  const jobId = randomUUID();
  await client.query(
    `INSERT INTO agent_jobs (job_id, provider, source_type, source_request_id, prompt, workspace_path, generation)
     VALUES ($1, $2, 'schedule', $3, $4, $5, 0)`, [jobId, input.provider, sessionDistillRequestId(jobId), input.prompt, input.workspacePath]);
  await client.query('INSERT INTO conversation_distill_runs (job_id, principal_id, scope) VALUES ($1, $2, $3)', [jobId, input.principalId, input.scope]);
  return jobId;
}

/**
 * Takes the end of a distill run once: sets handled_at and returns the principal and the scope, or null when the job is not a distill run or
 * its end was handled already. The caller saves the facts (or audits the failure) after a non-null result and never retries.
 */
export async function claimDistillRunEnd(db: Queryable, jobId: string): Promise<{ principalId: string; scope: string } | null> {
  const row = (await db.query<{ principal_id: string; scope: string }>(
    'UPDATE conversation_distill_runs SET handled_at = now() WHERE job_id = $1 AND handled_at IS NULL RETURNING principal_id, scope', [jobId])).rows[0];
  return row ? { principalId: row.principal_id, scope: row.scope } : null;
}
