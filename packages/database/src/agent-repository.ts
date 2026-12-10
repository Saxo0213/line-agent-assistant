import { randomUUID } from 'node:crypto';
import { AGENT_ROOM_KEY, AGENT_SCHEDULE_QUEUE_KEY, AGENT_TASK_QUEUE_KEY, AGENT_WORKER_LIMITS, AGENT_WORKER_QUEUE_KEY, AgentProviderSchema, isAgentScheduleQueueKey, isAgentTaskQueueKey, isAgentWorkerQueueKey, type AgentEvent, type AgentStoredAttachment, type AgentCliProvider, type AgentProvider, type AgentRoomKey, type AgentScheduleQueueKey, type AgentTaskQueueKey, type AgentWorkerQueueKey, type AgentRunRequest, type ReplyConversationKey, type ResumeSessionValidationResult } from '@line-agent/contracts';
import type { Pool, PoolClient } from 'pg';
import { currentRoleAccountSql, toAccountRefs } from './account-ref.js';
import { buildMemoryInjection } from './agent-memory-injection.js';
import type { MemoryEmbedder } from './memory-embedding.js';
import { AgentMemoryRepository, type VectorMinMargin } from './agent-memory-repository.js';
import { agentSessionParams,agentSessionWhere, chatQueueLockKey, compareProviderLockOrder, ensureAgentSessionRow, lockAgentSession, PROVIDER_LOCK_ORDER, providerLockOrderSql } from './agent-sessions.js';
import { insertCommandRecord, readCommandRecord } from './command-scopes.js';
import { lockAndCheckAgentAuthorization } from './agent-authorization.js';
import { resolveThreadParentChatId } from './agent-permissions.js';
import { attachmentChainTail, failoverWaiting, listSettledAttachmentWaits, markAttachmentWaitsHandled, moveAttachmentWaits, registerAttachmentWaits, type SettledAttachmentWait } from './agent-attachment-waits.js';
import { routeKeyFor } from './pending-turn-repository.js';
import { AgentWorkerRepository } from './agent-worker-repository.js';

/**
 * A queue key: one LINE chat, the shared Agent room, or the scheduled-run queue. The room is operator-owned and has no LINE
 * account, so UI jobs and UI sessions are stored with NULL account/chat columns (migration 040); schedule jobs are stored the
 * same way with source_type 'schedule' (migration 072) and are told apart by their source type, never by the NULL columns.
 */
export type AgentQueueKey = ReplyConversationKey | AgentRoomKey | AgentScheduleQueueKey | AgentTaskQueueKey | AgentWorkerQueueKey;

/** A provider session key. Scheduled runs never have one: every run starts a new provider session. */
export type SessionKey = (ReplyConversationKey | AgentRoomKey) & {
  provider: AgentProvider;
  sourceType?: 'line' | 'ui';
};

/** The provider session of a LINE chat named without an account (a resident process knows its chat, not an account). */
export interface LineChatSessionKey {
  chatType: string;
  chatId: string;
  provider: AgentProvider;
  sourceType?: 'line';
}

/** One turn of a transcript: the user's prompt or the Agent's final text. */
export interface TranscriptEvent { role: 'user' | 'assistant'; text: string }
const TRANSCRIPT_JOB_LIMIT = 24;
export type AgentJobSourceType = 'line' | 'ui' | 'schedule' | 'task' | 'worker';

/** The job source a queue key addresses; every key-scoped job query filters on it so the room, the schedule queue, the task queue and the worker queue never mix. */
/** The stored chat_type column of a key: the chatType 'schedule', 'task' and 'worker' of the account-less keys is virtual (rows store NULL). */
const keyChatType = (key: { chatType: string | null }): string | null => key.chatType === 'schedule' || key.chatType === 'task' || key.chatType === 'worker' ? null : key.chatType;

export const queueKeySourceType = (key: { accountId: string | null; chatType?: string | null }): AgentJobSourceType =>
  key.accountId !== null ? 'line' : isAgentScheduleQueueKey(key) ? 'schedule' : isAgentTaskQueueKey(key) ? 'task' : isAgentWorkerQueueKey(key) ? 'worker' : 'ui';

export type SessionBinding = SessionKey & {
  workspacePath: string;
  externalSessionId: string;
  generation: number;
};

interface AgentJobBase {
  jobId: string;
  provider: AgentProvider;
  prompt: string;
  workspacePath: string;
  generation: number;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  sourceMessageId: string | null;
  sourceRequestId: string | null;
  creationEpoch: number | null;
  /** Files attached in the Agent room (UI jobs only; LINE jobs are always empty by CHECK). Absent when none. */
  attachments?: AgentStoredAttachment[];
  /** The task of a task job; null for every other source type (migration 126 CHECK). */
  taskId?: string | null;
  /** The conversation Turn that this job answers (migration 149). Null for a job that was not made from a Turn. */
  turnId?: string | null;
  /** The job that this job continues (continuation, follow-up turn). Null for an original job. */
  retryOfJobId?: string | null;
  /** True for a group free-mode job (agent_jobs.free_mode). Absent otherwise. */
  freeMode?: boolean;
  /** True when the provider came from a one-off `/agent <provider> <text>` prefix (agent_jobs.provider_pinned). Absent otherwise. */
  providerPinned?: boolean;
}
export type AgentJob = AgentJobBase & ({ sourceType: 'line' } & ReplyConversationKey | { sourceType: 'ui' } & AgentRoomKey | { sourceType: 'schedule' } & AgentScheduleQueueKey | { sourceType: 'task' } & AgentTaskQueueKey | { sourceType: 'worker' } & AgentWorkerQueueKey);

export type AgentJobStatusProjection = {
  jobId: string;
  sourceMessageId: string | null;
  status: AgentJob['status'];
  revision: string;
  /** True for a group free-mode job (agent_jobs.free_mode). Absent otherwise. */
  freeMode?: boolean;
} & ({ sourceType: 'line' } & ReplyConversationKey | { sourceType: 'ui' } & AgentRoomKey | { sourceType: 'schedule' } & AgentScheduleQueueKey | { sourceType: 'task' } & AgentTaskQueueKey | { sourceType: 'worker' } & AgentWorkerQueueKey);

interface JobRow {
  job_id: string; account_id: string | null; chat_type: ReplyConversationKey['chatType'] | null; chat_id: string | null;
  provider: AgentProvider; prompt: string; workspace_path: string; generation: number;
  status: AgentJob['status']; source_type: AgentJobSourceType; source_message_id: string | null;
  source_request_id: string | null; creation_epoch: string | null; attachments?: AgentStoredAttachment[] | null; task_id?: string | null;
  turn_id?: string | null; retry_of_job_id?: string | null; free_mode?: boolean; provider_pinned?: boolean;
}

interface StatusProjectionRow {
  job_id: string; account_id: string | null; chat_type: ReplyConversationKey['chatType'] | null; chat_id: string | null;
  source_type: AgentJobSourceType; source_message_id: string | null; status: AgentJob['status']; revision: string; free_mode?: boolean;
}

/** The job's owner key: the chat for LINE jobs, the shared room for UI jobs (migration 040 CHECK keeps these in step). */
function jobOwner(row: { source_type: AgentJobSourceType; account_id: string | null; chat_type: ReplyConversationKey['chatType'] | null; chat_id: string | null }):
  { sourceType: 'line' } & ReplyConversationKey | { sourceType: 'ui' } & AgentRoomKey | { sourceType: 'schedule' } & AgentScheduleQueueKey | { sourceType: 'task' } & AgentTaskQueueKey | { sourceType: 'worker' } & AgentWorkerQueueKey {
  if (row.source_type === 'schedule') return { sourceType: 'schedule', ...AGENT_SCHEDULE_QUEUE_KEY };
  if (row.source_type === 'task') return { sourceType: 'task', ...AGENT_TASK_QUEUE_KEY };
  // A worker job has its own queue and never maps to the UI room.
  if (row.source_type === 'worker') return { sourceType: 'worker', ...AGENT_WORKER_QUEUE_KEY };
  if (row.source_type === 'ui' || row.account_id === null || row.chat_type === null || row.chat_id === null) {
    return { sourceType: 'ui', ...AGENT_ROOM_KEY };
  }
  return { sourceType: 'line', accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id };
}

/** The first line of the prompt of a restart continuation job (AgentRepository.enqueueRestartContinuation). */
export const RESTART_CONTINUATION_LINE = '[LINEJS: previous run interrupted by app restart]';

/** The prompt of a restart continuation: the first line, one instruction, and one fenced block with the sent segments and the completed tool calls. */
function restartContinuationPrompt(events: readonly AgentEvent[]): string {
  const clean = (text: string, limit: number): string => {
    const flat = text.replace(/```/g, "'''").trim();
    return flat.length <= limit ? flat : `${flat.slice(0, limit)}...`;
  };
  const segments = events.flatMap((event) => event.type === 'interim_text' ? [clean(event.text, 1000)] : []);
  const names = new Map<string, string>();
  const tools: string[] = [];
  for (const event of events) {
    if (event.type === 'tool_started') names.set(event.toolUseId, event.toolName);
    else if (event.type === 'tool_completed') {
      const summary = clean(event.summary, 200);
      tools.push(`${names.get(event.toolUseId) ?? 'tool'}${summary ? `: ${summary}` : ''}`);
    }
  }
  const numbered = (items: readonly string[]): string[] => items.length === 0 ? ['(none)'] : items.map((item, index) => `${index + 1}. ${item}`);
  return [RESTART_CONTINUATION_LINE,
    'The app restarted while you worked on the last message. Do not repeat what was already sent. Finish the work, or tell the person the result.',
    '```', 'Text segments already sent:', ...numbered(segments), 'Tool calls already completed:', ...numbered(tools.slice(-20)), '```'].join('\n');
}

function toStatusProjection(row: StatusProjectionRow): AgentJobStatusProjection {
  return { jobId: row.job_id, ...jobOwner(row), sourceMessageId: row.source_message_id, status: row.status, revision: row.revision,
    ...(row.free_mode === true ? { freeMode: true } : {}) };
}

const statusProjectionColumns = `job_id, account_id, chat_type, chat_id, source_type, source_message_id, status, free_mode,
  ((extract(epoch FROM updated_at) * 1000000)::numeric(20,0))::text AS revision`;

export async function transitionAgentJobStatus(
  client: Pool | PoolClient,
  status: AgentJob['status'],
  where: string,
  parameters: readonly unknown[],
  workspacePath?: string,
): Promise<AgentJobStatusProjection[]> {
  const shiftedWhere = where.replace(/\$(\d+)/g, (_match, index: string) => `$${Number(index) + 2}`);
  const result = await client.query<StatusProjectionRow>(
    `UPDATE agent_jobs SET status = $1, workspace_path = COALESCE($2::text, workspace_path),
       started_at = CASE WHEN $1 = 'running' THEN clock_timestamp() WHEN $1 = 'queued' THEN NULL ELSE started_at END,
       completed_at = CASE WHEN $1 IN ('completed','failed','cancelled','interrupted') THEN clock_timestamp()
         WHEN $1 IN ('queued','running') THEN NULL ELSE completed_at END,
       updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 microsecond')
     WHERE ${shiftedWhere} RETURNING ${statusProjectionColumns}`,
    [status, workspacePath ?? null, ...parameters],
  );
  return result.rows.map(toStatusProjection);
}

function toAgentJob(row: JobRow): AgentJob {
  return { jobId: row.job_id, ...jobOwner(row),
    provider: row.provider, prompt: row.prompt, workspacePath: row.workspace_path, generation: row.generation,
    status: row.status, sourceMessageId: row.source_message_id,
    sourceRequestId: row.source_request_id, creationEpoch: row.creation_epoch === null ? null : Number(row.creation_epoch),
    taskId: row.task_id ?? null,
    ...(row.turn_id ? { turnId: row.turn_id } : {}), ...(row.retry_of_job_id ? { retryOfJobId: row.retry_of_job_id } : {}),
    ...(row.free_mode === true ? { freeMode: true } : {}),
    ...(row.provider_pinned === true ? { providerPinned: true } : {}),
    ...(row.attachments && row.attachments.length > 0 ? { attachments: row.attachments } : {}) };
}

/** One scheduled run; it has no LINE account or chat and no provider session (docs/architecture/agent-schedules.md). */
export interface ScheduleJobRequest {
  provider: AgentProvider;
  /** `schedule:<scheduleId>:<scheduledFor ISO>`: the idempotency key of the schedule slot. */
  requestId: string;
  prompt: string;
  workspacePath: string;
  /** Non-null only for externally created schedules; copied to the job so its MCP calls retain the same account scope. */
  mcpAccountScope?: readonly string[] | null;
}

/** One task run (one wake of a task). It has no LINE account or chat; its provider session is the row of its task in agent_task_sessions. */
export interface TaskJobRequest {
  taskId: string;
  /** The wake that this job serves. The request id is `task-wake:<wakeId>`, the idempotency key of the wake. */
  wakeId: string;
  provider: AgentProvider;
  prompt: string;
  workspacePath: string;
}

/** A prompt typed in the shared Agent room; it has no LINE account or chat. */
export interface UiJobRequest {
  provider: AgentProvider;
  requestId: string;
  prompt: string;
  workspacePath: string;
  /** Chosen by the caller so attachment files can be written before the row exists. */
  jobId?: string;
  attachments?: AgentStoredAttachment[];
}

/** Whole-output marker a free-mode job returns when nothing needs a reply. */
export const FREE_MODE_NO_REPLY = '[[NO_REPLY]]';

const jobColumns = `job_id, account_id, chat_type, chat_id, provider, prompt, workspace_path, generation, status,
  source_type, source_message_id, source_request_id, creation_epoch, attachments, task_id, turn_id, retry_of_job_id, free_mode, provider_pinned`;

/**
 * How long a failed PROVIDER_RATE_LIMITED job counts as waiting for its retry timer (the rate-limit retry of 3 minutes plus a margin). The Turn end
 * rule of the Conversation runtime uses the same window (FAILOVER_WAIT_WINDOW_MS of conversation-runtime-port.ts).
 */
export const FAILOVER_RATE_LIMIT_WAIT_MS = 5 * 60_000;

/** The jobs that one cancel rule covers: the LINE jobs of one chat (optionally one provider), or the Agent room jobs of the given providers. */
export type FailoverScope = { chat: { accountId: string; chatType: string; chatId: string }; provider?: AgentProvider } | { room: readonly AgentProvider[] };

/** The one SQL text of a failover scope on agent_jobs (columns without alias), used by the job part and the pending turn part of the cancel rule. */
function failoverScopeSql(scope: FailoverScope): { sql: string; values: unknown[] } {
  return 'chat' in scope
    ? { sql: "source_type = 'line' AND account_id = $1 AND chat_type = $2 AND chat_id = $3 AND ($4::text IS NULL OR provider = $4)",
      values: [scope.chat.accountId, scope.chat.chatType, scope.chat.chatId, scope.provider ?? null] }
    : { sql: "source_type = 'ui' AND provider = ANY($1::text[])", values: [[...scope.room]] };
}

/** Serializes claim/reset work per queue: one lock per LINE chat, one for the whole shared room, one for the schedule queue, one for the task queue, one for the worker queue. */
const queueLockKey = (key: AgentQueueKey): string => JSON.stringify(key.accountId === null
  ? [isAgentScheduleQueueKey(key) ? 'agent-schedule' : isAgentTaskQueueKey(key) ? 'agent-task' : isAgentWorkerQueueKey(key) ? 'agent-worker' : 'agent-room'] : [key.accountId, key.chatType, key.chatId]);

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/**
 * The admin's direct chat with the Agent account: the one LINE conversation whose provider memory the local Agent room
 * shares (docs/architecture/agent-room-shared-admin-memory.md). Derived from the existing binding on every
 * call; there is no stored copy. The conversation row must exist because LINE session rows reference it.
 */
export const sharedAdminChatSql = `SELECT ag.account_id, adm.chat_id AS admin_mid
  FROM line_accounts ag
  JOIN account_administrators adm ON adm.agent_role = 'AGENT' AND adm.role = 'PRIMARY_ADMIN' AND adm.chat_type = 'direct'
  JOIN conversations conv ON conv.account_id = ag.account_id AND conv.chat_type = 'direct' AND conv.chat_id = adm.chat_id
  WHERE ag.product_role = 'AGENT' AND ag.own_mid IS NOT NULL AND ag.mode <> 'PAUSED'`;

/**
 * The Primary Admin direct chat of the Agent account, WITHOUT the mode condition: the memory principal of a room job (docs: a room job's principal
 * is the Primary Admin). It stays the same while the Agent account is PAUSED. The session target of a room job keeps using findSharedAdminChat.
 * Plain read (no row locks).
 */
export async function findRoomPrincipalChat(queryable: Queryable): Promise<SharedAdminChat | null> {
  const row = (await queryable.query<{ account_id: string; admin_mid: string }>(
    `SELECT ag.account_id, adm.chat_id AS admin_mid
       FROM line_accounts ag
       JOIN account_administrators adm ON adm.agent_role = 'AGENT' AND adm.role = 'PRIMARY_ADMIN' AND adm.chat_type = 'direct'
       JOIN conversations conv ON conv.account_id = ag.account_id AND conv.chat_type = 'direct' AND conv.chat_id = adm.chat_id
      WHERE ag.product_role = 'AGENT' AND ag.own_mid IS NOT NULL LIMIT 1`)).rows[0];
  return row ? { accountId: row.account_id, adminMid: row.admin_mid } : null;
}

/** Member display name in the free-mode history and in mentions: contact nickname, contact name, then the member row name. Aliases: cm, lc. */
const MEMBER_DISPLAY_NAME_SQL = "COALESCE(NULLIF(lc.nickname, ''), NULLIF(lc.display_name, ''), NULLIF(cm.display_name, ''))";

export interface JobIdentity {
  agent: { accountId: string; name: string | null } | null;
  admin: { accountId: string; chatId: string; name: string | null } | null;
  current: { accountId: string; chatType: string; chatId: string; title: string | null; isAdmin: boolean;
    /** Display name of the member who asked, as the chat history shows it; null or absent when unknown. */
    askerName?: string | null } | null;
}

/** Members of one conversation the Agent may mention, and the Agent account's own MID (never mentioned). */
export interface ChatMentionCandidates { members: Array<{ mid: string; name: string }>; selfMid: string | null }

/** One recent message of a chat for the mention continuity check: its sender, its mention ranges and its time (epoch ms). */
export interface ChatTailMessage { senderId: string | null; mentionRanges: Array<{ start: number; end: number; userId: string }>; occurredAtMs: number }

export interface SharedAdminChat { accountId: string; adminMid: string }

/** Plain read (no row locks), so it can run inside any claim/reset transaction without touching the lock order. */
export async function findSharedAdminChat(queryable: Queryable): Promise<SharedAdminChat | null> {
  const row = (await queryable.query<{ account_id: string; admin_mid: string }>(`${sharedAdminChatSql} LIMIT 1`)).rows[0];
  return row ? { accountId: row.account_id, adminMid: row.admin_mid } : null;
}

const adminChatQueueKey = (chat: SharedAdminChat): ReplyConversationKey => ({ accountId: chat.accountId, chatType: 'direct', chatId: chat.adminMid });

/** The provider session a room job reads and writes: the shared admin-direct LINE session, or the room's own UI session. */
export interface RoomSessionTarget {
  shared: boolean;
  key: SessionKey & { sourceType: 'line' | 'ui' };
}

function roomSessionTarget(shared: SharedAdminChat | null, provider: AgentProvider): RoomSessionTarget {
  return shared
    ? { shared: true, key: { ...adminChatQueueKey(shared), provider, sourceType: 'line' } }
    : { shared: false, key: { ...AGENT_ROOM_KEY, provider, sourceType: 'ui' } };
}

/** The single place that decides which session a room job uses. */
export async function resolveRoomSessionTarget(queryable: Queryable, provider: AgentProvider): Promise<RoomSessionTarget> {
  return roomSessionTarget(await findSharedAdminChat(queryable), provider);
}

async function ensureSessionRow(client: Queryable, key: SessionKey): Promise<void> {
  if (key.accountId === null) {
    await client.query("INSERT INTO agent_sessions (provider, source_type) VALUES ($1, 'ui') ON CONFLICT (provider) WHERE source_type = 'ui' DO NOTHING", [key.provider]);
    return;
  }
  await ensureAgentSessionRow(client, { ...key, accountId: key.accountId });
}

async function readSessionGeneration(client: Queryable, key: SessionKey, lock: boolean): Promise<number> {
  const suffix = lock ? ' FOR UPDATE' : '';
  const result = key.accountId === null
    ? await client.query<{ generation: number }>(`SELECT generation FROM agent_sessions WHERE provider = $1 AND source_type = 'ui'${suffix}`, [key.provider])
    : await client.query<{ generation: number }>(
      `SELECT generation FROM agent_sessions WHERE ${agentSessionWhere(1)}${suffix}`, agentSessionParams({ ...key, accountId: key.accountId }));
  const generation = result.rows[0]?.generation;
  if (generation === undefined) throw new Error('Agent session row missing');
  return generation;
}

/**
 * Takes KEY SHARE on an account source row: the first lock of the global lock order (account source row, queue lock, Session, provider session rows,
 * job rows, pending turns). A path that writes a source id into a job or session row calls it BEFORE it locks any of the other rows. Returns false when
 * the source row does not exist. A null source id locks nothing and returns true.
 */
export async function lockAccountSourceShared(client: Queryable, sourceId: string | null): Promise<boolean> {
  if (sourceId === null) return true;
  return ((await client.query('SELECT 1 FROM agent_account_sources WHERE source_id = $1 FOR KEY SHARE', [sourceId])).rowCount ?? 0) > 0;
}

/** The route of one session key: where new turns go now, and where the previous generation ran (migration 102). */
export interface SessionRoute {
  provider: AgentProvider;
  /** Null for AGY: it has no account source. */
  sourceId: string | null;
  generation: number;
  previousProvider: AgentProvider | null;
  previousGeneration: number | null;
}

/** The result of applyRoute. A scheduled run has no session: sessionKey is null and generation is 0. */
export interface AppliedRoute {
  switched: boolean;
  sessionKey: SessionKey | null;
  generation: number;
  /** Only on a switch: the provider and generation that ran before. */
  previous?: { provider: AgentProvider; generation: number };
}

/** The WHERE of one agent_sessions row; the placeholders start at $first. */
function sessionRowWhere(key: SessionKey, first: number): { sql: string; params: unknown[] } {
  if (key.accountId === null) return { sql: `provider = $${first} AND source_type = 'ui'`, params: [key.provider] };
  return { sql: agentSessionWhere(first), params: agentSessionParams({ ...key, accountId: key.accountId }) };
}

/** Writes the route row. Only a switch changes the previous provider and generation. */
async function upsertRoute(client: Queryable, routeKey: string, provider: AgentProvider, sourceId: string | null, generation: number,
  previous: { provider: AgentProvider; generation: number } | null): Promise<void> {
  await client.query(
    `INSERT INTO agent_session_routes (route_key, provider, source_id, generation, previous_provider, previous_generation)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (route_key) DO UPDATE SET provider = EXCLUDED.provider, source_id = EXCLUDED.source_id, generation = EXCLUDED.generation,
       previous_provider = CASE WHEN $7::boolean THEN EXCLUDED.previous_provider ELSE agent_session_routes.previous_provider END,
       previous_generation = CASE WHEN $7::boolean THEN EXCLUDED.previous_generation ELSE agent_session_routes.previous_generation END,
       updated_at = now()`,
    [routeKey, provider, sourceId, generation, previous?.provider ?? null, previous?.generation ?? null, previous !== null]);
}

/** A claimed job. Room jobs also carry the session they must use, fixed inside the claim transaction. */
/** A queued LINE job folded into a claimed lead job (migration 099). It keeps the queued status until the lead ends. */
export interface FoldedAgentJob { jobId: string; prompt: string; sourceMessageId: string | null; queuePosition: string }

export type ClaimedAgentJob = AgentJob & { revision: string; sessionKey?: SessionKey; sessionGeneration?: number;
  /** Followers folded into this job, in creation order. Absent when none. */
  foldedJobs?: FoldedAgentJob[] };

const FOLD_TERMINAL_STATUSES = ['completed', 'failed', 'cancelled', 'interrupted'] as const;

export interface DeliverySegment {
  deliveryId: string;
  jobId: string;
  partIndex: number;
  text: string;
  idempotencyKey: string;
  status: 'pending' | 'sending' | 'sent' | 'unknown' | 'cancelled';
  lineMessageId: string | null;
}

export interface ClaimedLineDelivery extends DeliverySegment, ReplyConversationKey {
  controlEpoch: number;
}

interface DeliveryRow {
  delivery_id: string;
  job_id: string;
  part_index: number;
  text_content: string;
  idempotency_key: string;
  status: DeliverySegment['status'];
  line_message_id: string | null;
}

function toDeliverySegment(row: DeliveryRow): DeliverySegment {
  return { deliveryId: row.delivery_id, jobId: row.job_id, partIndex: row.part_index, text: row.text_content, idempotencyKey: row.idempotency_key, status: row.status, lineMessageId: row.line_message_id };
}

/**
 * One FIFO head per eligible LINE account plus the shared Agent room's head (account-less UI jobs, which need no
 * LINE account row, ACTIVE_CONTROL or control epoch). The room's head has NULL account/chat columns.
 */
export const queuedConversationDiscoverySql = `SELECT head.account_id, head.chat_type, head.chat_id
  FROM (
    SELECT line.account_id, line.chat_type, line.chat_id, line.queue_position
    FROM line_accounts a
    CROSS JOIN LATERAL (
      SELECT j.account_id, j.chat_type, j.chat_id, j.queue_position
      FROM agent_jobs j
      CROSS JOIN account_control c
      WHERE j.account_id = a.account_id AND j.status = 'queued' AND j.source_type = 'line' AND j.folded_into IS NULL
        AND a.mode = 'ACTIVE_CONTROL' AND c.singleton = true AND c.control_epoch = j.creation_epoch
        AND NOT EXISTS (
          SELECT 1 FROM agent_jobs running
          WHERE running.account_id = j.account_id AND running.chat_type = j.chat_type
            AND running.chat_id = j.chat_id AND running.status = 'running'
        )
        -- The admin's direct chat shares its provider session with the room: wait while a room job runs.
        AND NOT (j.chat_type = 'direct'
          AND EXISTS (SELECT 1 FROM agent_jobs ui_running WHERE ui_running.source_type = 'ui' AND ui_running.status = 'running')
          AND EXISTS (SELECT 1 FROM (${sharedAdminChatSql}) shared WHERE shared.account_id = j.account_id AND shared.admin_mid = j.chat_id))
      ORDER BY j.queue_position, j.chat_type, j.chat_id
      LIMIT 1
    ) line
    UNION ALL
    SELECT NULL::text, NULL::text, NULL::text, room.queue_position
    FROM (
      SELECT j.queue_position FROM agent_jobs j
      WHERE j.source_type = 'ui' AND j.status = 'queued'
        AND NOT EXISTS (SELECT 1 FROM agent_jobs running WHERE running.source_type = 'ui' AND running.status = 'running')
        AND NOT EXISTS (SELECT 1 FROM (${sharedAdminChatSql}) shared
          JOIN agent_jobs line_running ON line_running.source_type = 'line' AND line_running.status = 'running'
            AND line_running.account_id = shared.account_id AND line_running.chat_type = 'direct' AND line_running.chat_id = shared.admin_mid)
      ORDER BY j.queue_position
      LIMIT 1
    ) room
    UNION ALL
    -- Scheduled runs have their own queue head: they neither wait for the room or a LINE chat nor block them.
    SELECT NULL::text, 'schedule'::text, NULL::text, scheduled.queue_position
    FROM (
      SELECT j.queue_position FROM agent_jobs j
      WHERE j.source_type = 'schedule' AND j.status = 'queued'
        AND NOT EXISTS (SELECT 1 FROM agent_jobs running WHERE running.source_type = 'schedule' AND running.status = 'running')
      ORDER BY j.queue_position
      LIMIT 1
    ) scheduled
    UNION ALL
    -- Task runs have their own queue head and their own single running slot (migration 126).
    SELECT NULL::text, 'task'::text, NULL::text, tasked.queue_position
    FROM (
      SELECT j.queue_position FROM agent_jobs j
      WHERE j.source_type = 'task' AND j.status = 'queued'
        AND NOT EXISTS (SELECT 1 FROM agent_jobs running WHERE running.source_type = 'task' AND running.status = 'running')
      ORDER BY j.queue_position
      LIMIT 1
    ) tasked
    UNION ALL
    -- App worker runs have their own queue head. At most AGENT_WORKER_LIMITS.running of them run at the same time (migration 159).
    SELECT NULL::text, 'worker'::text, NULL::text, worked.queue_position
    FROM (
      SELECT j.queue_position FROM agent_jobs j
      WHERE j.source_type = 'worker' AND j.status = 'queued'
        AND (SELECT count(*) FROM agent_jobs running WHERE running.source_type = 'worker' AND running.status = 'running') < ${AGENT_WORKER_LIMITS.running}
      ORDER BY j.queue_position
      LIMIT 1
    ) worked
  ) head
  ORDER BY head.queue_position, head.account_id NULLS FIRST, head.chat_type, head.chat_id
  LIMIT $1`;

export class AgentRepository {
  /** The embedder is optional. It is used for the memory search of each run (the injection). */
  constructor(private readonly pool: Pool, private readonly options: { memoryEmbedder?: MemoryEmbedder; memoryVectorMinMargin?: VectorMinMargin } = {}) {}

  /** The private memories of one principal, newest first (`/記憶`). `offset` skips the newer memories (the page start). */
  async listPrivateMemories(principalId: string, limit: number, offset = 0): Promise<Array<{ id: string; text: string }>> {
    return (await new AgentMemoryRepository(this.pool).list({ principalId, limit, offset })).map((memory) => ({ id: memory.id, text: memory.text }));
  }

  /** The count of the private memories of one principal (`/記憶` page count). */
  async countPrivateMemories(principalId: string): Promise<number> {
    return new AgentMemoryRepository(this.pool).countPrivate(principalId);
  }

  /** Hides one memory of the principal (`/記憶 封存`). False when the principal has no such private memory. */
  async archiveMemory(principalId: string, id: string): Promise<boolean> {
    return new AgentMemoryRepository(this.pool).archive({ principalId, id });
  }

  /** The memory, skill index and Dialogue State blocks for one run of a job (agent-memory-injection.ts). An empty string when the job has no principal. */
  async memoryInjection(jobId: string): Promise<string> {
    return buildMemoryInjection(this.pool, jobId, {
      ...(this.options.memoryEmbedder ? { embedder: this.options.memoryEmbedder } : {}),
      ...(this.options.memoryVectorMinMargin === undefined ? {} : { vectorMinMargin: this.options.memoryVectorMinMargin }),
    });
  }

  /** True for an Agent room job, or an admin-direct LINE job while the room shares that chat; evaluated per call. */
  async sharesAgentRoomHistory(job: { sourceType: AgentJobSourceType; accountId: string | null; chatType: string | null; chatId: string | null }): Promise<boolean> {
    if (job.sourceType === 'ui') return true;
    if (job.sourceType === 'schedule' || job.sourceType === 'task' || job.sourceType === 'worker' || job.chatType !== 'direct') return false;
    const shared = await findSharedAdminChat(this.pool);
    return shared !== null && shared.accountId === job.accountId && shared.adminMid === job.chatId;
  }

  /**
   * Who is who for one job's prompt: the Agent account, the Primary Admin's direct chat with it, and (LINE jobs) the current
   * conversation. Read-only; the caller omits the block when this throws.
   */
  async describeJobIdentity(job: { sourceType: AgentJobSourceType; accountId: string | null; chatType: string | null; chatId: string | null; jobId?: string }): Promise<JobIdentity> {
    const agentRow = (await this.pool.query<{ account_id: string; display_name: string | null }>(
      "SELECT account_id, display_name FROM line_accounts WHERE product_role = 'AGENT' AND mode <> 'PAUSED' ORDER BY account_id LIMIT 1")).rows[0];
    const shared = await findSharedAdminChat(this.pool);
    let admin: JobIdentity['admin'] = null;
    if (shared) {
      const row = (await this.pool.query<{ name: string | null }>(
        `SELECT COALESCE(NULLIF(lc.display_name, ''), NULLIF(c.title, '')) AS name
         FROM conversations c LEFT JOIN line_contacts lc ON lc.account_id = c.account_id AND lc.mid = c.chat_id
         WHERE c.account_id = $1 AND c.chat_type = 'direct' AND c.chat_id = $2`, [shared.accountId, shared.adminMid])).rows[0];
      admin = { accountId: shared.accountId, chatId: shared.adminMid, name: row?.name ?? null };
    }
    let current: JobIdentity['current'] = null;
    if (job.sourceType === 'line' && job.accountId && job.chatType && job.chatId) {
      const row = (await this.pool.query<{ title: string | null }>(
        'SELECT title FROM conversations WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3', [job.accountId, job.chatType, job.chatId])).rows[0];
      // The asker's name is for group and room jobs only, where the Agent may need it to @-mention the person.
      const askerName = job.jobId && (job.chatType === 'group' || job.chatType === 'room' || job.chatType === 'community' || job.chatType === 'thread')
        ? (await this.pool.query<{ name: string | null }>(
          `SELECT ${MEMBER_DISPLAY_NAME_SQL} AS name
           FROM agent_jobs j JOIN conversation_members cm ON cm.account_id = j.account_id AND cm.chat_type = j.chat_type
             AND cm.chat_id = j.chat_id AND cm.member_id = j.source_sender_id
           LEFT JOIN line_contacts lc ON lc.account_id = cm.account_id AND lc.mid = cm.member_id
           WHERE j.job_id = $1`, [job.jobId])).rows[0]?.name ?? null : null;
      current = { accountId: job.accountId, chatType: job.chatType, chatId: job.chatId, title: row?.title ?? null,
        isAdmin: admin !== null && admin.accountId === job.accountId && job.chatType === 'direct' && admin.chatId === job.chatId,
        ...(askerName ? { askerName } : {}) };
    }
    return { agent: agentRow ? { accountId: agentRow.account_id, name: agentRow.display_name } : null, admin, current };
  }

  /**
   * Group or room members the Agent may mention, named exactly as the free-mode history shows them (contact nickname, contact
   * name, then the member row name), and the Agent account's own MID. Members without any name are left out. In a community the
   * own MID is the own member MID (p...) of that community (community_own_members, found by conversations.native_metadata.communityId),
   * never the Talk own MID.
   */
  /** The community chat (m...) that holds a thread, or null when the thread is unknown. A thread send needs it. */
  async resolveThreadParent(accountId: string, threadChatId: string): Promise<string | null> {
    return resolveThreadParentChatId(this.pool, accountId, threadChatId);
  }

  async listMentionCandidates(accountId: string, chatType: string, chatId: string): Promise<ChatMentionCandidates> {
    if (chatType !== 'thread') return this.mentionRows(accountId, chatType, chatId);
    // A thread: the members of its community chat and the senders seen in the thread, with the own member of that community.
    // A thread without a stored parent has no candidates and no own member.
    const parent = await resolveThreadParentChatId(this.pool, accountId, chatId);
    if (parent === null) return { members: [], selfMid: null };
    const community = await this.mentionRows(accountId, 'community', parent);
    const inThread = await this.mentionRows(accountId, 'thread', chatId);
    const members = new Map(community.members.map((member) => [member.mid, member]));
    for (const member of inThread.members) if (!members.has(member.mid)) members.set(member.mid, member);
    return { members: [...members.values()].filter((member) => member.mid !== community.selfMid), selfMid: community.selfMid };
  }

  private async mentionRows(accountId: string, chatType: string, chatId: string): Promise<ChatMentionCandidates> {
    const result = await this.pool.query<{ mid: string; name: string | null; own_mid: string | null }>(
      `SELECT cm.member_id AS mid, ${MEMBER_DISPLAY_NAME_SQL} AS name,
         CASE WHEN $2 = 'community' THEN (
           SELECT o.own_member_mid FROM conversations oc
           JOIN community_own_members o ON o.account_id = oc.account_id AND o.square_mid = oc.native_metadata->>'communityId'
           WHERE oc.account_id = la.account_id AND oc.chat_type = $2 AND oc.chat_id = $3)
         ELSE la.own_mid END AS own_mid
       FROM line_accounts la
       LEFT JOIN conversation_members cm ON cm.account_id = la.account_id AND cm.chat_type = $2 AND cm.chat_id = $3
       LEFT JOIN line_contacts lc ON lc.account_id = cm.account_id AND lc.mid = cm.member_id
       WHERE la.account_id = $1`, [accountId, chatType, chatId]);
    return {
      members: result.rows.flatMap((row) => row.mid && row.name ? [{ mid: row.mid, name: row.name }] : []),
      selfMid: result.rows[0]?.own_mid ?? null,
    };
  }

  /** The newest messages of one chat, newest first (uses messages_chronology_idx). Feeds the mention continuity check of the delivery. */
  async listChatTail(accountId: string, chatType: string, chatId: string, limit = 50): Promise<ChatTailMessage[]> {
    const result = await this.pool.query<{ sender_id: string | null; mention_ranges: unknown; occurred_at: Date }>(
      `SELECT sender_id, mention_ranges, occurred_at FROM messages
       WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3
       ORDER BY occurred_at DESC, message_id DESC LIMIT $4`, [accountId, chatType, chatId, limit]);
    return result.rows.map((row) => ({
      senderId: row.sender_id,
      mentionRanges: Array.isArray(row.mention_ranges)
        ? (row.mention_ranges as Array<Record<string, unknown>>).flatMap((range) =>
          typeof range?.start === 'number' && typeof range.end === 'number' && typeof range.userId === 'string'
            ? [{ start: range.start, end: range.end, userId: range.userId }] : [])
        : [],
      occurredAtMs: new Date(row.occurred_at).getTime(),
    }));
  }

  async enqueueUiJob(request: UiJobRequest): Promise<{ disposition: 'inserted' | 'duplicate'; jobId: string }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // The job's generation comes from the session it will use: the admin-direct session when shared, else the room's own.
      const target = await resolveRoomSessionTarget(client, request.provider);
      await ensureSessionRow(client, target.key);
      const generation = await readSessionGeneration(client, target.key, true);
      const proposedId = request.jobId ?? randomUUID();
      const inserted = await client.query<{ job_id: string }>(
        `INSERT INTO agent_jobs (job_id, provider, source_type, source_request_id, prompt, workspace_path, generation, attachments)
         VALUES ($1, $2, 'ui', $3, $4, $5, $6, $7::jsonb)
         ON CONFLICT DO NOTHING RETURNING job_id`,
        [proposedId, request.provider, request.requestId, request.prompt, request.workspacePath, generation,
          JSON.stringify(request.attachments ?? [])],
      );
      const existing = inserted.rows[0] ?? (await client.query<{ job_id: string }>(
        "SELECT job_id FROM agent_jobs WHERE source_type = 'ui' AND source_request_id = $1",
        [request.requestId],
      )).rows[0];
      if (!existing) throw new Error('UI job insertion failed');
      await client.query('COMMIT');
      return { disposition: inserted.rowCount ? 'inserted' : 'duplicate', jobId: existing.job_id };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Queues one scheduled run (idempotent on the deterministic request id). It never resolves, creates or reads a session row:
   * the run starts a brand-new provider session and writes nothing to any room or chat session.
   */
  async enqueueScheduleJob(request: ScheduleJobRequest, jobId: string = randomUUID()): Promise<{ disposition: 'inserted' | 'duplicate'; jobId: string }> {
    // The scope holds account references (a role holder or a former Agent gives its role reference); a reference stays as it is.
    let mcpAccountScope: string[] | null = null;
    if (request.mcpAccountScope !== undefined && request.mcpAccountScope !== null) {
      const refs = await toAccountRefs(this.pool, request.mcpAccountScope);
      mcpAccountScope = [...new Set(request.mcpAccountScope.map((accountId) => refs.get(accountId) ?? accountId))];
    }
    const inserted = await this.pool.query<{ job_id: string }>(
      `INSERT INTO agent_jobs (job_id, provider, source_type, source_request_id, prompt, workspace_path, generation, mcp_account_scope)
       VALUES ($1, $2, 'schedule', $3, $4, $5, 0, $6)
       ON CONFLICT DO NOTHING RETURNING job_id`,
      [jobId, request.provider, request.requestId, request.prompt, request.workspacePath, mcpAccountScope]);
    const existing = inserted.rows[0] ?? (await this.pool.query<{ job_id: string }>(
      "SELECT job_id FROM agent_jobs WHERE source_type = 'schedule' AND source_request_id = $1", [request.requestId])).rows[0];
    if (!existing) throw new Error('Schedule job insertion failed');
    return { disposition: inserted.rowCount ? 'inserted' : 'duplicate', jobId: existing.job_id };
  }

  /**
   * Queues one task run (idempotent on `task-wake:<wakeId>`). It reads and writes no agent_sessions row: the provider session of the
   * run is the row of its task in agent_task_sessions, which the caller reads and binds.
   */
  async enqueueTaskJob(request: TaskJobRequest, jobId: string = randomUUID()): Promise<{ disposition: 'inserted' | 'duplicate'; jobId: string }> {
    const requestId = `task-wake:${request.wakeId}`;
    const inserted = await this.pool.query<{ job_id: string }>(
      `INSERT INTO agent_jobs (job_id, provider, source_type, source_request_id, task_id, prompt, workspace_path, generation)
       VALUES ($1, $2, 'task', $3, $4, $5, $6, 0)
       ON CONFLICT DO NOTHING RETURNING job_id`,
      [jobId, request.provider, requestId, request.taskId, request.prompt, request.workspacePath]);
    const existing = inserted.rows[0] ?? (await this.pool.query<{ job_id: string }>(
      "SELECT job_id FROM agent_jobs WHERE source_type = 'task' AND source_request_id = $1", [requestId])).rows[0];
    if (!existing) throw new Error('Task job insertion failed');
    return { disposition: inserted.rowCount ? 'inserted' : 'duplicate', jobId: existing.job_id };
  }

  async lookupSession(key: (ReplyConversationKey | AgentRoomKey) & { provider: AgentProvider; sourceType?: 'line' | 'ui'; workspacePath: string }): Promise<{ externalSessionId: string; generation: number } | null> {
    const result = key.accountId === null
      ? await this.pool.query<{ external_session_id: string; generation: number }>(
        "SELECT external_session_id, generation FROM agent_sessions WHERE provider = $1 AND source_type = 'ui' AND external_session_id IS NOT NULL AND workspace_path = $2",
        [key.provider, key.workspacePath],
      )
      : await this.pool.query<{ external_session_id: string; generation: number }>(
        `SELECT external_session_id, generation FROM agent_sessions WHERE ${agentSessionWhere(1)} AND external_session_id IS NOT NULL AND workspace_path = $6`,
        [...agentSessionParams({ ...key, accountId: key.accountId }), key.workspacePath],
      );
    const row = result.rows[0];
    return row ? { externalSessionId: row.external_session_id, generation: row.generation } : null;
  }

  /** Read only: every provider session ID that exists now (all providers, all source types). */
  async listExternalSessionIds(): Promise<string[]> {
    const result = await this.pool.query<{ external_session_id: string }>(
      'SELECT DISTINCT external_session_id FROM agent_sessions WHERE external_session_id IS NOT NULL');
    return result.rows.map((row) => row.external_session_id);
  }

  async validateResumeSession(request: AgentRunRequest): Promise<ResumeSessionValidationResult> {
    // A scheduled run never resumes: it always starts a brand-new provider session.
    if (!request.resumeSessionId || request.source.type === 'schedule' || request.source.type === 'worker') return { status: 'invalid' };
    if (request.source.type === 'task') {
      // A task run resumes only the stored session of its own task: the task, the provider and the external id must all match.
      // The workspace is not compared: a resume that fails in another directory ends as RESUME_NOT_FOUND and the session is cleared.
      const task = await this.pool.query(
        `SELECT 1 FROM agent_jobs j JOIN agent_task_sessions s ON s.task_id = j.task_id AND s.provider = j.provider
         WHERE j.job_id = $1 AND j.status = 'running' AND j.source_type = 'task' AND j.provider = $2
           AND j.source_request_id = $3 AND s.external_session_id = $4 LIMIT 1`,
        [request.jobId, request.provider, request.source.requestId, request.resumeSessionId]);
      return task.rowCount ? { status: 'valid' } : { status: 'invalid' };
    }
    let result: { rows: Array<{ workspace_path: string | null }> };
    if (request.source.type === 'ui') {
      // The shared Agent room: its own session is keyed by provider alone (no account, no chat). While the admin binding
      // exists the room instead uses the admin-direct LINE session; either row is a legitimate room session.
      result = await this.pool.query<{ workspace_path: string | null }>(
        `SELECT s.workspace_path FROM agent_jobs j JOIN agent_sessions s
           ON s.provider = j.provider AND s.source_type = 'ui' AND s.generation = j.generation
         WHERE j.job_id = $1 AND j.status = 'running' AND j.provider = $2 AND j.source_type = 'ui'
           AND s.external_session_id = $3 AND j.source_request_id = $4
         LIMIT 1`,
        [request.jobId, request.provider, request.resumeSessionId, request.source.requestId],
      );
      const shared = result.rows[0] ? null : await findSharedAdminChat(this.pool);
      if (shared) {
        result = await this.pool.query<{ workspace_path: string | null }>(
          `SELECT s.workspace_path FROM agent_jobs j JOIN agent_sessions s
             ON s.chat_type = 'direct' AND s.chat_id = $5
             AND s.provider = j.provider AND s.source_type = 'line' AND s.generation = j.generation
           WHERE j.job_id = $1 AND j.status = 'running' AND j.provider = $2 AND j.source_type = 'ui'
             AND s.external_session_id = $3 AND j.source_request_id = $4
           LIMIT 1`,
          [request.jobId, request.provider, request.resumeSessionId, request.source.requestId, shared.adminMid],
        );
      }
    } else {
      result = await this.pool.query<{ workspace_path: string | null }>(
        `SELECT s.workspace_path FROM agent_jobs j JOIN agent_sessions s
           ON s.chat_type = j.chat_type AND s.chat_id = j.chat_id
           AND s.provider = j.provider AND s.source_type = j.source_type AND s.generation = j.generation
         WHERE j.job_id = $1 AND j.status = 'running' AND j.provider = $2
           AND j.account_id = $3 AND j.chat_type = $4 AND j.chat_id = $5 AND j.source_type = 'line'
           AND ${currentRoleAccountSql('$3', 'AGENT')}
           AND s.external_session_id = $6 AND j.source_message_id = $7
         LIMIT 1`,
        [request.jobId, request.provider, request.source.accountId, request.source.chatType, request.source.chatId,
          request.resumeSessionId, request.source.messageId],
      );
    }
    const session = result.rows[0];
    if (!session?.workspace_path) return { status: 'invalid' };
    return session.workspace_path === request.workspacePath
      ? { status: 'valid' }
      : { status: 'workspace_mismatch' };
  }

  async bindSession(binding: SessionBinding): Promise<boolean> {
    if (binding.accountId === null) {
      await this.pool.query(
        "INSERT INTO agent_sessions (provider, source_type) VALUES ($1, 'ui') ON CONFLICT (provider) WHERE source_type = 'ui' DO NOTHING",
        [binding.provider],
      );
      const bound = await this.pool.query(
        `UPDATE agent_sessions SET external_session_id = $2, workspace_path = $4, updated_at = now()
         WHERE provider = $1 AND generation = $3 AND source_type = 'ui' RETURNING generation`,
        [binding.provider, binding.externalSessionId, binding.generation, binding.workspacePath],
      );
      return bound.rowCount === 1;
    }
    await ensureAgentSessionRow(this.pool, binding as typeof binding & { accountId: string });
    const result = await this.pool.query(
      `UPDATE agent_sessions SET external_session_id = $6, workspace_path = $7, updated_at = now()
       WHERE ${agentSessionWhere(1)} AND generation = $8
       RETURNING generation`,
      [...agentSessionParams({ ...binding, accountId: binding.accountId }), binding.externalSessionId, binding.workspacePath, binding.generation],
    );
    return result.rowCount === 1;
  }

  /**
   * The account source that one chat session uses (D13). The session row is locked. A NULL binding gets the effective default
   * source of the session provider, written once; a bound session keeps its source when the default changes later.
   * The row is created by the claim, not here: a missing row or a different generation (the chat was reset) writes nothing
   * and returns the effective default source for that run.
   */
  async bindSessionAccountSource(key: SessionKey, generation: number): Promise<string> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // The account source row is locked FIRST (KEY SHARE; the global lock order): the default source that this call may write into the session row.
      // `AccountSourceRepository.remove` holds the source FOR UPDATE and then waits for the session rows, so this write must not take a session row first.
      const effective = (await client.query<{ source_id: string }>(
        'SELECT COALESCE((SELECT source_id FROM agent_account_sources WHERE provider = $1 AND is_default), $1::text) AS source_id', [key.provider])).rows[0]!.source_id;
      await lockAccountSourceShared(client, effective);
      const locked = key.accountId === null
        ? await client.query<{ account_source_id: string | null }>(
          "SELECT account_source_id FROM agent_sessions WHERE provider = $1 AND source_type = 'ui' AND generation = $2 FOR UPDATE",
          [key.provider, generation])
        : await client.query<{ account_source_id: string | null }>(
          `SELECT account_source_id FROM agent_sessions WHERE ${agentSessionWhere(1)} AND generation = $6 FOR UPDATE`,
          [...agentSessionParams({ ...key, accountId: key.accountId }), generation]);
      const stored = locked.rows[0]?.account_source_id ?? null;
      if (stored !== null) { await client.query('COMMIT'); return stored; }
      if (locked.rows[0]) {
        await (key.accountId === null
          ? client.query("UPDATE agent_sessions SET account_source_id = $2, updated_at = now() WHERE provider = $1 AND source_type = 'ui' AND generation = $3",
            [key.provider, effective, generation])
          : client.query(
            `UPDATE agent_sessions SET account_source_id = $6, updated_at = now() WHERE ${agentSessionWhere(1)} AND generation = $7`,
            [...agentSessionParams({ ...key, accountId: key.accountId }), effective, generation]));
      }
      await client.query('COMMIT');
      return effective;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** The account source recorded for a job. Null when none was recorded (the job failed before the claim bound one) or the source was removed. */
  async jobAccountSource(jobId: string): Promise<string | null> {
    return (await this.pool.query<{ account_source_id: string | null }>('SELECT account_source_id FROM agent_jobs WHERE job_id = $1', [jobId])).rows[0]?.account_source_id ?? null;
  }

  /** Records the account source that a claimed job runs with. A removed source leaves NULL (ON DELETE SET NULL). */
  async setJobAccountSource(jobId: string, sourceId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // The account source row is the FIRST lock (the global lock order, see PROVIDER_LOCK_ORDER): the foreign key of the job row takes KEY SHARE
      // on it anyway, so it is taken before the job row. A removed source leaves the job without a source id (the UPDATE would fail on the foreign key).
      if (!await lockAccountSourceShared(client, sourceId)) throw new Error('Agent account source was removed');
      await client.query('UPDATE agent_jobs SET account_source_id = $2 WHERE job_id = $1', [jobId, sourceId]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** The route of one session key (migration 102): the provider, source and generation that new turns use, and the previous ones. */
  async getRoute(routeKey: string): Promise<SessionRoute | null> {
    const row = (await this.pool.query<{ provider: AgentProvider; source_id: string | null; generation: number;
      previous_provider: AgentProvider | null; previous_generation: number | null }>(
      'SELECT provider, source_id, generation, previous_provider, previous_generation FROM agent_session_routes WHERE route_key = $1', [routeKey])).rows[0];
    return row ? { provider: row.provider, sourceId: row.source_id, generation: row.generation,
      previousProvider: row.previous_provider, previousGeneration: row.previous_generation } : null;
  }

  /**
   * Applies the chosen provider and account source to a claimed job (CTA registry.rs 1847-1882, plan D21). One transaction.
   * Lock order is session rows (in provider order, like the resets), then the job row.
   * "Current" is the route row of the session key when it exists, else the claimed session (a LINE job is enqueued with the chat
   * preference, so its claimed provider can differ from the route). A run that keeps the current provider and source is not a
   * switch: the job moves to the current session generation and the route row is refreshed. Any other run is a switch:
   * the target session starts a new generation with no provider session id, the job and its folded followers move to it, and the
   * route row remembers the previous provider and generation. A scheduled run has no session: it only takes the provider and
   * source, and it never writes a route row (D25).
   */
  async applyRoute(input: { jobId: string; sessionKey?: SessionKey; sessionGeneration: number; provider: AgentProvider; sourceId: string | null }): Promise<AppliedRoute> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const peek = (await client.query<{ source_type: AgentJobSourceType }>('SELECT source_type FROM agent_jobs WHERE job_id = $1', [input.jobId])).rows[0];
      if (!peek) throw new Error('Agent job missing');
      // The account source row is the FIRST lock (the global lock order, see PROVIDER_LOCK_ORDER): KEY SHARE, the lock that the foreign key of the
      // job and session rows takes anyway. `AccountSourceRepository.remove` locks the source FOR UPDATE first, so the two cannot wait for each other
      // through the provider session rows. A removed source stops the route here with a clear error.
      if (!await lockAccountSourceShared(client, input.sourceId)) throw new Error('Agent account source was removed');
      // A worker run has no session either: like a scheduled run it only takes the provider and the source.
      if (peek.source_type === 'schedule' || peek.source_type === 'worker') {
        const job = (await client.query<{ provider: AgentProvider; status: AgentJob['status']; account_source_id: string | null }>(
          'SELECT provider, status, account_source_id FROM agent_jobs WHERE job_id = $1 FOR UPDATE', [input.jobId])).rows[0];
        if (!job || (job.status !== 'running' && job.status !== 'queued')) throw new Error('Agent job is not running or queued');
        await client.query('UPDATE agent_jobs SET provider = $2, account_source_id = $3 WHERE job_id = $1', [input.jobId, input.provider, input.sourceId]);
        await client.query('COMMIT');
        return { switched: job.provider !== input.provider || (job.account_source_id !== null && job.account_source_id !== input.sourceId),
          sessionKey: null, generation: 0 };
      }
      if (peek.source_type === 'task') {
        // A task run has no agent_sessions row and no route row. It takes the provider and source. When the provider differs from the
        // provider of the task session, the session starts again (no external id, next generation).
        const job = (await client.query<{ provider: AgentProvider; status: AgentJob['status']; account_source_id: string | null; task_id: string }>(
          'SELECT provider, status, account_source_id, task_id FROM agent_jobs WHERE job_id = $1 FOR UPDATE', [input.jobId])).rows[0];
        if (!job || (job.status !== 'running' && job.status !== 'queued')) throw new Error('Agent job is not running or queued');
        await client.query('UPDATE agent_jobs SET provider = $2, account_source_id = $3 WHERE job_id = $1', [input.jobId, input.provider, input.sourceId]);
        await client.query(
          `UPDATE agent_task_sessions SET provider = $2, external_session_id = NULL, generation = generation + 1, updated_at = now()
           WHERE task_id = $1 AND provider <> $2`, [job.task_id, input.provider]);
        await client.query('COMMIT');
        return { switched: job.provider !== input.provider || (job.account_source_id !== null && job.account_source_id !== input.sourceId),
          sessionKey: null, generation: 0 };
      }
      const origin = input.sessionKey;
      if (!origin) throw new Error('A session key is required for a LINE or room job');
      const routeKey = routeKeyFor(origin);
      // The route row is locked first. Only applyRoute locks it, and a chat has one running job, so no session-first order can cross it.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`agent-route:${routeKey}`]);
      const route = (await client.query<{ provider: AgentProvider; source_id: string | null; generation: number }>(
        'SELECT provider, source_id, generation FROM agent_session_routes WHERE route_key = $1 FOR UPDATE', [routeKey])).rows[0];
      const currentProvider = route?.provider ?? origin.provider;
      const target: SessionKey = { ...origin, provider: input.provider };
      const wanted = new Map<AgentProvider, SessionKey>();
      // One ordered loop (PROVIDER_LOCK_ORDER, the order of lockChatProviderSessions and the resets): each row is created AND locked before the loop
      // goes to the next provider. A row insert never happens while this transaction waits for an earlier row of the order than the one it inserts
      // after, so a `/new` that holds an earlier row cannot wait for an insert of this transaction.
      const locked = new Map<AgentProvider, { generation: number; accountSourceId: string | null }>();
      for (const provider of [...new Set<AgentProvider>([origin.provider, currentProvider, input.provider])].sort(compareProviderLockOrder)) {
        const key: SessionKey = { ...origin, provider };
        await ensureSessionRow(client, key);
        wanted.set(provider, key);
        const where = sessionRowWhere(key, 1);
        const row = (await client.query<{ generation: number; account_source_id: string | null }>(
          `SELECT generation, account_source_id FROM agent_sessions WHERE ${where.sql} FOR UPDATE`, where.params)).rows[0];
        if (!row) throw new Error('Agent session row missing');
        locked.set(provider, { generation: row.generation, accountSourceId: row.account_source_id });
      }
      const job = (await client.query<{ status: AgentJob['status'] }>('SELECT status FROM agent_jobs WHERE job_id = $1 FOR UPDATE', [input.jobId])).rows[0];
      if (!job || (job.status !== 'running' && job.status !== 'queued')) throw new Error('Agent job is not running or queued');
      // The claimed generation is only meaningful for the claimed provider's session.
      if (currentProvider === origin.provider && locked.get(origin.provider)!.generation !== input.sessionGeneration) {
        throw new Error('Agent session generation changed');
      }
      // "Current" is the route row when it exists. Without a row it is the claimed session.
      const currentSession = locked.get(currentProvider)!;
      const currentSource = route ? route.source_id : currentSession.accountSourceId;
      const current = { provider: currentProvider, generation: route ? route.generation : currentSession.generation };
      const moveJob = (generation: number) => client.query(
        `UPDATE agent_jobs SET provider = $2, account_source_id = $3, generation = $4
         WHERE job_id = $1 OR (folded_into = $1 AND status = 'queued')`, [input.jobId, input.provider, input.sourceId, generation]);
      if (input.provider === currentProvider && (currentSource === null || currentSource === input.sourceId)) {
        const sessionKey = wanted.get(currentProvider)!;
        if (currentSession.accountSourceId === null) {
          const where = sessionRowWhere(sessionKey, 2);
          await client.query(`UPDATE agent_sessions SET account_source_id = $1, updated_at = now() WHERE ${where.sql}`, [input.sourceId, ...where.params]);
        }
        // A reset may have raised the session generation: the session row wins over the route row.
        await moveJob(currentSession.generation);
        await upsertRoute(client, routeKey, input.provider, input.sourceId, currentSession.generation, null);
        await client.query('COMMIT');
        return { switched: false, sessionKey, generation: currentSession.generation };
      }
      const where = sessionRowWhere(target, 2);
      const bumped = await client.query<{ generation: number }>(
        `UPDATE agent_sessions SET generation = generation + 1, external_session_id = NULL, account_source_id = $1, updated_at = now()
         WHERE ${where.sql} RETURNING generation`, [input.sourceId, ...where.params]);
      const generation = bumped.rows[0]?.generation;
      if (generation === undefined) throw new Error('Agent session switch failed');
      await moveJob(generation);
      const previous = current;
      await upsertRoute(client, routeKey, input.provider, input.sourceId, generation, previous);
      await client.query('COMMIT');
      return { switched: true, sessionKey: target, generation, previous };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Queues one continuation of a failed job (CTA replay of a pending turn, plan D22). The new job copies the origin job and
   * points to it with retry_of_job_id (one continuation per origin). A LINE job re-checks its authority in the same transaction
   * (the checks of the removed acceptQuotaRetry): the control epoch, ACTIVE_CONTROL, SYSTEM_LOGIN, the worker binding when given,
   * and the stored friend and room grants. It returns null when a check fails, the origin is not failed or interrupted, it has an
   * output, or it already has a continuation.
   * `followUp` is the follow-up turn of a COMPLETED job (the open points of its reply plan): the origin must be completed, its output is
   * expected, and every other check is the same. The unique index on retry_of_job_id still allows one follow-up per origin.
   * `kind: 'attachment'` is the file follow-up (download-complete continuation): the origin is a LINE job that is completed or failed (an output is
   * allowed), every chat type and free mode are allowed, and every authority check above stays. `attachmentWaits` names the wait rows
   * (agent_attachment_waits) that the new job delivers: in the SAME transaction they get handled_at and continuation_job_id. When an open row is
   * missing (another caller handled it), nothing is queued. The caller gives the LAST job of the continuation chain as the origin.
   * `kind: 'worker'` is the worker report (agent_workers): the same rules as the file follow-up. `workerReport` names the worker row: in the SAME
   * transaction its report_state becomes 'sent' and report_job_id the new job. A row that is not 'pending' means nothing is queued.
   */
  async enqueueContinuation(input: { originJobId: string; prompt: string; workerInstanceId?: string; controlEpoch?: number; followUp?: boolean;
    kind?: 'attachment' | 'worker'; attachmentWaits?: { jobId: string; attachmentIds: readonly string[] };
    workerReport?: { workerId: string } }): Promise<AgentJobStatusProjection | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // LOCK ORDER (the global order, see PROVIDER_LOCK_ORDER): account source row, queue lock(s), provider session row, THEN the origin job row.
      // The origin is read without a lock first (it names the owner, provider and source); the job row lock comes last and the status is read again
      // under it. A shared room job takes the room queue lock and then the shared admin chat queue lock (the order of the room claim), so a `/new`
      // of that chat, which holds the chat queue lock and the provider session row and then waits for the job row, cannot cycle with this call.
      const peek = (await client.query<{ source_type: AgentJobSourceType; account_id: string | null; chat_type: ReplyConversationKey['chatType'] | null; chat_id: string | null;
        provider: AgentProvider; account_source_id: string | null }>(
        'SELECT source_type, account_id, chat_type, chat_id, provider, account_source_id FROM agent_jobs WHERE job_id = $1', [input.originJobId])).rows[0];
      if (!peek) { await client.query('ROLLBACK'); return null; }
      // The new job copies the account source of the origin (a foreign key: KEY SHARE on the source row). A removed source gives NULL below.
      await lockAccountSourceShared(client, peek.account_source_id);
      const owner = jobOwner(peek);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [queueLockKey(owner)]);
      if (peek.source_type === 'ui') {
        const sharedChat = await findSharedAdminChat(client);
        if (sharedChat) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [queueLockKey(adminChatQueueKey(sharedChat))]);
      }
      let authority: { control_epoch: string; mode: string; connection_mode: string; worker_instance_id: string | null; worker_binding_epoch: string | null } | undefined;
      if (peek.source_type === 'line') {
        authority = (await client.query<NonNullable<typeof authority>>(
          `SELECT c.control_epoch, a.mode, a.connection_mode, a.worker_instance_id, a.worker_binding_epoch
           FROM account_control c CROSS JOIN line_accounts a WHERE a.account_id = $1 AND c.singleton = true FOR SHARE OF c, a`, [peek.account_id])).rows[0];
        if (!authority) { await client.query('ROLLBACK'); return null; }
      }
      // The provider session row of the new job, locked BEFORE the origin job row. A missing row is reported where the new job needs it (below).
      let generation: number | undefined;
      if (peek.source_type === 'line' || peek.source_type === 'ui') {
        const sessionKey: SessionKey = peek.source_type === 'line'
          ? { ...(owner as ReplyConversationKey), provider: peek.provider, sourceType: 'line' }
          : (await resolveRoomSessionTarget(client, peek.provider)).key;
        await ensureSessionRow(client, sessionKey);
        const where = sessionRowWhere(sessionKey, 1);
        generation = (await client.query<{ generation: number }>(`SELECT generation FROM agent_sessions WHERE ${where.sql} FOR UPDATE`, where.params)).rows[0]?.generation;
      }
      const origin = (await client.query<{ job_id: string; provider: AgentProvider; status: AgentJob['status']; source_message_id: string | null;
        source_request_id: string | null; source_sender_id: string | null; creation_epoch: string | null; workspace_path: string; attachments: AgentStoredAttachment[] | null;
        free_mode: boolean; mcp_account_scope: string[] | null; account_source_id: string | null; direct_friend_grant_id: string | null;
        direct_friend_grant_version: string | null; room_agent_grant_id: string | null; room_agent_grant_version: string | null; task_id: string | null;
        turn_id: string | null; provider_pinned: boolean }>(
        `SELECT job_id, provider, status, source_message_id, source_request_id, source_sender_id, creation_epoch, workspace_path, attachments,
           free_mode, mcp_account_scope, account_source_id, direct_friend_grant_id, direct_friend_grant_version, room_agent_grant_id, room_agent_grant_version, task_id, turn_id,
           provider_pinned
         FROM agent_jobs WHERE job_id = $1 FOR UPDATE`, [input.originJobId])).rows[0];
      // The kinds 'attachment' (file follow-up) and 'worker' (worker report) follow the same rules: the end of a chain with an output.
      const chained = input.kind !== undefined;
      const originStatusOk = chained ? origin?.status === 'completed' || origin?.status === 'failed'
        : input.followUp ? origin?.status === 'completed' : origin?.status === 'failed' || origin?.status === 'interrupted';
      if (!origin || !originStatusOk || (chained && peek.source_type !== 'line')) { await client.query('ROLLBACK'); return null; }
      // The provider or the source of the origin changed between the read and the lock: the locks above do not cover it. No job.
      if (origin.provider !== peek.provider || origin.account_source_id !== peek.account_source_id) { await client.query('ROLLBACK'); return null; }
      if (input.followUp && (peek.source_type !== 'line' || origin.free_mode || peek.chat_type !== 'direct')) { await client.query('ROLLBACK'); return null; }
      // The failover work of this turn was cancelled: a cancelled origin is refused by the status check above (the durable guard). A `superseded`
      // pending row is refused here. The check runs under the queue lock and after the job row lock, the order of the cancel (jobs, then pending turns).
      // The file follow-up does not take the continuation slot of a failed job whose failover work still waits (same query as the superseded check).
      if (chained && origin.status === 'failed' && await failoverWaiting(client, input.originJobId)) { await client.query('ROLLBACK'); return null; }
      if (!input.followUp && !chained) {
        const waiting = await client.query<{ status: string }>(
          'SELECT status FROM agent_pending_turns WHERE origin_job_id = $1 OR active_job_id = $1 ORDER BY (origin_job_id = $1) DESC LIMIT 1', [input.originJobId]);
        if (waiting.rows[0]?.status === 'superseded') { await client.query('ROLLBACK'); return null; }
      }
      if (authority && peek.account_id !== null) {
        const controlEpoch = Number(authority.control_epoch);
        if (origin.creation_epoch === null || Number(origin.creation_epoch) !== controlEpoch
          || (input.controlEpoch !== undefined && input.controlEpoch !== controlEpoch)
          || authority.mode !== 'ACTIVE_CONTROL' || authority.connection_mode !== 'SYSTEM_LOGIN'
          || (input.workerInstanceId !== undefined && (authority.worker_instance_id !== input.workerInstanceId
            || authority.worker_binding_epoch === null || Number(authority.worker_binding_epoch) !== controlEpoch))) {
          await client.query('ROLLBACK'); return null;
        }
        if (origin.direct_friend_grant_id && (peek.chat_type === 'community' || peek.chat_type === 'thread')) {
          // A community or thread job holds the id and version of a community_member_grants row, not of a whitelist grant.
          const stillGranted = origin.source_sender_id !== null && origin.direct_friend_grant_version !== null && peek.chat_id !== null
            && await lockAndCheckAgentAuthorization(client, peek.account_id, peek.chat_type, peek.chat_id, origin.source_sender_id,
              { directGrantId: origin.direct_friend_grant_id, directGrantVersion: Number(origin.direct_friend_grant_version) });
          if (!stillGranted) { await client.query('ROLLBACK'); return null; }
        } else if (origin.direct_friend_grant_id) {
          const grant = await client.query(
            `SELECT 1 FROM line_friend_whitelist_grants WHERE grant_id = $1 AND target_mid = $2
               AND version = $3 AND state = 'ACTIVE' AND (scope_kind = 'ACCOUNT' OR (scope_kind = 'CHAT' AND chat_type = $4 AND chat_id = $5)) FOR SHARE`,
            [origin.direct_friend_grant_id, origin.source_sender_id, origin.direct_friend_grant_version, peek.chat_type, peek.chat_id]);
          if (!grant.rowCount) { await client.query('ROLLBACK'); return null; }
        }
      }
      const taken = await client.query(
        input.followUp || chained ? 'SELECT 1 FROM agent_jobs WHERE retry_of_job_id = $1'
          : 'SELECT 1 FROM agent_jobs WHERE retry_of_job_id = $1 UNION ALL SELECT 1 FROM agent_outputs WHERE job_id = $1', [input.originJobId]);
      if (taken.rowCount) { await client.query('ROLLBACK'); return null; }
      if (generation === undefined && (peek.source_type === 'line' || peek.source_type === 'ui')) throw new Error('Agent session row missing');
      const newJobId = randomUUID();
      // A UI or schedule job names its request id, and the index of that id is unique. The new id keeps the schedule prefix.
      const requestId = origin.source_request_id === null ? null : `${origin.source_request_id}:continue:${newJobId}`;
      const inserted = await client.query<StatusProjectionRow>(
        `INSERT INTO agent_jobs (job_id, account_id, chat_type, chat_id, provider, source_type, source_message_id, source_request_id, prompt,
           workspace_path, generation, status, creation_epoch, attachments, source_sender_id, direct_friend_grant_id, direct_friend_grant_version,
           room_agent_grant_id, room_agent_grant_version, free_mode, retry_of_job_id, mcp_account_scope, account_source_id, task_id, turn_id, provider_pinned)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'queued', $12, $13::jsonb, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)
         RETURNING ${statusProjectionColumns}`,
        [newJobId, peek.account_id, peek.chat_type, peek.chat_id, origin.provider, peek.source_type, origin.source_message_id, requestId, input.prompt,
          origin.workspace_path, generation ?? 0, origin.creation_epoch, JSON.stringify(origin.attachments ?? []), origin.source_sender_id,
          origin.direct_friend_grant_id, origin.direct_friend_grant_version, origin.room_agent_grant_id, origin.room_agent_grant_version,
          origin.free_mode, input.originJobId, origin.mcp_account_scope, origin.account_source_id, origin.task_id, origin.turn_id, origin.provider_pinned]);
      if (input.attachmentWaits) {
        // The wait rows and the new job are one unit: a row that another caller handled meanwhile means no job.
        const ids = [...new Set(input.attachmentWaits.attachmentIds)];
        const marked = await client.query(
          `UPDATE agent_attachment_waits SET handled_at = now(), continuation_job_id = $1::uuid
            WHERE job_id = $2::uuid AND attachment_id = ANY($3::uuid[]) AND handled_at IS NULL`,
          [newJobId, input.attachmentWaits.jobId, ids]);
        if (marked.rowCount !== ids.length) { await client.query('ROLLBACK'); return null; }
      }
      if (input.workerReport) {
        // The worker row and the new job are one unit: a row that is not pending any more (reported before, or cancelled) means no job.
        const reported = await client.query(
          `UPDATE agent_workers SET report_state = 'sent', report_job_id = $1::uuid
            WHERE worker_id = $2::uuid AND kind = 'app_worker' AND report_state = 'pending'`,
          [newJobId, input.workerReport.workerId]);
        if (reported.rowCount !== 1) { await client.query('ROLLBACK'); return null; }
      }
      await client.query('COMMIT');
      return inserted.rows[0] ? toStatusProjection(inserted.rows[0]) : null;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Clears the stored provider session id of one session row. One UPDATE; it matches only when the key, the generation and the
   * expected id are all current, so a newer bound session is never cleared. Returns true when a row changed.
   */
  async clearExternalSession(key: SessionKey | LineChatSessionKey, generation: number, expectedExternalSessionId: string): Promise<boolean> {
    const accountId = 'accountId' in key ? key.accountId : undefined;
    const result = accountId === null
      ? await this.pool.query(
        `UPDATE agent_sessions SET external_session_id = NULL, updated_at = now()
         WHERE provider = $1 AND generation = $2 AND source_type = 'ui' AND external_session_id = $3`,
        [key.provider, generation, expectedExternalSessionId],
      )
      : accountId === undefined
        // A resident process names its chat without an account. The generation and the expected id still have to match.
        ? await this.pool.query(
          `UPDATE agent_sessions SET external_session_id = NULL, updated_at = now()
           WHERE chat_type = $1 AND chat_id = $2 AND provider = $3 AND generation = $4 AND source_type = 'line' AND external_session_id = $5`,
          [(key as LineChatSessionKey).chatType, (key as LineChatSessionKey).chatId, key.provider, generation, expectedExternalSessionId],
        )
        : await this.pool.query(
          `UPDATE agent_sessions SET external_session_id = NULL, updated_at = now()
           WHERE ${agentSessionWhere(1)} AND generation = $6 AND external_session_id = $7`,
          [...agentSessionParams({ ...(key as ReplyConversationKey & { provider: AgentProvider; sourceType?: 'line' | 'ui' }), accountId }), generation, expectedExternalSessionId],
        );
    return (result.rowCount ?? 0) > 0;
  }

  async resetGeneration(key: SessionKey): Promise<{ generation: number; cancelledJobIds: string[]; cancelledJobs: AgentJobStatusProjection[] }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (key.accountId === null) {
        // The shared Agent room: one UI session per provider, no account or chat.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(['agent-room', key.provider])]);
        await client.query("INSERT INTO agent_sessions (provider, source_type) VALUES ($1, 'ui') ON CONFLICT (provider) WHERE source_type = 'ui' DO NOTHING", [key.provider]);
        const roomSession = await client.query<{ generation: number }>(
          `UPDATE agent_sessions SET generation = generation + 1, external_session_id = NULL, updated_at = now()
           WHERE provider = $1 AND source_type = 'ui' RETURNING generation`, [key.provider]);
        const roomGeneration = roomSession.rows[0]?.generation;
        if (roomGeneration === undefined) throw new Error('Session reset failed');
        // Lock order matches the LINE-side resets: every session row first, then job rows.
        // While shared, "new conversation" in the room also starts a new admin-direct conversation (one memory).
        const shared = await findSharedAdminChat(client);
        const sharedKey = shared ? { ...adminChatQueueKey(shared), provider: key.provider, sourceType: 'line' as const } : null;
        if (sharedKey) {
          await ensureSessionRow(client, sharedKey);
          await client.query(
            `UPDATE agent_sessions SET generation = generation + 1, external_session_id = NULL, updated_at = now()
             WHERE ${agentSessionWhere(1)}`, agentSessionParams(sharedKey));
        }
        // Room jobs of this provider are all superseded: they were stamped with the generation of whichever session was
        // their target, so comparing generations across the two sessions would be meaningless.
        const roomCancelled = await transitionAgentJobStatus(client, 'cancelled',
          "source_type = 'ui' AND provider = $1 AND status IN ('queued', 'running')", [key.provider]);
        if (sharedKey) {
          roomCancelled.push(...await transitionAgentJobStatus(client, 'cancelled',
            "account_id = $1 AND chat_type = $2 AND chat_id = $3 AND provider = $4 AND source_type = 'line' AND status IN ('queued', 'running')",
            [sharedKey.accountId, sharedKey.chatType, sharedKey.chatId, sharedKey.provider]));
        }
        // The failover work that waits goes with the jobs (the one rule of cancelWaitingFailoverWork): the room, and the shared admin chat.
        // All jobs of all scopes first, all pending turns last (supersedePendingTurns).
        const pendingScopes: FailoverScope[] = [];
        roomCancelled.push(...await this.cancelWaitingFailoverWork(client, { room: [key.provider] }, pendingScopes));
        if (sharedKey) roomCancelled.push(...await this.cancelWaitingFailoverWork(client, { chat: { accountId: sharedKey.accountId!, chatType: sharedKey.chatType!, chatId: sharedKey.chatId! }, provider: key.provider }, pendingScopes));
        await this.supersedePendingTurns(client, pendingScopes);
        await client.query('COMMIT');
        return { generation: roomGeneration, cancelledJobIds: roomCancelled.map((row) => row.jobId), cancelledJobs: roomCancelled };
      }
      // A LINE chat: the queue lock of the chat first (the lock order), so the worker cancel below cannot pass a start_worker insert.
      if ((key.sourceType ?? 'line') === 'line') await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [queueLockKey({ accountId: key.accountId, chatType: key.chatType, chatId: key.chatId })]);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([key.chatType, key.chatId, key.provider, key.sourceType ?? 'line'])]);
      await ensureAgentSessionRow(client, key);
      const session = await client.query<{ generation: number }>(
        `UPDATE agent_sessions SET generation = generation + 1, external_session_id = NULL, updated_at = now()
         WHERE ${agentSessionWhere(1)} RETURNING generation`, agentSessionParams(key));
      const generation = session.rows[0]?.generation;
      if (generation === undefined) throw new Error('Session reset failed');
      const cancelled = await transitionAgentJobStatus(client, 'cancelled',
        "account_id = $1 AND chat_type = $2 AND chat_id = $3 AND provider = $4 AND source_type = $6 AND generation < $5 AND status IN ('queued', 'running')",
        [key.accountId, key.chatType, key.chatId, key.provider, generation, key.sourceType ?? 'line']);
      if ((key.sourceType ?? 'line') === 'line') {
        // The failover work of this chat and provider that waits is cancelled with its jobs (the one rule of cancelWaitingFailoverWork).
        // All jobs of all scopes first (the chat, the shared room), all pending turns last.
        const pendingScopes: FailoverScope[] = [];
        cancelled.push(...await this.cancelChatWorkers(client, { accountId: key.accountId!, chatType: key.chatType!, chatId: key.chatId! }));
        cancelled.push(...await this.cancelWaitingFailoverWork(client, { chat: { accountId: key.accountId!, chatType: key.chatType!, chatId: key.chatId! }, provider: key.provider }, pendingScopes));
        cancelled.push(...await this.cancelRoomJobsIfShared(client, key, [key.provider], pendingScopes));
        await this.supersedePendingTurns(client, pendingScopes);
      }
      await client.query('COMMIT');
      return { generation, cancelledJobIds: cancelled.map((row) => row.jobId), cancelledJobs: cancelled };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * A reset of the admin's direct chat also ends the room's context (they share one provider session). Room jobs were
   * stamped with the generation of whichever session was their target, so every queued or running room job of the
   * affected providers is cancelled, exactly as a room reset cancels them. Any other chat is untouched.
   */
  private async cancelRoomJobsIfShared(client: PoolClient, chat: { accountId: string | null; chatType: string | null; chatId: string | null },
    providers: readonly AgentProvider[], pending?: FailoverScope[]): Promise<AgentJobStatusProjection[]> {
    if (chat.accountId === null || chat.chatType !== 'direct') return [];
    const shared = await findSharedAdminChat(client);
    if (!shared || shared.accountId !== chat.accountId || shared.adminMid !== chat.chatId) return [];
    const jobs = await transitionAgentJobStatus(client, 'cancelled',
      "source_type = 'ui' AND provider = ANY($1::text[]) AND status IN ('queued', 'running')", [[...providers]]);
    // The work of the room includes its failover work that waits (the one rule of cancelWaitingFailoverWork).
    jobs.push(...await this.cancelWaitingFailoverWork(client, { room: providers }, pending));
    return jobs;
  }

  /**
   * Cancels the queued and running jobs of the shared Agent room while the room shares this direct chat (the admin chat): `/new` and the UI new
   * session end the context of the room too. Nothing for another chat. The caller holds the queue lock and the provider session rows of the chat
   * (lockChatProviderSessions), so the order stays queue lock, Session, agent_sessions, jobs.
   */
  async cancelSharedRoomJobs(client: PoolClient, key: { accountId: string; chatId: string }, pending?: FailoverScope[]): Promise<AgentJobStatusProjection[]> {
    return this.cancelRoomJobsIfShared(client, { accountId: key.accountId, chatType: 'direct', chatId: key.chatId }, [...AgentProviderSchema.options], pending);
  }

  /**
   * The provider session generation + 1 of one direct chat, for every provider, inside the caller's transaction (the generation is the value
   * in agent_sessions). The close of a Session (`/new`) calls it in the transaction that closes the Session, so the
   * generation changes if and only if the Session closes. It cancels no job and stops no process: that is `resetChat` after the commit.
   * A job claim needs `agent_sessions.generation = agent_jobs.generation`, and a resident process and a resume id are bound to a generation,
   * so a process of an older generation never serves a message of the next Session.
   * With `commandMessageId` the same transaction marks the route of the `/new` command as applied (message_routes.generation_applied_at, the
   * field that `resetConversationForMessage` uses for its idempotency): one `/new` is one increment, the reset that follows cancels the old jobs
   * and does not raise the generation again. Returns the OLD generation of each provider session.
   */
  async bumpConversationGeneration(client: PoolClient, key: { accountId: string; chatId: string }, commandMessageId?: string): Promise<Partial<Record<AgentProvider, number>>> {
    // Lock order: the queue lock of the chat first (a caller that holds the Session row took it before, see withSessionLock queueLock), then
    // the provider session rows. The lock is the same as the one of `claimNext`; a second request in the same transaction does nothing.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [chatQueueLockKey(key.accountId, key.chatId)]);
    const retired: Partial<Record<AgentProvider, number>> = {};
    for (const provider of PROVIDER_LOCK_ORDER) {
      const sessionKey = { accountId: key.accountId, chatType: 'direct' as const, chatId: key.chatId, provider, sourceType: 'line' as const };
      await ensureAgentSessionRow(client, sessionKey);
      const updated = await client.query<{ generation: number }>(
        `UPDATE agent_sessions SET generation = generation + 1, external_session_id = NULL, updated_at = now()
         WHERE ${agentSessionWhere(1)} RETURNING generation`, agentSessionParams(sessionKey));
      if (updated.rows[0]) retired[provider] = updated.rows[0].generation - 1;
    }
    if (commandMessageId) {
      await client.query(
        "UPDATE message_routes SET generation_applied_at = now() WHERE account_id = $1 AND message_id = $2 AND action = 'new' AND generation_applied_at IS NULL",
        [key.accountId, commandMessageId]);
    }
    return retired;
  }

  /**
   * The current generation of the Claude session that a resident process belongs to: the LINE session of a chat (`chat`), or the own session of
   * the Agent room (`null`). 0 when the session has no row. A resident process whose key generation is below it belongs to a retired generation.
   */
  async currentResidentGeneration(chat: { chatType: string; chatId: string } | null): Promise<number> {
    const row = (await (chat === null
      ? this.pool.query<{ generation: number }>("SELECT generation FROM agent_sessions WHERE provider = 'claude' AND source_type = 'ui'")
      : this.pool.query<{ generation: number }>(
        "SELECT generation FROM agent_sessions WHERE chat_type = $1 AND chat_id = $2 AND provider = 'claude' AND source_type = 'line'", [chat.chatType, chat.chatId]))).rows[0];
    return row?.generation ?? 0;
  }

  /**
   * The application of a LINE `/new` for a chat that has no Session (a group or room chat, or a direct chat without the conversation runtime), as one
   * transaction (queue lock, then the reset lock, provider sessions, jobs): it raises the generation of every provider session once, cancels the queued
   * and running jobs of the chat (and the room jobs while the room shares the chat), marks the route and records the applied command with the cancelled
   * job ids. A direct chat with a Session is applied by ConversationService.closeForCommand in one transaction with the Session close and the same record.
   * A retry (the route is marked) cancels and raises nothing: `already_applied` returns the recorded jobs, which the caller only stops physically.
   * `stale`: the route is not a current `/new` of this chat.
   */
  async resetConversationForMessage(key: ReplyConversationKey, messageId: string): Promise<{ result: 'applied' | 'already_applied' | 'stale'; cancelledJobIds: string[]; cancelledJobs: AgentJobStatusProjection[];
    /** True when the jobs are recorded with an applied command. False for a command from before the upgrade: the caller stops no resident process then. */
    recorded: boolean }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // The queue lock is the first lock of the lock order (see chatQueueLockKey): the same lock as the claim and the Session close.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [queueLockKey(key)]);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([key.accountId, key.chatType, key.chatId])]);
      const authority = await client.query<{ control_epoch: string; mode: string }>(
        `SELECT c.control_epoch, a.mode FROM account_control c JOIN line_accounts a ON a.account_id = $1
         WHERE c.singleton = true FOR SHARE OF c, a`, [key.accountId],
      );
      const route = await client.query<{ action: string; generation_applied_at: Date | null; creation_epoch: string | null }>(
        `SELECT r.action, r.generation_applied_at, r.creation_epoch FROM message_routes r
         JOIN messages m ON m.account_id = r.account_id AND m.message_id = r.message_id
         WHERE r.account_id = $1 AND m.chat_type = $2 AND m.chat_id = $3 AND r.message_id = $4 FOR UPDATE OF r`,
        [key.accountId, key.chatType, key.chatId, messageId],
      );
      const row = route.rows[0];
      if (!row || row.action !== 'new' || authority.rows[0]?.mode !== 'ACTIVE_CONTROL'
        || row.creation_epoch !== authority.rows[0]?.control_epoch) {
        await client.query('COMMIT');
        return { result: 'stale', cancelledJobIds: [], cancelledJobs: [], recorded: false };
      }
      if (row.generation_applied_at) {
        // Applied before (by the Session close in the same command, or by an earlier call): a retry cancels and raises nothing. It returns the jobs
        // that the application recorded (none for a command from before the upgrade), and the caller stops only those physically.
        const record = await readCommandRecord(client, key.accountId, messageId);
        const recorded = record?.jobIds ?? [];
        const jobs = recorded.length === 0 ? [] : (await client.query<StatusProjectionRow>(
          `SELECT ${statusProjectionColumns} FROM agent_jobs WHERE job_id = ANY($1::uuid[])`, [recorded])).rows.map(toStatusProjection);
        await client.query('COMMIT');
        return { result: 'already_applied', cancelledJobIds: jobs.map((item) => item.jobId), cancelledJobs: jobs, recorded: record !== null };
      }
      // A LINE chat only owns LINE sessions; the shared Agent room's UI sessions are not tied to any chat.
      for (const provider of PROVIDER_LOCK_ORDER) {
        const sessionKey = { accountId: key.accountId, chatType: key.chatType, chatId: key.chatId, provider, sourceType: 'line' as const };
        await ensureAgentSessionRow(client, sessionKey);
        await client.query(
          `UPDATE agent_sessions SET generation = generation + 1, external_session_id = NULL, updated_at = now()
           WHERE ${agentSessionWhere(1)}`, agentSessionParams(sessionKey));
      }
      const cancelled = await transitionAgentJobStatus(client, 'cancelled',
        "account_id = $1 AND chat_type = $2 AND chat_id = $3 AND status IN ('queued', 'running')",
        [key.accountId, key.chatType, key.chatId]);
      // The open workers of the chat go with its jobs (same transaction, queue lock held).
      cancelled.push(...await this.cancelChatWorkers(client, key));
      // All jobs of all scopes first (the chat, the shared room), all pending turns last.
      const pendingScopes: FailoverScope[] = [];
      cancelled.push(...await this.cancelWaitingFailoverWork(client, { chat: key }, pendingScopes));
      cancelled.push(...await this.cancelRoomJobsIfShared(client, key, [...AgentProviderSchema.options], pendingScopes));
      await this.supersedePendingTurns(client, pendingScopes);
      await client.query(
        'UPDATE message_routes SET generation_applied_at = now() WHERE account_id = $1 AND message_id = $2',
        [key.accountId, messageId],
      );
      await insertCommandRecord(client, { accountId: key.accountId, chatType: key.chatType, chatId: key.chatId, messageId, command: 'new', jobIds: cancelled.map((item) => item.jobId) });
      await client.query('COMMIT');
      return { result: 'applied', cancelledJobIds: cancelled.map((item) => item.jobId), cancelledJobs: cancelled, recorded: true };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  /**
   * Room jobs and admin-direct LINE jobs share one provider session, so they must never run together. Both claims
   * check the other side's `running` row while holding the advisory lock of the admin-direct chat's queue key: the room
   * claim takes it after the room lock (room -> chat), the LINE claim already holds it as its own queue lock. Whoever
   * holds the lock checks and marks `running` in one transaction, so a check can never miss a concurrent claim. Lock
   * order stays account_control -> line_accounts rows: these are advisory locks plus plain reads, no row locks on accounts.
   */
  async claimNext(key: AgentQueueKey, options: { foldQueued?: boolean } = {}): Promise<ClaimedAgentJob | null> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await this.claimNextOnce(key, options);
      if (result !== 'retry') return result;
    }
    return null;
  }

  private async claimNextOnce(key: AgentQueueKey, options: { foldQueued?: boolean }): Promise<ClaimedAgentJob | null | 'retry'> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [queueLockKey(key)]);
      let shared: SharedAdminChat | null = null;
      // The locked room session rows by provider (the room branch only).
      const roomSessions = new Map<AgentProvider, { sessionKey: SessionKey; sessionGeneration: number }>();
      let chatSession: { session_id: string; state: string; active_turn_id: string | null } | null = null;
      let candidate;
      if (isAgentScheduleQueueKey(key)) {
        // Scheduled runs: their own queue, one running at a time, independent of the room, every LINE chat and every session.
        candidate = await client.query<JobRow>(
          `SELECT ${jobColumns}
           FROM agent_jobs j WHERE j.source_type = 'schedule' AND j.status = 'queued' AND j.folded_into IS NULL
             AND NOT EXISTS (SELECT 1 FROM agent_jobs running WHERE running.source_type = 'schedule' AND running.status = 'running')
           ORDER BY j.queue_position FOR UPDATE SKIP LOCKED LIMIT 1`);
      } else if (isAgentTaskQueueKey(key)) {
        // Task runs: their own queue, one running at a time (agent_jobs_one_running_task_idx), no session read at the claim.
        candidate = await client.query<JobRow>(
          `SELECT ${jobColumns}
           FROM agent_jobs j WHERE j.source_type = 'task' AND j.status = 'queued' AND j.folded_into IS NULL
             AND NOT EXISTS (SELECT 1 FROM agent_jobs running WHERE running.source_type = 'task' AND running.status = 'running')
           ORDER BY j.queue_position FOR UPDATE SKIP LOCKED LIMIT 1`);
      } else if (isAgentWorkerQueueKey(key)) {
        // App worker runs: their own queue, at most AGENT_WORKER_LIMITS.running at the same time, no session read at the claim.
        // The count is read under the queue lock of the worker queue, so two claims never pass the limit together.
        candidate = await client.query<JobRow>(
          `SELECT ${jobColumns}
           FROM agent_jobs j WHERE j.source_type = 'worker' AND j.status = 'queued' AND j.folded_into IS NULL
             AND (SELECT count(*) FROM agent_jobs running WHERE running.source_type = 'worker' AND running.status = 'running') < ${AGENT_WORKER_LIMITS.running}
           ORDER BY j.queue_position FOR UPDATE SKIP LOCKED LIMIT 1`);
      } else if (key.accountId === null) {
        shared = await findSharedAdminChat(client);
        if (shared) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [queueLockKey(adminChatQueueKey(shared))]);
        // The shared Agent room: account-less UI jobs bypass ACTIVE_CONTROL and the control epoch; one runs at a time,
        // and none while the admin-direct chat it shares a session with has a running LINE job.
        const roomCandidateFrom = `FROM agent_jobs j WHERE j.source_type = 'ui' AND j.status = 'queued' AND j.folded_into IS NULL
             AND NOT EXISTS (SELECT 1 FROM agent_jobs running WHERE running.source_type = 'ui' AND running.status = 'running')
             AND ($1::text IS NULL OR NOT EXISTS (SELECT 1 FROM agent_jobs line_running WHERE line_running.source_type = 'line'
               AND line_running.status = 'running' AND line_running.account_id = $1 AND line_running.chat_type = 'direct' AND line_running.chat_id = $2))`;
        const roomParams = [shared?.accountId ?? null, shared?.adminMid ?? null];
        // LOCK ORDER (see PROVIDER_LOCK_ORDER): the provider session rows are resolved, created and locked BEFORE any candidate job row is locked.
        // A plain read (no lock) lists the DISTINCT providers of ALL room candidates. The row of each of them is ensured and locked in the provider
        // lock order. The locked read below then takes the first free candidate of any of these providers, in queue order, so a candidate that another
        // transaction holds (a cancel) never makes the claim wait for, or give up on, the next job.
        const providers = (await client.query<{ provider: AgentProvider }>(`SELECT DISTINCT j.provider ${roomCandidateFrom}`, roomParams))
          .rows.map((item) => item.provider).sort(compareProviderLockOrder);
        if (providers.length === 0) {
          await client.query('COMMIT');
          return null;
        }
        for (const provider of providers) {
          const sessionKey = roomSessionTarget(shared, provider).key;
          await ensureSessionRow(client, sessionKey);
          roomSessions.set(provider, { sessionKey, sessionGeneration: await readSessionGeneration(client, sessionKey, true) });
        }
        candidate = await client.query<JobRow>(`SELECT ${jobColumns} ${roomCandidateFrom} ORDER BY j.queue_position FOR UPDATE SKIP LOCKED LIMIT 1`, roomParams);
      } else {
        // Lock order: the Session row of the chat first, then the job row (ConversationService locks in the same order).
        // The Session is read here so that the claim of a Turn job can set it to processing in this transaction.
        if (key.chatType === 'direct') {
          chatSession = (await client.query<{ session_id: string; state: string; active_turn_id: string | null }>(
            'SELECT session_id, state, active_turn_id FROM conversation_sessions WHERE account_id = $1 AND chat_id = $2 AND closed_at IS NULL FOR UPDATE',
            [key.accountId, key.chatId])).rows[0] ?? null;
        }
        const sharedChat = key.chatType === 'direct' ? await findSharedAdminChat(client) : null;
        const sharesWithRoom = sharedChat !== null && sharedChat.accountId === key.accountId && sharedChat.adminMid === key.chatId;
        candidate = await client.query<JobRow>(
          `SELECT ${jobColumns}
           FROM agent_jobs j WHERE j.account_id = $1 AND j.chat_type = $2 AND j.chat_id = $3 AND j.status = 'queued'
             AND j.folded_into IS NULL AND j.source_type = 'line' AND EXISTS (
               SELECT 1 FROM line_accounts a, account_control c
               WHERE a.account_id = j.account_id AND a.mode = 'ACTIVE_CONTROL'
                 AND c.singleton = true AND c.control_epoch = j.creation_epoch
             )
             AND NOT EXISTS (SELECT 1 FROM agent_jobs running WHERE running.account_id = j.account_id AND running.chat_type = j.chat_type AND running.chat_id = j.chat_id AND running.status = 'running')
             AND (NOT $4::boolean OR NOT EXISTS (SELECT 1 FROM agent_jobs ui_running WHERE ui_running.source_type = 'ui' AND ui_running.status = 'running'))
           ORDER BY j.queue_position FOR UPDATE SKIP LOCKED LIMIT 1`,
          [key.accountId, key.chatType, key.chatId, sharesWithRoom],
        );
      }
      const row = candidate.rows[0];
      if (!row) {
        await client.query('COMMIT');
        return null;
      }
      // A room candidate whose provider has no locked session row (a job of a new provider was inserted between the two reads) must not run
      // under another row: the claim starts again. This is the rare case only.
      if (row.source_type === 'ui' && !roomSessions.has(row.provider)) {
        await client.query('ROLLBACK');
        return 'retry';
      }
      const claimed = await transitionAgentJobStatus(client, 'running', 'job_id = $1 AND status = \'queued\'', [row.job_id]);
      // A room job learns its session here: the row was ensured and locked before the job row, so the target cannot differ between claim and bind.
      let session: { sessionKey: SessionKey; sessionGeneration: number } | undefined;
      if (row.source_type === 'ui') session = roomSessions.get(row.provider)!;
      // A Turn job moves the Session of its Turn to processing with this job as active job, in the claim transaction.
      // A job whose Turn is not the active Turn (a late continuation after the Turn ended) runs and leaves the Session as it is.
      // A continuation of the active Turn takes the Session over from the job before it.
      if (row.turn_id && chatSession && chatSession.active_turn_id === row.turn_id
        && ['queued', 'processing', 'responding', 'interrupting'].includes(chatSession.state)) {
        const owner = (await client.query<{ session_id: string }>('SELECT session_id FROM conversation_turns WHERE turn_id = $1', [row.turn_id])).rows[0];
        if (owner?.session_id === chatSession.session_id) {
          await client.query("UPDATE conversation_sessions SET state = 'processing', active_job_id = $2, last_activity_at = now() WHERE session_id = $1",
            [chatSession.session_id, row.job_id]);
        }
      }
      // One Turn is one job: a job with a turn_id folds no follower (and is never folded, see foldDeferredFollowers).
      const foldedJobs = row.source_type === 'line' && !row.turn_id ? await this.foldDeferredFollowers(client, row.job_id, options.foldQueued === true) : [];
      await client.query('COMMIT');
      const committed = claimed[0];
      if (!committed) throw new Error('Claimed job projection missing');
      return { ...toAgentJob({ ...row, status: committed.status }), status: committed.status, revision: committed.revision, ...session,
        ...(foldedJobs.length > 0 ? { foldedJobs } : {}) };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * CliTalkAgent R2 drain: messages that arrive while a turn runs are joined into ONE follow-up turn. A claimed LINE job is
   * "deferred" when it was created before the latest end of another job of its chat (it waited while a turn ran); the owner,
   * a job that did not wait, folds nothing. A deferred lead folds the later queued jobs of the same chat, sender, provider,
   * generation and creation epoch (not free mode). Runs in the claim transaction, under the chat queue lock.
   * With `foldQueued` (the direct turn gate released a held turn) the lead folds the queued followers also when it did not wait.
   */
  private async foldDeferredFollowers(client: PoolClient, leadJobId: string, foldQueued = false): Promise<FoldedAgentJob[]> {
    const folded = await client.query<{ job_id: string; prompt: string; source_message_id: string | null; queue_position: string }>(
      `UPDATE agent_jobs f SET folded_into = lead.job_id
       FROM agent_jobs lead
       WHERE lead.job_id = $1 AND lead.source_type = 'line' AND lead.free_mode = false AND lead.source_sender_id IS NOT NULL
         AND lead.turn_id IS NULL AND f.turn_id IS NULL
         AND ($2::boolean OR lead.created_at < (SELECT max(d.completed_at) FROM agent_jobs d
           WHERE d.account_id = lead.account_id AND d.chat_type = lead.chat_type AND d.chat_id = lead.chat_id
             AND d.source_type = 'line' AND d.job_id <> lead.job_id AND d.completed_at IS NOT NULL))
         AND f.status = 'queued' AND f.folded_into IS NULL AND f.job_id <> lead.job_id
         AND f.source_type = 'line' AND f.free_mode = false
         AND f.account_id = lead.account_id AND f.chat_type = lead.chat_type AND f.chat_id = lead.chat_id
         AND f.provider = lead.provider AND f.generation = lead.generation
         AND (NOT f.provider_pinned OR lead.provider_pinned)
         AND f.creation_epoch IS NOT DISTINCT FROM lead.creation_epoch
         AND f.source_sender_id = lead.source_sender_id
         AND f.created_at > lead.created_at AND f.queue_position > lead.queue_position
       RETURNING f.job_id, f.prompt, f.source_message_id, f.queue_position::text AS queue_position`, [leadJobId, foldQueued]);
    return folded.rows.sort((a, b) => (BigInt(a.queue_position) < BigInt(b.queue_position) ? -1 : 1))
      .map((item) => ({ jobId: item.job_id, prompt: item.prompt, sourceMessageId: item.source_message_id, queuePosition: item.queue_position }));
  }

  /**
   * The lead of folded jobs reached a terminal status: each still-queued follower takes the same status in one transaction.
   * A completed lead gives each follower an output with the lead's final text and NO delivery (the lead delivers the one reply).
   * Returns the follower projections; empty while the lead is not terminal.
   */
  async settleFolded(leadJobId: string): Promise<AgentJobStatusProjection[]> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const settled = await this.settleFoldedIn(client, leadJobId);
      await client.query('COMMIT');
      return settled;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  private async settleFoldedIn(client: PoolClient, leadJobId: string): Promise<AgentJobStatusProjection[]> {
    const lead = await client.query<{ status: AgentJob['status'] }>('SELECT status FROM agent_jobs WHERE job_id = $1 FOR UPDATE', [leadJobId]);
    const status = lead.rows[0]?.status;
    if (!status || !(FOLD_TERMINAL_STATUSES as readonly string[]).includes(status)) return [];
    const followers = await client.query<{ job_id: string }>(
      "SELECT job_id FROM agent_jobs WHERE folded_into = $1 AND status = 'queued' ORDER BY queue_position FOR UPDATE", [leadJobId]);
    if (followers.rows.length === 0) return [];
    if (status === 'completed') {
      await client.query(
        `INSERT INTO agent_outputs (job_id, final_text)
         SELECT f.job_id, o.final_text FROM agent_jobs f JOIN agent_outputs o ON o.job_id = $1
         WHERE f.folded_into = $1 AND f.status = 'queued' ON CONFLICT (job_id) DO NOTHING`, [leadJobId]);
    }
    return transitionAgentJobStatus(client, status, "folded_into = $1 AND status = 'queued'", [leadJobId]);
  }

  /** A job leaves its fold: it is its own lead again (retry) and its own queued followers run as normal jobs. */
  private async releaseFold(jobId: string): Promise<void> {
    await this.pool.query("UPDATE agent_jobs SET folded_into = NULL WHERE job_id = $1 OR (folded_into = $1 AND status = 'queued')", [jobId]);
  }

  async listQueuedConversations(limit = 256): Promise<AgentQueueKey[]> {
    const result = await this.pool.query<{ account_id: string | null; chat_type: ReplyConversationKey['chatType'] | 'schedule' | 'task' | 'worker' | null; chat_id: string | null }>(
      queuedConversationDiscoverySql, [Math.max(1, Math.min(256, Math.floor(limit)))],
    );
    return result.rows.map((row): AgentQueueKey => {
      if (row.account_id === null || row.chat_type === null || row.chat_id === null) {
        return row.chat_type === 'schedule' ? AGENT_SCHEDULE_QUEUE_KEY : row.chat_type === 'task' ? AGENT_TASK_QUEUE_KEY : row.chat_type === 'worker' ? AGENT_WORKER_QUEUE_KEY : AGENT_ROOM_KEY;
      }
      return { accountId: row.account_id, chatType: row.chat_type === 'schedule' || row.chat_type === 'task' || row.chat_type === 'worker' ? 'direct' : row.chat_type, chatId: row.chat_id };
    });
  }

  /** True when the chat has a queued LINE job that is not folded into another job (a free-mode job does not count). Read only. */
  async hasQueuedLineJobs(key: ReplyConversationKey): Promise<boolean> {
    const result = await this.pool.query<{ found: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM agent_jobs
        WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3 AND source_type = 'line'
          AND free_mode = false AND status = 'queued' AND folded_into IS NULL) AS found`,
      [key.accountId, key.chatType, key.chatId]);
    return result.rows[0]?.found === true;
  }

  async appendEvent(jobId: string, event: AgentEvent): Promise<void> {
    await this.pool.query('INSERT INTO agent_events (job_id, event) VALUES ($1, $2::jsonb)', [jobId, JSON.stringify(event)]);
  }

  async getJob(jobId: string): Promise<AgentJob | null> {
    const result = await this.pool.query<JobRow>(`SELECT ${jobColumns} FROM agent_jobs WHERE job_id = $1`, [jobId]);
    return result.rows[0] ? toAgentJob(result.rows[0]) : null;
  }

  /** True when a queued or running job continues the job (a continuation, a follow-up turn or a failover job). The Turn of the job is not over then. */
  async hasContinuation(jobId: string): Promise<boolean> {
    return (await this.findContinuation(jobId)) !== null;
  }

  /** True when `jobId` is a later job of the continuation chain of `ancestorId` (retry_of_job_id, directly or through other jobs). */
  async isDescendant(jobId: string, ancestorId: string): Promise<boolean> {
    if (jobId === ancestorId) return false;
    const result = await this.pool.query(
      `WITH RECURSIVE chain AS (
         SELECT job_id, retry_of_job_id, 0 AS depth FROM agent_jobs WHERE job_id = $1
         UNION ALL
         SELECT j.job_id, j.retry_of_job_id, c.depth + 1 FROM agent_jobs j JOIN chain c ON j.job_id = c.retry_of_job_id WHERE c.depth < 64
       ) SELECT 1 FROM chain WHERE job_id = $2 LIMIT 1`, [jobId, ancestorId]);
    return (result.rowCount ?? 0) > 0;
  }

  /** The queued or running job that continues the job, or null. */
  async findContinuation(jobId: string): Promise<{ jobId: string; status: AgentJob['status'] } | null> {
    const result = await this.pool.query<{ job_id: string; status: AgentJob['status'] }>(
      "SELECT job_id, status FROM agent_jobs WHERE retry_of_job_id = $1 AND status IN ('queued', 'running') ORDER BY created_at DESC LIMIT 1", [jobId]);
    return result.rows[0] ? { jobId: result.rows[0].job_id, status: result.rows[0].status } : null;
  }

  /**
   * True while failover work waits for the job (from stored state only): an agent_pending_turns row of the job that is still `pending`,
   * or, with `rateLimit`, the job failed with PROVIDER_RATE_LIMITED (the retry timer makes the continuation later). The wait counts for
   * `windowMs` after the last change of the row or the end of the job; after that it has expired. An exhausted, completed, replaying or
   * superseded row is not a wait (replaying has its own queued job).
   */
  async hasFailoverWait(jobId: string, options: { rateLimit: boolean; windowMs: number }): Promise<boolean> {
    const pending = await this.pool.query(
      `SELECT 1 FROM agent_pending_turns WHERE (origin_job_id = $1 OR active_job_id = $1) AND status = 'pending'
         AND updated_at > now() - ($2::double precision * interval '1 millisecond') LIMIT 1`, [jobId, options.windowMs]);
    if ((pending.rowCount ?? 0) > 0) return true;
    if (!options.rateLimit) return false;
    const limited = await this.pool.query(
      `SELECT 1 FROM agent_jobs j WHERE j.job_id = $1 AND j.status = 'failed'
         AND j.completed_at > now() - ($2::double precision * interval '1 millisecond')
         AND EXISTS (SELECT 1 FROM agent_events e WHERE e.job_id = j.job_id AND e.event->>'type' = 'failed' AND e.event->>'code' = 'PROVIDER_RATE_LIMITED')
       LIMIT 1`, [jobId, options.windowMs]);
    return (limited.rowCount ?? 0) > 0;
  }

  /** The MID of the person who sent the LINE message that started the job, or null. */
  async getJobSender(jobId: string): Promise<string | null> {
    const result = await this.pool.query<{ source_sender_id: string | null }>(
      `SELECT source_sender_id FROM agent_jobs WHERE job_id = $1 AND source_type = 'line'`, [jobId]);
    return result.rows[0]?.source_sender_id || null;
  }

  /**
   * The inbound LINE messages that a job answers, oldest first: the messages of its Turn (same account and chat), or for a job with no Turn
   * its source message. The first one is the default subject of the replies of the job. An empty list means the job has no known message.
   */
  async listJobMessageIds(jobId: string): Promise<string[]> {
    const job = (await this.pool.query<{ turn_id: string | null; source_message_id: string | null }>(
      `SELECT turn_id, source_message_id FROM agent_jobs WHERE job_id = $1 AND source_type = 'line'`, [jobId])).rows[0];
    if (!job) return [];
    if (!job.turn_id) return job.source_message_id ? [job.source_message_id] : [];
    const rows = (await this.pool.query<{ message_id: string }>(
      `SELECT cm.message_id FROM conversation_messages cm JOIN agent_jobs j ON j.turn_id = cm.turn_id AND j.account_id = cm.account_id AND j.chat_id = cm.chat_id
        WHERE j.job_id = $1 ORDER BY cm.occurred_at, cm.message_id`, [jobId])).rows;
    return rows.map((row) => row.message_id);
  }

  /**
   * Earlier turns of the queue key of a job, for the transcript preamble of a new resident process. One SELECT: jobs with the same
   * queue key (account/chat or the room), provider and session generation, created before the job and not the job itself, newest
   * 24 jobs, returned oldest first. Each job gives its prompt as a user event and, when it completed, its final text as an assistant event.
   * With `from`, the earlier jobs of that provider and generation are used instead of the job's own provider and `generation`:
   * this is the previous-generation context of a provider or source switch (see applyRoute).
   */
  async listTranscriptEvents(input: { jobId: string; generation: number; from?: { provider: AgentProvider; generation: number } }): Promise<TranscriptEvent[]> {
    const result = await this.pool.query<{ job_id: string; folded_into: string | null; prompt: string; final_text: string | null }>(
      `SELECT j.job_id, j.folded_into, j.prompt, o.final_text
       FROM agent_jobs c
       JOIN agent_jobs j ON j.source_type = c.source_type AND j.account_id IS NOT DISTINCT FROM c.account_id
         AND j.chat_type IS NOT DISTINCT FROM c.chat_type AND j.chat_id IS NOT DISTINCT FROM c.chat_id
         AND j.provider = COALESCE($3::text, c.provider) AND j.generation = $2 AND j.job_id <> c.job_id
         AND (j.created_at, j.queue_position) < (c.created_at, c.queue_position)
       LEFT JOIN agent_jobs lead ON lead.job_id = j.folded_into
       LEFT JOIN agent_outputs o ON o.job_id = j.job_id AND j.status = 'completed' AND j.folded_into IS NULL
       WHERE c.job_id = $1
       ORDER BY COALESCE(lead.created_at, j.created_at) DESC, COALESCE(lead.queue_position, j.queue_position) DESC, j.queue_position DESC
       LIMIT ${TRANSCRIPT_JOB_LIMIT}`,
      [input.jobId, input.from ? input.from.generation : input.generation, input.from?.provider ?? null]);
    const events: TranscriptEvent[] = [];
    // A folded follower has a user event only. The reply of a lead follows the user events of its followers (one turn).
    let pending: { leadId: string; text: string } | null = null;
    for (const row of result.rows.reverse()) {
      if (pending && row.folded_into !== pending.leadId) { events.push({ role: 'assistant', text: pending.text }); pending = null; }
      events.push({ role: 'user', text: row.prompt });
      if (row.final_text !== null) pending = { leadId: row.job_id, text: row.final_text };
    }
    if (pending) events.push({ role: 'assistant', text: pending.text });
    return events;
  }

  async getJobForKey(key: AgentQueueKey, jobId: string): Promise<AgentJob | null> {
    const job = await this.getJob(jobId);
    return job?.sourceType === queueKeySourceType(key) && job.accountId === key.accountId && (job.sourceType === 'schedule' || job.sourceType === 'task' || job.sourceType === 'worker' || job.chatType === key.chatType) && job.chatId === key.chatId ? job : null;
  }

  async listLineJobStatus(key: ReplyConversationKey, messageIds: readonly string[]): Promise<AgentJobStatusProjection[]> {
    if (messageIds.length > 225) throw new Error('Agent status lookup exceeds 225 message IDs');
    if (messageIds.length === 0) return [];
    const acquire = this.pool.connect();
    let acquisition: PoolClient | undefined;
    let released = false;
    let requestTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      requestTimer = setTimeout(() => {
        if (acquisition && !released) { released = true; acquisition.release(true); }
        reject(new Error('Agent status lookup timed out'));
      }, 5000);
    });
    try {
      acquisition = await Promise.race([acquire, deadline]);
      const query = (async () => {
        await acquisition.query('BEGIN');
        try {
          await acquisition.query('SET LOCAL statement_timeout = 2000');
          const result = await acquisition.query<StatusProjectionRow>(
            `SELECT ${statusProjectionColumns} FROM agent_jobs
             WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3 AND source_type = 'line'
               AND source_message_id = ANY($4::text[])`,
            [key.accountId, key.chatType, key.chatId, [...new Set(messageIds)]],
          );
          await acquisition.query('COMMIT');
          return result.rows.map(toStatusProjection);
        } catch (error) {
          await acquisition.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      })();
      return await Promise.race([query, deadline]);
    } catch (error) {
      if (!acquisition) void acquire.then((client) => client.release(true), () => undefined);
      throw error;
    } finally {
      if (requestTimer) clearTimeout(requestTimer);
      if (acquisition && !released) { released = true; acquisition.release(); }
    }
  }

  // Key comparisons use IS NOT DISTINCT FROM so the shared Agent room (NULL account/chat) and LINE chats share one path; the
  // source type (room vs schedule queue both store NULL columns) is always part of the match.
  async listJobEvents(key: AgentQueueKey, jobId: string): Promise<AgentEvent[]> {
    const result = await this.pool.query<{ event: AgentEvent }>(
      `SELECT e.event FROM agent_events e JOIN agent_jobs j ON j.job_id = e.job_id
       WHERE e.job_id = $1 AND j.account_id IS NOT DISTINCT FROM $2::text AND j.chat_type IS NOT DISTINCT FROM $3::text
         AND j.chat_id IS NOT DISTINCT FROM $4::text AND j.source_type = $5 ORDER BY e.event_id`,
      [jobId, key.accountId, keyChatType(key), key.chatId, queueKeySourceType(key)],
    );
    return result.rows.map((row) => row.event);
  }

  /**
   * Events a room job may show: the room's own jobs, or - only while the shared admin-direct chat exists - that chat's
   * LINE jobs. Any other job id yields nothing.
   */
  async listRoomJobEvents(jobId: string): Promise<AgentEvent[]> {
    const own = await this.listJobEvents(AGENT_ROOM_KEY, jobId);
    if (own.length > 0) return own;
    const shared = await findSharedAdminChat(this.pool);
    return shared ? this.listJobEvents(adminChatQueueKey(shared), jobId) : [];
  }

  async cancelJobForKey(key: AgentQueueKey, jobId: string): Promise<AgentJobStatusProjection | null> {
    const result = await transitionAgentJobStatus(this.pool, 'cancelled',
      "job_id = $1 AND account_id IS NOT DISTINCT FROM $2::text AND chat_type IS NOT DISTINCT FROM $3::text AND chat_id IS NOT DISTINCT FROM $4::text AND source_type = $5 AND status IN ('queued', 'running')",
      [jobId, key.accountId, keyChatType(key), key.chatId, queueKeySourceType(key)]);
    // A cancelled follower leaves its fold and does not stop the lead. A cancelled lead is settled with its followers by the service.
    if (result[0]) await this.pool.query('UPDATE agent_jobs SET folded_into = NULL WHERE job_id = $1', [jobId]);
    return result[0] ?? null;
  }

  async retryJobForKey(key: AgentQueueKey, jobId: string, workspacePath: string): Promise<AgentJobStatusProjection | null> {
    const projection = await this.requeueFinalJob(this.pool, key, jobId, workspacePath);
    if (projection) await this.releaseFold(jobId);
    return projection;
  }

  /**
   * Commits the send-attempt marker of the job (agent_jobs.send_tried_at) before a message of the job goes to LINE. It keeps the first time.
   * A job with the marker is never rerun by the restart settle, also when the result of the send is unknown.
   */
  async markJobSendTried(jobId: string): Promise<void> {
    await this.pool.query('UPDATE agent_jobs SET send_tried_at = COALESCE(send_tried_at, clock_timestamp()) WHERE job_id = $1', [jobId]);
  }

  /**
   * The restart rerun of an interrupted Turn job (design 12-b, section restart). The caller holds the queue lock and the Session lock of the chat
   * and passes its transaction client. The same job id goes back to queued with the same turn_id when ALL are true: the job is interrupted, it has a
   * turn_id, it was never rerun by a restart before, it made no send attempt (a reply item with send_tried_at, an interim_text event, an
   * agent_line_sends row), it called no tool with an effect outside the job (an ALLOWED mcp_agent_audit row of a tool in `effectTools`), and
   * the rules of retryJobForKey hold (no stored output, same control epoch, ACTIVE_CONTROL, current session generation).
   * It counts the rerun in restart_rerun_count. Returns true when the job is queued again.
   */
  async rerunInterruptedTurnJob(client: PoolClient, jobId: string, effectTools: readonly string[]): Promise<boolean> {
    const job = (await client.query<{ account_id: string | null; chat_type: ReplyConversationKey['chatType'] | null; chat_id: string | null;
      source_type: AgentJobSourceType; status: AgentJob['status']; turn_id: string | null; restart_rerun_count: number }>(
      'SELECT account_id, chat_type, chat_id, source_type, status, turn_id, restart_rerun_count FROM agent_jobs WHERE job_id = $1 FOR UPDATE', [jobId])).rows[0];
    if (!job || job.status !== 'interrupted' || job.source_type !== 'line' || !job.turn_id || job.restart_rerun_count > 0
      || job.account_id === null || job.chat_type === null || job.chat_id === null) return false;
    // Every send path of a Turn job commits a marker BEFORE the send (see markJobSendTried): interim text and reply items (agent_jobs.send_tried_at
    // and conversation_reply_items.send_tried_at), final text and its retries (agent_deliveries, claimed as `sending` before the send), and
    // send_to_target (the ALLOWED audit row of a tool in `effectTools`, committed before the send runs). The interim_text event and the
    // agent_line_sends row are kept as extra evidence.
    const blocked = await client.query(
      `SELECT 1 FROM agent_jobs WHERE job_id = $1 AND send_tried_at IS NOT NULL
       UNION ALL SELECT 1 FROM conversation_reply_items WHERE job_id = $1 AND send_tried_at IS NOT NULL
       UNION ALL SELECT 1 FROM agent_deliveries WHERE job_id = $1
       UNION ALL SELECT 1 FROM agent_events WHERE job_id = $1 AND event->>'type' = 'interim_text'
       UNION ALL SELECT 1 FROM agent_line_sends WHERE job_id = $1
       UNION ALL SELECT 1 FROM mcp_agent_audit WHERE job_id = $1 AND action = 'TOOL_CALLED' AND disposition = 'ALLOWED' AND tool_name = ANY($2::text[])
       LIMIT 1`, [jobId, [...effectTools]]);
    if (blocked.rowCount) return false;
    const projection = await this.requeueFinalJob(client, { accountId: job.account_id, chatType: job.chat_type, chatId: job.chat_id }, jobId);
    if (!projection) return false;
    await client.query('UPDATE agent_jobs SET restart_rerun_count = restart_rerun_count + 1, folded_into = NULL WHERE job_id = $1', [jobId]);
    await client.query("UPDATE agent_jobs SET folded_into = NULL WHERE folded_into = $1 AND status = 'queued'", [jobId]);
    return true;
  }

  /**
   * Puts a failed or interrupted job back to queued (the one state transition of a retry). The job needs no stored output, the control epoch
   * of its creation, ACTIVE_CONTROL for a LINE job and the current session generation. `workspacePath` omitted keeps the stored path.
   */
  private async requeueFinalJob(db: Pool | PoolClient, key: AgentQueueKey, jobId: string, workspacePath?: string): Promise<AgentJobStatusProjection | null> {
    const result = await transitionAgentJobStatus(db, 'queued',
      `job_id = $1 AND account_id IS NOT DISTINCT FROM $2::text AND chat_type IS NOT DISTINCT FROM $3::text
       AND chat_id IS NOT DISTINCT FROM $4::text AND source_type = $5 AND status IN ('failed', 'interrupted')
       AND (source_type IN ('ui', 'schedule') OR EXISTS (SELECT 1 FROM agent_sessions s
         WHERE EXISTS (SELECT 1 FROM line_accounts ra WHERE ra.account_id = agent_jobs.account_id AND ra.product_role = 'AGENT')
         AND s.chat_type IS NOT DISTINCT FROM agent_jobs.chat_type
         AND s.chat_id IS NOT DISTINCT FROM agent_jobs.chat_id AND s.provider=agent_jobs.provider AND s.source_type=agent_jobs.source_type AND s.generation=agent_jobs.generation))
       AND NOT EXISTS (SELECT 1 FROM agent_outputs o WHERE o.job_id=agent_jobs.job_id)
       AND (source_type IN ('ui', 'schedule') OR EXISTS (SELECT 1 FROM line_accounts a CROSS JOIN account_control c
         WHERE a.account_id=agent_jobs.account_id AND a.mode='ACTIVE_CONTROL' AND c.singleton=true AND c.control_epoch=agent_jobs.creation_epoch))`,
      [jobId, key.accountId, keyChatType(key), key.chatId, queueKeySourceType(key)], workspacePath);
    return result[0] ?? null;
  }

  async cancelJob(jobId: string): Promise<AgentJobStatusProjection | null> {
    const result = await transitionAgentJobStatus(this.pool, 'cancelled', "job_id = $1 AND status IN ('queued', 'running')", [jobId]);
    return result[0] ?? null;
  }

  /**
   * The app shutdown stops a job that this process holds: the job becomes `interrupted` (the same as after a crash), so the restart rule
   * decides. `cancelled` stays for a stop by the user. Same WHERE as cancelJob.
   */
  async interruptJob(jobId: string): Promise<AgentJobStatusProjection | null> {
    const result = await transitionAgentJobStatus(this.pool, 'interrupted', "job_id = $1 AND status IN ('queued', 'running')", [jobId]);
    return result[0] ?? null;
  }

  /**
   * The restart continuation of an interrupted Turn job that cannot rerun (design 12-b, section restart). It queues ONE continuation job for the
   * same chat (enqueueContinuation, so the Turn stays open while it is queued). The prompt starts with RESTART_CONTINUATION_LINE and lists the
   * text segments that the job sent (interim_text events) and the tool calls that it completed (tool_started and tool_completed events).
   * It queues nothing when the job is not an interrupted LINE Turn job, or when the job is itself a restart continuation (its prompt starts
   * with the line). enqueueContinuation allows one continuation per origin. It must run outside the Session lock and the queue lock of the chat.
   * Returns true when a continuation job was queued.
   */
  async enqueueRestartContinuation(jobId: string): Promise<boolean> {
    const job = await this.getJob(jobId);
    if (!job || job.status !== 'interrupted' || job.sourceType !== 'line' || !job.turnId) return false;
    if (job.prompt.split('\n', 1)[0] === RESTART_CONTINUATION_LINE) return false;
    const events = (await this.pool.query<{ event: AgentEvent }>('SELECT event FROM agent_events WHERE job_id = $1 ORDER BY event_id', [jobId])).rows.map((row) => row.event);
    return (await this.enqueueContinuation({ originJobId: jobId, prompt: restartContinuationPrompt(events) })) !== null;
  }

  /**
   * Records the Turn messages (message_id and version) that a job gives to the provider: the messages of its Turn at the moment the provider run
   * starts. A later job of the same Turn on the same provider session attaches only the Turn messages that no earlier job supplied (the reply
   * context reads job_supplied_messages). A message that joins the Turn later has another row set, so it is attached. No time is compared.
   * A job without a Turn records nothing. A second call changes nothing.
   */
  async recordSuppliedTurnMessages(jobId: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO job_supplied_messages (job_id, message_id, version)
       SELECT j.job_id, cm.message_id, cm.version FROM agent_jobs j JOIN conversation_messages cm ON cm.turn_id = j.turn_id
        WHERE j.job_id = $1 ON CONFLICT DO NOTHING`, [jobId]);
  }

  /** True when the job has failover work that waits: its pending turn row (origin or active job) is pending, replaying or needs_confirmation. */
  failoverWaiting(jobId: string): Promise<boolean> { return failoverWaiting(this.pool, jobId); }

  /** The attachments that a job still waits for (agent_attachment_waits). See agent-attachment-waits.ts. */
  registerAttachmentWaits(jobId: string, attachmentIds: readonly string[]): Promise<void> { return registerAttachmentWaits(this.pool, jobId, attachmentIds); }
  listSettledAttachmentWaits(filter?: { jobId?: string; attachmentId?: string }, automaticAttemptLimit?: number): Promise<SettledAttachmentWait[]> {
    return listSettledAttachmentWaits(this.pool, filter, automaticAttemptLimit);
  }
  attachmentChainTail(jobId: string): Promise<{ jobId: string; status: string } | null> { return attachmentChainTail(this.pool, jobId); }
  markAttachmentWaitsHandled(jobId: string, attachmentIds: readonly string[]): Promise<void> { return markAttachmentWaitsHandled(this.pool, jobId, attachmentIds); }
  moveAttachmentWaits(fromJobId: string, toJobId: string, attachmentIds: readonly string[]): Promise<void> { return moveAttachmentWaits(this.pool, fromJobId, toJobId, attachmentIds); }

  /**
   * The application of a LINE `/stop` for a chat that has no Session (a group or room chat, or a direct chat without the conversation runtime), as one
   * transaction (queue lock, then the job rows): it cancels the queued and running jobs of the chat in the database and records the applied command with
   * the cancelled job ids. A command is handled in the ordered lane of its chat, so it needs no target or generation comparison: it applies at its place
   * in the order. A retry of an applied command returns the recorded job ids with `replay`; it cancels nothing, and the caller stops those jobs
   * physically and acknowledges. A direct chat with a Session is applied by ConversationService.stop.
   */
  async applyChatStop(key: ReplyConversationKey, messageId: string): Promise<{ jobIds: string[]; replay: boolean }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [queueLockKey(key)]);
      const recorded = await readCommandRecord(client, key.accountId, messageId);
      if (recorded) { await client.query('COMMIT'); return { jobIds: recorded.jobIds, replay: true }; }
      // Lock order: queue lock, provider session rows, job rows (the same as the routing of a job, which holds a provider session row and then waits for a job).
      await this.lockChatProviderSessions(client, key);
      const jobIds = (await this.cancelConversationJobs(key, client)).map((item) => item.jobId);
      await insertCommandRecord(client, { accountId: key.accountId, chatType: key.chatType, chatId: key.chatId, messageId, command: 'stop', jobIds });
      await client.query('COMMIT');
      return { jobIds, replay: false };
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
    finally { client.release(); }
  }

  /**
   * Locks the provider session rows of a LINE chat (FOR UPDATE, in provider order). A command that cancels jobs calls it BEFORE it touches a job row.
   * The global lock order is: queue lock, Session row, provider session rows (agent_sessions), job rows. The routing of a job holds one provider session
   * row and then waits for a job row; a command that locked the job rows first would wait for that provider session row and make a cycle. The caller
   * holds the queue lock. Missing rows are not created, unless `options.create` is given: only the close path (`/new`, the UI new session) gives it, and
   * then every provider row is created and locked in one ordered loop (PROVIDER_LOCK_ORDER), so that the generation bump after the job cancel inserts
   * no row while the transaction holds a job row. A row of an account that does not hold the AGENT role now is not created.
   * The account id of `key` is never used to create rows (`/stop` passes a full key): only `options.create.accountId` is.
   */
  async lockChatProviderSessions(client: PoolClient, key: { chatType: string; chatId: string }, options?: { create: { accountId: string } }): Promise<void> {
    if (options?.create) {
      for (const provider of PROVIDER_LOCK_ORDER) {
        await lockAgentSession(client, { accountId: options.create.accountId, chatType: key.chatType, chatId: key.chatId, provider, sourceType: 'line' });
      }
      return;
    }
    await client.query(`SELECT 1 FROM agent_sessions WHERE chat_type = $1 AND chat_id = $2 AND source_type = 'line' ORDER BY ${providerLockOrderSql('$3')} FOR UPDATE`,
      [key.chatType, key.chatId, [...PROVIDER_LOCK_ORDER]]);
  }

  /** The status projections of the jobs (the ones that exist), for a stop that cancelled them in the database before. */
  async listJobProjections(jobIds: readonly string[]): Promise<AgentJobStatusProjection[]> {
    if (jobIds.length === 0) return [];
    const result = await this.pool.query<StatusProjectionRow>(`SELECT ${statusProjectionColumns} FROM agent_jobs WHERE job_id = ANY($1::uuid[])`, [[...jobIds]]);
    return result.rows.map(toStatusProjection);
  }

  /**
   * "Cancel the work of a chat" is ONE rule, used by every cancel path (`/stop`, `/new`, the UI stop, the UI new session, the group and room paths and
   * the shared-room cancel of `/new`): the queued and running jobs AND the failover work that waits. This is the second part, in the caller's
   * transaction, AFTER the job rows of the first part (lock order: queue lock, Session, agent_sessions, jobs, then pending turns):
   *   - FIRST the jobs: every job of the scope with status `failed` or `interrupted` that ended in the last FAILOVER_RATE_LIMIT_WAIT_MS and has no
   *     continuation becomes `cancelled`. The status of the origin job is the one durable guard: it exists at the moment the job fails, before the
   *     failure path writes a pending row or a failed event, so the failure code is not checked. recordFailure, claimSafe and enqueueContinuation lock
   *     the origin job row and refuse a `cancelled` origin;
   *   - THEN the agent_pending_turns rows of the jobs of the scope that are `pending`, `replaying` or `exhausted` become `superseded` (the existing
   *     final status; the replay claim and enqueueContinuation refuse a superseded row).
   * Returns the projections of the jobs that this call cancelled (the physical stop and the timer cleanup use them).
   * `scope.chat`: the LINE jobs of one chat. `scope.room`: the Agent room jobs of the given providers. `provider` limits a chat scope to one provider.
   *
   * The two parts are two functions: this one is the JOB part (cancelWaitingFailoverWork); the PENDING TURN part is supersedePendingTurns. A transaction
   * with several scopes (a chat, the shared room, the failed waits) must cancel the jobs of ALL its scopes first and update the pending turns of ALL
   * scopes last, so it never goes from pending turns back to job rows. It passes `pending` to every job part (the scope is collected there) and calls
   * supersedePendingTurns(db, pending) once, at the end. Without `pending` the call is its own whole rule: the job part, then the pending part.
   */
  private async cancelWaitingFailoverWork(db: Pool | PoolClient, scope: FailoverScope, pending?: FailoverScope[]): Promise<AgentJobStatusProjection[]> {
    const jobScope = failoverScopeSql(scope);
    const offset = jobScope.values.length;
    const cancelled = await transitionAgentJobStatus(db, 'cancelled',
      `${jobScope.sql} AND status IN ('failed', 'interrupted') AND completed_at > now() - ($${offset + 1}::double precision * interval '1 millisecond')
       AND NOT EXISTS (SELECT 1 FROM agent_jobs c WHERE c.retry_of_job_id = agent_jobs.job_id)`, [...jobScope.values, FAILOVER_RATE_LIMIT_WAIT_MS]);
    if (pending) pending.push(scope); else await this.supersedePendingTurns(db, [scope]);
    return cancelled;
  }

  /**
   * The PENDING TURN part of the cancel rule: the agent_pending_turns rows of the jobs of the scopes that are `pending`, `replaying` or `exhausted`
   * become `superseded` (the existing final status; the replay claim and enqueueContinuation refuse it). The caller has cancelled the jobs of every
   * scope before (lock order: jobs, then pending turns).
   */
  async supersedePendingTurns(db: Pool | PoolClient, scopes: readonly FailoverScope[]): Promise<void> {
    for (const scope of scopes) {
      const jobScope = failoverScopeSql(scope);
      // The row of the job: `p.origin_job_id` is the failed origin of the turn. The same scope text with the job alias `j`.
      const rowScope = jobScope.sql.replace(/\b(source_type|account_id|chat_type|chat_id|provider)\b/g, 'j.$1');
      await db.query(
        `UPDATE agent_pending_turns p SET status = 'superseded', updated_at = now()
           FROM agent_jobs j WHERE j.job_id = p.origin_job_id AND p.status IN ('pending', 'replaying', 'exhausted') AND ${rowScope}`, jobScope.values);
    }
  }

  /**
   * Cancels the work of the chat (see cancelWaitingFailoverWork): the queued and running jobs, then the failover work that waits. `db` is the client
   * of the caller's transaction (`/stop` cancels inside the Session transaction). A room key gives the Agent room jobs; a schedule or task key only its jobs.
   */
  async cancelConversationJobs(key: AgentQueueKey, db: Pool | PoolClient = this.pool, pending?: FailoverScope[]): Promise<AgentJobStatusProjection[]> {
    if (db === this.pool && key.accountId !== null) {
      // A call without a transaction of the caller: the job cancel and the worker cancel of a chat are ONE transaction (queue lock first).
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [queueLockKey(key)]);
        const jobs = await this.cancelConversationJobs(key, client, pending);
        await client.query('COMMIT');
        return jobs;
      } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
      finally { client.release(); }
    }
    const jobs = await transitionAgentJobStatus(db, 'cancelled',
      "account_id IS NOT DISTINCT FROM $1::text AND chat_type IS NOT DISTINCT FROM $2::text AND chat_id IS NOT DISTINCT FROM $3::text AND source_type = $4 AND status IN ('queued', 'running')",
      [key.accountId, keyChatType(key), key.chatId, queueKeySourceType(key)]);
    if (key.accountId !== null) {
      jobs.push(...await this.cancelChatWorkers(db, { accountId: key.accountId, chatType: key.chatType, chatId: key.chatId }));
      jobs.push(...await this.cancelWaitingFailoverWork(db, { chat: { accountId: key.accountId, chatType: keyChatType(key) ?? 'direct', chatId: key.chatId ?? '' } }, pending));
    }
    else if (queueKeySourceType(key) === 'ui') jobs.push(...await this.cancelWaitingFailoverWork(db, { room: [...AgentProviderSchema.options] }, pending));
    return jobs;
  }

  /**
   * Cancels all open workers of a LINE chat and their worker jobs in one transaction (queue lock of the chat first), with no other job change.
   * The UI stop of a job that the Session rules did not accept uses it. Returns the worker job projections that this call cancelled.
   */
  async cancelWorkersOfChat(key: ReplyConversationKey): Promise<AgentJobStatusProjection[]> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [queueLockKey(key)]);
      const jobs = await this.cancelChatWorkers(client, key);
      await client.query('COMMIT');
      return jobs;
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
    finally { client.release(); }
  }

  /**
   * Cancels ONE open worker of a LINE chat and its worker job in one transaction (queue lock of the chat first). The worker row gets no report.
   * `cancelled` is false when the worker is not open or belongs to another chat. `jobs` are the worker job projections that this call cancelled.
   */
  async cancelWorker(key: ReplyConversationKey, workerId: string): Promise<{ cancelled: boolean; jobs: AgentJobStatusProjection[] }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [queueLockKey(key)]);
      const worker = await new AgentWorkerRepository(this.pool).cancelOpenOne(client, key, workerId);
      const jobs = worker?.jobId
        ? await transitionAgentJobStatus(client, 'cancelled', "job_id = $1 AND source_type = 'worker' AND status IN ('queued', 'running')", [worker.jobId]) : [];
      await client.query('COMMIT');
      return { cancelled: worker !== null, jobs };
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
    finally { client.release(); }
  }

  /**
   * Cancels the open workers (queued and running) of a LINE chat and their worker jobs (agent_workers, agent_jobs source_type 'worker'): the rows
   * of the workers get no report. The caller owns the transaction and holds the queue lock of the chat, so a start_worker insert cannot pass it.
   * Returns the projections of the worker jobs that this call cancelled (the physical stop uses them).
   */
  private async cancelChatWorkers(db: Pool | PoolClient, key: { accountId: string; chatType: ReplyConversationKey['chatType']; chatId: string }): Promise<AgentJobStatusProjection[]> {
    const workers = await new AgentWorkerRepository(this.pool).cancelOpenByChat(db, key);
    const jobIds = workers.flatMap((worker) => worker.jobId === null ? [] : [worker.jobId]);
    if (jobIds.length === 0) return [];
    return transitionAgentJobStatus(db, 'cancelled', "job_id = ANY($1::uuid[]) AND source_type = 'worker' AND status IN ('queued', 'running')", [jobIds]);
  }

  async failJob(jobId: string): Promise<AgentJobStatusProjection | null> {
    const result = await transitionAgentJobStatus(this.pool, 'failed', "job_id = $1 AND status = 'running'", [jobId]);
    return result[0] ?? null;
  }

  async completeJob(jobId: string, output: string, parts: readonly string[], expectedEpoch: number): Promise<AgentJobStatusProjection | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<JobRow & { free_mode: boolean }>(
        `SELECT job_id, account_id, chat_type, chat_id, provider, prompt, workspace_path, generation, status,
         source_type, source_message_id, source_request_id, creation_epoch, free_mode FROM agent_jobs WHERE job_id = $1 FOR UPDATE`, [jobId],
      );
      const row = result.rows[0];
      if (!row || row.status !== 'running') { await client.query('COMMIT'); return null; }
      // A free-mode job whose whole output is [[NO_REPLY]] completes and is recorded, but nothing is delivered to LINE.
      const silent = row.free_mode && output.trim() === FREE_MODE_NO_REPLY;
      if (row.source_type === 'line') {
        const control = await client.query<{ mode: string; control_epoch: string }>(
          `SELECT a.mode, c.control_epoch FROM line_accounts a CROSS JOIN account_control c
           WHERE a.account_id = $1 AND c.singleton = true FOR SHARE OF c, a`, [row.account_id],
        );
        if (row.creation_epoch !== String(expectedEpoch) || control.rows[0]?.control_epoch !== String(expectedEpoch)
          || control.rows[0]?.mode !== 'ACTIVE_CONTROL') { await client.query('COMMIT'); return null; }
      }
      await client.query('INSERT INTO agent_outputs (job_id, final_text) VALUES ($1,$2)', [jobId, output]);
      const completed = await transitionAgentJobStatus(client, 'completed', 'job_id = $1 AND status = \'running\'', [jobId]);
      if (row.source_type === 'line' && !silent) {
        for (const [index, text] of parts.entries()) {
          await client.query(
            `INSERT INTO agent_deliveries (delivery_id, job_id, part_index, text_content, idempotency_key,
              account_id, chat_type, chat_id, creation_epoch) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [randomUUID(), jobId, index, text, `${jobId}:${index}`, row.account_id, row.chat_type, row.chat_id, expectedEpoch],
          );
        }
      }
      await client.query('COMMIT');
      return completed[0] ?? null;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  async saveFinal(jobId: string, output: string): Promise<AgentJobStatusProjection | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const job = await client.query<{ status: AgentJob['status'] }>('SELECT status FROM agent_jobs WHERE job_id = $1 FOR UPDATE', [jobId]);
      if (!job.rows[0]) throw new Error(`Job not found: ${jobId}`);
      if (job.rows[0].status !== 'running' && job.rows[0].status !== 'completed') throw new Error(`Job cannot complete from ${job.rows[0].status}`);
      if (job.rows[0].status === 'completed') {
        const prior = await client.query<{ final_text: string }>('SELECT final_text FROM agent_outputs WHERE job_id = $1', [jobId]);
        if (prior.rows[0]?.final_text !== output) throw new Error('Completed job output differs from existing final');
        await client.query('COMMIT');
        return null;
      }
      await client.query('INSERT INTO agent_outputs (job_id, final_text) VALUES ($1, $2)', [jobId, output]);
      const completed = await transitionAgentJobStatus(client, 'completed', 'job_id = $1 AND status = \'running\'', [jobId]);
      await client.query('COMMIT');
      return completed[0] ?? null;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async createLineDelivery(jobId: string, expectedEpoch: number, parts: readonly string[]): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const control = await client.query('SELECT control_epoch FROM account_control WHERE singleton = true AND control_epoch = $1 FOR SHARE', [expectedEpoch]);
      if (!control.rows[0]) {
        await client.query('COMMIT');
        return false;
      }
      const identity = await client.query<{ account_id: string }>('SELECT account_id FROM agent_jobs WHERE job_id = $1', [jobId]);
      if (!identity.rows[0]) throw new Error(`Job not found: ${jobId}`);
      const account = await client.query("SELECT account_id FROM line_accounts WHERE account_id = $1 AND mode = 'ACTIVE_CONTROL' FOR SHARE", [identity.rows[0].account_id]);
      if (!account.rows[0]) {
        await client.query('COMMIT');
        return false;
      }
      const job = await client.query<{
        account_id: string; chat_type: ReplyConversationKey['chatType']; chat_id: string; creation_epoch: string; source_type: 'line' | 'ui'; status: AgentJob['status'];
      }>(
        `SELECT j.account_id, j.chat_type, j.chat_id, j.creation_epoch, j.source_type, j.status
         FROM agent_jobs j JOIN line_accounts a ON a.account_id = j.account_id JOIN account_control c ON c.singleton = true
         WHERE j.job_id = $1 AND j.source_type = 'line' AND j.status = 'completed'
           AND j.creation_epoch = $2 AND c.control_epoch = $2 AND a.mode = 'ACTIVE_CONTROL'
         FOR UPDATE OF j`,
        [jobId, expectedEpoch],
      );
      const row = job.rows[0];
      if (!row) {
        await client.query('COMMIT');
        return false;
      }
      const prior = await client.query<{ part_index: number; text_content: string }>('SELECT part_index, text_content FROM agent_deliveries WHERE job_id = $1 ORDER BY part_index', [jobId]);
      if (prior.rows.length > 0) {
        const same = prior.rows.length === parts.length && prior.rows.every((part, index) => part.part_index === index && part.text_content === parts[index]);
        await client.query('COMMIT');
        return same;
      }
      for (const [index, text] of parts.entries()) {
        await client.query(
          `INSERT INTO agent_deliveries (delivery_id, job_id, part_index, text_content, idempotency_key, account_id, chat_type, chat_id, creation_epoch)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [randomUUID(), jobId, index, text, `${jobId}:${index}`, row.account_id, row.chat_type, row.chat_id, row.creation_epoch],
        );
      }
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Add delivery rows to a completed LINE job for an autonomous reply (a result that no job started).
   * One transaction. The job row is locked, so part indexes continue without a gap. The job must be completed, source 'line',
   * in the current control epoch, with an ACTIVE_CONTROL account (the checks of completeJob). A free-mode job skips a lone [[NO_REPLY]] text.
   * Returns true when rows were added.
   */
  async appendRelayDelivery(anchorJobId: string, parts: readonly string[], relayId: string): Promise<boolean> {
    const texts = parts.filter((text) => text.trim() !== '');
    if (texts.length === 0) return false;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const job = await client.query<{ account_id: string; chat_type: ReplyConversationKey['chatType']; chat_id: string; creation_epoch: string; free_mode: boolean; source_type: string; status: string }>(
        `SELECT account_id, chat_type, chat_id, creation_epoch, free_mode, source_type, status FROM agent_jobs WHERE job_id = $1 FOR UPDATE`,
        [anchorJobId],
      );
      const row = job.rows[0];
      if (!row || row.source_type !== 'line' || row.status !== 'completed') { await client.query('COMMIT'); return false; }
      const control = await client.query<{ mode: string; control_epoch: string }>(
        `SELECT a.mode, c.control_epoch FROM line_accounts a CROSS JOIN account_control c
         WHERE a.account_id = $1 AND c.singleton = true FOR SHARE OF c, a`, [row.account_id],
      );
      if (row.creation_epoch !== control.rows[0]?.control_epoch || control.rows[0]?.mode !== 'ACTIVE_CONTROL') { await client.query('COMMIT'); return false; }
      if (row.free_mode && texts.length === 1 && texts[0]!.trim() === FREE_MODE_NO_REPLY) {
        await client.query('COMMIT');
        return false;
      }
      const last = await client.query<{ next: number }>('SELECT COALESCE(MAX(part_index), -1) + 1 AS next FROM agent_deliveries WHERE job_id = $1', [anchorJobId]);
      const first = Number(last.rows[0]?.next ?? 0);
      for (const [index, text] of texts.entries()) {
        await client.query(
          `INSERT INTO agent_deliveries (delivery_id, job_id, part_index, text_content, idempotency_key, account_id, chat_type, chat_id, creation_epoch)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [randomUUID(), anchorJobId, first + index, text, `${anchorJobId}:relay:${relayId}:${index}`, row.account_id, row.chat_type, row.chat_id, row.creation_epoch],
        );
      }
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async listDeliveries(jobId: string): Promise<DeliverySegment[]> {
    const result = await this.pool.query<DeliveryRow>('SELECT delivery_id, job_id, part_index, text_content, idempotency_key, status, line_message_id FROM agent_deliveries WHERE job_id = $1 ORDER BY part_index', [jobId]);
    return result.rows.map(toDeliverySegment);
  }

  async listPendingLineDeliveryJobs(accountId?: string, afterJobId?: string, limit = 32): Promise<string[]> {
    const result = await this.pool.query<{ job_id: string }>(
      `SELECT DISTINCT j.job_id
       FROM agent_jobs j JOIN agent_deliveries d ON d.job_id = j.job_id
       WHERE j.source_type = 'line' AND j.status = 'completed' AND d.status = 'pending'
         AND ($1::text IS NULL OR j.account_id = $1)
         AND ($2::uuid IS NULL OR j.job_id > $2::uuid)
       ORDER BY j.job_id LIMIT $3`, [accountId ?? null, afterJobId ?? null, Math.max(1, Math.min(limit, 128))],
    );
    return result.rows.map((row) => row.job_id);
  }

  async claimLineDelivery(jobId: string, partIndex: number, expectedEpoch: number): Promise<ClaimedLineDelivery | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const control = await client.query('SELECT control_epoch FROM account_control WHERE singleton = true AND control_epoch = $1 FOR SHARE', [expectedEpoch]);
      if (!control.rows[0]) {
        await client.query('COMMIT');
        return null;
      }
      const identity = await client.query<{ account_id: string }>(
        `SELECT account_id FROM agent_jobs WHERE job_id = $1 AND source_type = 'line'
         AND status = 'completed' AND creation_epoch = $2`,
        [jobId, expectedEpoch],
      );
      if (!identity.rows[0]) {
        await client.query('COMMIT');
        return null;
      }
      const account = await client.query("SELECT account_id FROM line_accounts WHERE account_id = $1 AND mode = 'ACTIVE_CONTROL' FOR SHARE", [identity.rows[0].account_id]);
      if (!account.rows[0]) {
        await client.query('COMMIT');
        return null;
      }
      const result = await client.query<DeliveryRow & { account_id: string; chat_type: ReplyConversationKey['chatType']; chat_id: string; creation_epoch: string }>(
        `UPDATE agent_deliveries d SET status = 'sending', updated_at = now()
         FROM agent_jobs j, line_accounts a, account_control c
         WHERE d.job_id = $1 AND d.part_index = $2 AND d.status = 'pending'
           AND j.job_id = d.job_id AND j.source_type = 'line' AND j.status = 'completed'
           AND a.account_id = j.account_id AND a.mode = 'ACTIVE_CONTROL'
           AND c.singleton = true AND c.control_epoch = $3 AND j.creation_epoch = $3
           AND d.account_id = j.account_id AND d.chat_type = j.chat_type AND d.chat_id = j.chat_id
           AND d.creation_epoch = j.creation_epoch
         RETURNING d.delivery_id, d.job_id, d.part_index, d.text_content, d.idempotency_key, d.status, d.line_message_id,
           j.account_id, j.chat_type, j.chat_id, j.creation_epoch`,
        [jobId, partIndex, expectedEpoch],
      );
      await client.query('COMMIT');
      const row = result.rows[0];
      return row ? { ...toDeliverySegment(row), accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id, controlEpoch: Number(row.creation_epoch) } : null;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async markDeliverySent(jobId: string, partIndex: number, lineMessageId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE agent_deliveries SET status = 'sent', line_message_id = $3, updated_at = now()
       WHERE job_id = $1 AND part_index = $2 AND status = 'sending' RETURNING delivery_id`,
      [jobId, partIndex, lineMessageId],
    );
    return result.rowCount === 1;
  }

  async markDeliveryUnknown(jobId: string, partIndex: number): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE agent_deliveries SET status = 'unknown', updated_at = now()
       WHERE job_id = $1 AND part_index = $2 AND status = 'sending' RETURNING delivery_id`,
      [jobId, partIndex],
    );
    return result.rowCount === 1;
  }

  /** The Output Gate drop: the `pending` delivery rows of the job become `cancelled`. A `sending`, `sent` or `unknown` row stays. Returns the count. */
  async cancelPendingDeliveries(jobId: string): Promise<number> {
    const result = await this.pool.query(
      "UPDATE agent_deliveries SET status = 'cancelled', updated_at = now() WHERE job_id = $1 AND status = 'pending'", [jobId]);
    return result.rowCount ?? 0;
  }

  async recoverInterruptedState(): Promise<{ interruptedJobs: number; unknownDeliveries: number }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const jobs = await transitionAgentJobStatus(client, 'interrupted', "status = 'running'", []);
      const deliveries = await client.query("UPDATE agent_deliveries SET status = 'unknown', updated_at = now() WHERE status = 'sending'");
      // A follower whose lead did not finish runs again as a normal job. A follower whose lead already ended is settled with it.
      await client.query(
        `UPDATE agent_jobs f SET folded_into = NULL FROM agent_jobs lead
         WHERE f.folded_into = lead.job_id AND f.status = 'queued' AND lead.status NOT IN ('completed', 'failed', 'cancelled')`);
      const endedLeads = await client.query<{ folded_into: string }>(
        "SELECT DISTINCT folded_into FROM agent_jobs WHERE folded_into IS NOT NULL AND status = 'queued'");
      for (const item of endedLeads.rows) await this.settleFoldedIn(client, item.folded_into);
      await client.query('COMMIT');
      return { interruptedJobs: jobs.length, unknownDeliveries: deliveries.rowCount ?? 0 };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
