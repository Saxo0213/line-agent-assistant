import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  LOCAL_AGENT_ROOM_CHAT_ID,
  McpListSendTargetsInputSchema,
  McpListSendTargetsOutputSchema,
  McpSendToTargetInputSchema,
  SEND_FILE_MAX_BYTES,
  SEND_IMAGE_MAX_BYTES,
  SEND_ITEMS_MAX,
  SEND_ITEMS_PER_JOB_MAX,
  diagnosticFailure,
  type LineWorkerCommand,
  type LineWorkerEvent,
  type McpListSendTargetsOutput,
  type McpSendItem,
  type McpSendResult,
  type McpSendToTargetOutput,
  type SendErrorCode,
  type WorkerBinding,
} from '@line-agent/contracts';
import {
  ATTACHMENT_STORED_STATUS,
  McpDomainError,
  findSharedAdminChat,
  isMemberPrincipalId,
  type ExternalSessionRepository,
  type LineSendAuditRow,
  type MessageRepository,
  type SendChatType,
} from '@line-agent/database';
import type { PoolClient } from 'pg';
import type { SendMediaRequest } from '../connected-facade.js';
import { resolveManagedAttachment } from '../security.js';
import { splitDeliveryText } from './delivery-service.js';
import { openManagedBlob, readHeldBytes } from '../attachment-preview.js';
import type { OperationalAudit } from './operational-audit.js';
import { sessionTag } from './external-session-service.js';
import { gatewayFault, recordSendFault, sendFaultDbCode, sendFaultDetail, workerFault, type SendFault } from './send-failure.js';

/** list_send_targets queries that mean the administrator (compared lower-cased). */
export const ADMIN_QUERY_ALIASES: ReadonlySet<string> = new Set(['管理員', '主要管理者', '管理者', 'admin', 'administrator', 'me', '我']);

/** Items waiting in the queue across all jobs; a call that would exceed it is refused before anything is queued. */
export const SEND_PENDING_MAX = 30;
/** Budget of one send_to_target call; an item that cannot start in time is skipped. */
export const SEND_CALL_BUDGET_MS = 600_000;
const SHUTDOWN_DRAIN_MS = 5_000;
const FILE_NAME_MAX_BYTES = 180;
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif']);

type Queryable = Pick<PoolClient, 'query'>;
type SendTextCommand = Extract<LineWorkerCommand, { type: 'sendText' }>;
type SendResult = Extract<LineWorkerEvent, { type: 'sendResult' }>;
type ActiveBinding = WorkerBinding & { mode: 'ACTIVE_CONTROL' | 'MONITOR_ONLY' | 'PAUSED' };

export interface AgentLineSendWorker {
  binding(accountId: string): Promise<ActiveBinding | null>;
  waitModeAck?(accountId: string, mode: 'ACTIVE_CONTROL', timeoutMs: number): Promise<boolean>;
  send(command: SendTextCommand, signal?: AbortSignal): Promise<SendResult>;
  sendMedia?(command: SendMediaRequest, signal?: AbortSignal): Promise<SendResult>;
}

export type AgentLineSendRepository = Pick<MessageRepository,
  'findAgentSendAccount' | 'listSendTargets' | 'getSendTarget' | 'getAgentSendTarget' | 'ensureDirectConversation'
  | 'resolveSendSourceMessage' | 'getSendAttachment' | 'recordLineSend' | 'countJobLineSends'>;

export interface AgentLineSendOptions {
  messages: AgentLineSendRepository;
  worker: AgentLineSendWorker;
  canWriteLine(accountId: string): Promise<boolean>;
  /** Root of the stored attachments (resolved with the same safe resolver the open/preview path uses). */
  attachmentRoot: string;
  /** Configured Agent workspace for local MCP calls that have no Agent job row. */
  workspacePath?: () => Promise<string | null>;
  /** Project folders (docs/architecture/project-folders.md) of the job's chat that the job may read; a file `path` inside one may be sent. */
  projectFolders?: (jobId: string) => Promise<readonly string[]>;
  /** Applied to the text of every `text` item and of a system text before it goes to LINE (the app paths are replaced by labels). */
  redactText?: (text: string, workspacePath: string | null) => Promise<string> | string;
  /** Operational audit: one row for each failed or unknown item, with the real cause as bounded enums and numbers. */
  audit?: Pick<OperationalAudit, 'observed'> & Partial<Pick<OperationalAudit, 'failure'>>;
  /** Sessions of external MCP clients (docs/design/external-session-reply.md). Without it, `session` is refused. */
  sessions?: Pick<ExternalSessionRepository, 'upsertSession' | 'recordMessage' | 'openOrExtendWatch'>;
  /** Test hook: per-call budget. */
  callBudgetMs?: number;
}

/** The principal prefix of an external MCP call; only these calls may carry `session`. */
const EXTERNAL_PRINCIPAL_PREFIX = 'local-client:';

/** Audit principal of a message sent by Main itself for a system message schedule (no Agent job, no provider). */
export const SYSTEM_SCHEDULE_PRINCIPAL = 'system:schedule';
export const SYSTEM_FORWARD_PRINCIPAL = 'system:message_forward';
/** Audit principal of a group free-mode notice (docs/architecture/group-free-mode.md). */
export const FREE_MODE_PRINCIPAL = 'system:free_mode';
/** Audit principal of a /folder reply (docs/architecture/project-folders.md). */
export const PROJECT_FOLDER_PRINCIPAL = 'system:project_folder';
/** Audit principal of a /擴充 reply (docs/design/mcp-extension-chat-scope.md). */
export const EXTENSION_COMMAND_PRINCIPAL = 'system:extension_command';
export const PROVIDER_QUOTA_PRINCIPAL = 'system:provider_quota';
/** Audit principal of the notice that follows a quoted reply of the Primary Admin to an external session. */
export const EXTERNAL_SESSION_PRINCIPAL = 'system:external_session';
export const STARTUP_NOTICE_PRINCIPAL = 'system:startup_notice';
/** Audit principal of the reply, the tool question and the notices of an ACP bot (docs/architecture/acp-bots.md). */
export const ACP_BOT_PRINCIPAL = 'system:acp_bot';

export interface SystemTextInput {
  /** Audit `job_id`: the schedule run id (a system message has no Agent job). */
  runId: string;
  target: { accountId: string; chatType: SendChatType; chatId: string };
  text: string;
  /** System forwarding persists one physical part; no markdown splitting is permitted. */
  physicalPart?: boolean;
  /** Audit principal; defaults to the schedule principal. */
  principalId?: typeof SYSTEM_SCHEDULE_PRINCIPAL | typeof SYSTEM_FORWARD_PRINCIPAL | typeof FREE_MODE_PRINCIPAL | typeof PROJECT_FOLDER_PRINCIPAL | typeof EXTENSION_COMMAND_PRINCIPAL | typeof PROVIDER_QUOTA_PRINCIPAL | typeof EXTERNAL_SESSION_PRINCIPAL | typeof STARTUP_NOTICE_PRINCIPAL | typeof ACP_BOT_PRINCIPAL;
  /** Called with the LINE message id of each part that went out. A failure of the callback never changes the send result. */
  onMessageSent?: (lineMessageId: string) => Promise<void> | void;
  signal?: AbortSignal;
  /** Rechecked after FIFO wait and immediately before LINE send; false means a safely skipped write. */
  validateBeforeSend?: (binding: WorkerBinding) => Promise<boolean>;
}
/** `unknown` means the message may have reached LINE; the caller must never retry it. */
export type SystemTextResult = { status: 'sent' } | { status: 'failed'; code: SendErrorCode } | { status: 'unknown'; code: SendErrorCode };

type ItemKind = LineSendAuditRow['itemKind'];
type PlannedItem =
  | { index: number; auditKind: ItemKind; kind: 'text'; parts: string[]; byteSize: number }
  | {
    index: number; auditKind: ItemKind; kind: 'media'; mediaKind: 'image' | 'file'; name: string;
    source: { type: 'stored'; relativePath: string; sizeBytes: number; sha256: string | null } | { type: 'workspace'; path: string };
  };
type ReadyItem =
  | Extract<PlannedItem, { kind: 'text' }>
  | (Extract<PlannedItem, { kind: 'media' }> & { absolutePath: string; sizeBytes: number; expectedSha256: string | null });

/** Everything the authorize transaction decided; no LINE effect has happened yet. */
export interface SendPlan {
  jobId: string;
  principalId: string;
  accountId: string;
  chatType: SendChatType;
  chatId: string;
  workspacePath: string | null;
  /** Readable project folders of the job's chat at authorization time; only used to check `workspace` file items. */
  projectFolders?: readonly string[];
  /** A whitelisted member call: every item is a file that must be inside `projectFolders`. The workspace is never used. */
  memberFilesOnly?: true;
  items: PlannedItem[];
  /** The direct chat has no conversation row yet; the first sent item creates it. */
  createDirectConversation?: boolean;
  managedForward?: { attachmentId: string; source: { accountId: string; chatType: string; chatId: string; messageId: string } };
  /**
   * External session of the call. Each sent message is stored with its LINE message id for this session.
   * `tagOnlyText` is set when no text item carries the tag: the tag goes out first as one extra text message that is not an item.
   */
  session?: { key: string; seq: number; label: string; tagOnlyText?: true; contact?: true };
  /** System text only: called with the LINE message id of each part that went out (the ACP bot stores them for quote routing). */
  onMessageSent?: (lineMessageId: string) => Promise<void> | void;
}
/** A rejected outcome carries the rows that the caller writes after the transaction commits (finishRejected): the skipped rows, and the denied row when its write in the transaction failed. */
export type AuthorizeOutcome = { kind: 'rejected'; output: McpSendToTargetOutput; afterCommitRows?: readonly LineSendAuditRow[] } | { kind: 'plan'; plan: SendPlan };

/** Input of the authorize transaction. `ownChat` and `memberSendScope` come from the job row and the resolved principal, never from the tool arguments. */
export interface AuthorizeInput {
  jobId: string;
  principalId: string;
  rawInput: unknown;
  accountScope?: readonly string[] | null;
  /** The chat of the job row. Used for a whitelisted member. */
  ownChat?: { accountId: string; chatType: string; chatId: string };
  /** `own_chat_files`: the principal is a whitelisted member (only file items of project folders, only to `ownChat`). */
  memberSendScope?: 'own_chat_files';
}

export interface AgentLineSendHandler {
  /** The project folders of the job's chat that the job may read now (the folders a member may send files from). Used for tools/list. */
  readableProjectFolders?(jobId: string): Promise<readonly string[]>;
  /** The authorize transaction committed but run() was never reached (for example CONTROL_CHANGED or a cancel after the commit): writes the refusal rows. It never throws. */
  abandonPlan?(plan: SendPlan, cause: 'cancelled' | 'refused'): Promise<void>;
  /** Writes the skipped rows of a rejected outcome after the authorize transaction committed. It never throws. */
  finishRejected?(outcome: Extract<AuthorizeOutcome, { kind: 'rejected' }>): Promise<void>;
  listTargets(client: Queryable, rawInput: unknown, accountScope?: readonly string[] | null): Promise<McpListSendTargetsOutput>;
  authorize(client: Queryable, input: AuthorizeInput): Promise<AuthorizeOutcome>;
  run(plan: SendPlan, context: { signal: AbortSignal; isLive(): boolean }): Promise<McpSendToTargetOutput>;
}

interface CallState {
  readonly plan: SendPlan;
  readonly isLive: () => boolean;
  readonly baseline: { controlEpoch: number; workerInstanceId: string };
  halted: boolean;
  /** Why the call halted; the code of the skipped rows of its remaining items. */
  haltReason?: SkipCode;
  validateBeforeSend?: (binding: WorkerBinding) => Promise<boolean>;
}
/** error_code of a skipped agent_line_sends row. */
type SkipCode = 'skipped_after_failure' | 'skipped_cancelled' | 'skipped_stopping';
interface QueueEntry { call: CallState; item: ReadyItem; resolve(result: McpSendResult): void }

const skipped = (index: number): McpSendResult => ({ index, status: 'skipped' });
/** Result text for `not_friend`: the Agent asks the person to add the Agent account as a friend and sends no second time. */
const NOT_FRIEND_MESSAGE = 'This user is not a friend of the Agent account, so the message was not sent. Reply to the person: 請對方先加 Agent 為好友. Do not try to send to this user again.';
const USER_MID_PATTERN = /^u[0-9a-f]{32}$/;
const failedAt = (count: number, index: number, code: SendErrorCode): McpSendToTargetOutput => ({
  results: Array.from({ length: count }, (_, position) => position === index
    ? { index: position, status: 'failed' as const, code, ...(code === 'not_friend' ? { message: NOT_FRIEND_MESSAGE } : {}) }
    : skipped(position)),
});
const utf8Length = (value: string): number => Buffer.byteLength(value, 'utf8');

/** Truncates to at most 180 UTF-8 bytes on a code point boundary. */
export function truncateFileName(name: string): string {
  let result = '';
  let bytes = 0;
  for (const character of name) {
    const size = utf8Length(character);
    if (bytes + size > FILE_NAME_MAX_BYTES) break;
    result += character;
    bytes += size;
  }
  return result || 'file';
}

const isInside = (root: string, candidate: string): boolean => {
  const relation = path.relative(root, candidate);
  return !!relation && relation !== '..' && !relation.startsWith(`..${path.sep}`) && !path.isAbsolute(relation);
};

async function hashFile(file: string, signal: AbortSignal): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256');
  let size = 0;
  const stream = createReadStream(file);
  try {
    for await (const chunk of stream) {
      if (signal.aborted) throw new Error('aborted');
      const bytes = chunk as Buffer;
      size += bytes.length;
      hash.update(bytes);
    }
  } finally { stream.destroy(); }
  return { sha256: hash.digest('hex'), size };
}

/**
 * Agent LINE send behind the internal MCP tools (docs/architecture/agent-line-send.md).
 * Owns one FIFO queue of authorized items that are sent one at a time, outside any database transaction. The random
 * gap between sends is the worker gateway's per-account pacing; there is no second delay here.
 */
export class AgentLineSendService implements AgentLineSendHandler {
  private readonly controller = new AbortController();
  private queue: QueueEntry[] = [];
  private active: QueueEntry | undefined;
  private pumping: Promise<void> | undefined;
  private stopping = false;
  /** Audit writes that have not settled; shutdown waits for them inside its timeout. */
  private readonly inflightAudits = new Set<Promise<void>>();
  /** run() calls that have not settled; shutdown waits for them inside its timeout. */
  private readonly inflightRuns = new Set<Promise<void>>();
  private readonly callBudgetMs: number;

  constructor(private readonly options: AgentLineSendOptions) {
    this.callBudgetMs = options.callBudgetMs ?? SEND_CALL_BUDGET_MS;
  }

  /** Items of one job that are queued or in flight; added to the durable per-job count. */
  pendingForJob(jobId: string): number {
    return this.queue.filter((entry) => entry.call.plan.jobId === jobId).length + (this.active?.call.plan.jobId === jobId ? 1 : 0);
  }

  /** True while any item is queued or in flight; the automatic updater waits for false. */
  hasPending(): boolean {
    return this.queue.length > 0 || this.active !== undefined;
  }

  async readableProjectFolders(jobId: string): Promise<readonly string[]> {
    return await this.options.projectFolders?.(jobId).catch(() => []) ?? [];
  }

  async listTargets(client: Queryable, rawInput: unknown, accountScope?: readonly string[] | null): Promise<McpListSendTargetsOutput> {
    const parsed = McpListSendTargetsInputSchema.safeParse(rawInput);
    if (!parsed.success) throw new McpDomainError('INVALID_INPUT', parsed.error.issues[0]?.message ?? 'Invalid list_send_targets arguments.');
    const accountId = await this.options.messages.findAgentSendAccount(client);
    if (!accountId || (accountScope !== undefined && accountScope !== null && !accountScope.includes(accountId))) return { accountId: null, targets: [] };
    const admin = await findSharedAdminChat(client).catch(() => null);
    const adminId = admin !== null && admin.accountId === accountId ? admin.adminMid : null;
    let rows = await this.options.messages.listSendTargets({ accountId, query: parsed.data.query, limit: 20 }, client);
    // An alias for the administrator returns the administrator's chat first, even when no title matches the query.
    if (adminId !== null && ADMIN_QUERY_ALIASES.has(parsed.data.query.trim().toLowerCase())) {
      const adminRow = (await this.options.messages.listSendTargets({ accountId, query: adminId, limit: 20 }, client))
        .find((row) => row.chatType === 'direct' && row.chatId === adminId);
      if (adminRow) rows = [adminRow, ...rows.filter((row) => !(row.chatType === 'direct' && row.chatId === adminId))];
    }
    const targets = rows.filter((row) => row.chatId !== LOCAL_AGENT_ROOM_CHAT_ID).slice(0, 20)
      .map((row, index) => ({ ...row, no: index + 1, ...(adminId !== null && row.chatType === 'direct' && row.chatId === adminId ? { role: 'primary_admin' as const } : {}) }));
    return McpListSendTargetsOutputSchema.parse({ accountId, targets });
  }

  /** Runs inside the short MCP transaction: principal is already verified; checks the Agent account, target, caps and sources. */
  async authorize(client: Queryable, input: AuthorizeInput): Promise<AuthorizeOutcome> {
    // A thread is a well-formed chat type that the Agent may read but never write. It is refused before the account
    // and the chat type are resolved, and it writes no agent_line_sends row. A community is a send target like a group.
    const raw = input.rawInput as { chatType?: unknown; items?: unknown } | null;
    if (raw && typeof raw === 'object' && raw.chatType === 'thread') {
      const count = Array.isArray(raw.items) ? Math.min(SEND_ITEMS_MAX, Math.max(1, raw.items.length)) : 1;
      return { kind: 'rejected', output: failedAt(count, 0, 'send_target_invalid') };
    }
    const parsed = McpSendToTargetInputSchema.safeParse(input.rawInput);
    if (!parsed.success) {
      throw new McpDomainError('INVALID_INPUT', parsed.error.issues[0]?.message ?? 'Invalid send_to_target arguments.');
    }
    const { chatType, chatId, items } = parsed.data;
    const messages = this.options.messages;
    const reject = async (index: number, code: SendErrorCode, byteSize = 0): Promise<AuthorizeOutcome> => {
      const accountId = await messages.findAgentSendAccount(client);
      const afterCommitRows: LineSendAuditRow[] = [];
      if (accountId) {
        // The denied row is written inside the transaction, in a savepoint, with a stable send_id. If the write fails, the
        // transaction goes back to the savepoint (it stays usable). The row is always first in afterCommitRows and finishRejected
        // writes it again: after a commit, ON CONFLICT (send_id) DO NOTHING makes no second row; after a rollback, the row is written then.
        const denied: LineSendAuditRow = { jobId: input.jobId, accountId, principalId: input.principalId, chatType, chatId,
          itemIndex: index, itemKind: items[index]!.type, byteSize, status: 'denied', errorCode: code, sendId: randomUUID() };
        try {
          await client.query('SAVEPOINT agent_line_send_denied');
          await messages.recordLineSend(denied, client);
          await client.query('RELEASE SAVEPOINT agent_line_send_denied');
        } catch {
          try { await client.query('ROLLBACK TO SAVEPOINT agent_line_send_denied'); } catch { /* the transaction is lost; the row is written after it */ }
        }
        afterCommitRows.push(denied);
        // The skipped rows of the other items are written after the commit (finishRejected).
        for (const [other, item] of items.entries()) {
          if (other === index) continue;
          afterCommitRows.push({ jobId: input.jobId, accountId, principalId: input.principalId, chatType, chatId,
            itemIndex: other, itemKind: item.type, byteSize: 0, status: 'skipped', errorCode: 'skipped_after_failure' });
        }
      }
      return { kind: 'rejected', output: failedAt(items.length, index, code), ...(afterCommitRows.length > 0 ? { afterCommitRows } : {}) };
    };

    const accountId = await messages.findAgentSendAccount(client);
    if (input.accountScope !== undefined && input.accountScope !== null && (!accountId || !input.accountScope.includes(accountId))) return reject(0, 'send_line_unavailable');
    if (!accountId || !await this.options.canWriteLine(accountId)) return reject(0, 'send_line_unavailable');
    // A whitelisted member (principal chat-scoped or account-scoped) sends project folder files to the chat of its own job and nothing else.
    // The chat comes from the job row (`ownChat`, set by the repository), never from the tool arguments. A member principal without it has no send.
    const memberMode = input.memberSendScope === 'own_chat_files' || isMemberPrincipalId(input.principalId);
    let memberFolders: readonly string[] = [];
    if (memberMode) {
      const own = input.ownChat;
      if (!own || own.accountId !== accountId || own.chatType !== chatType || own.chatId !== chatId) return reject(0, 'send_not_permitted');
      // The first item is denied and every other item is skipped_after_failure, whatever item kind caused the refusal.
      if (items.some((item) => item.type !== 'file')) return reject(0, 'send_not_permitted');
      memberFolders = await this.options.projectFolders?.(input.jobId).catch(() => []) ?? [];
      if (memberFolders.length === 0) return reject(0, 'send_not_permitted');
    }
    const target = await messages.getAgentSendTarget(accountId, chatType, chatId, client);
    // A direct user MID without a chat that is not a friend (a group or room member, a stranger, a blocked contact, the own MID) gets `not_friend`.
    if (!target) return reject(0, chatType === 'direct' && USER_MID_PATTERN.test(chatId) ? 'not_friend' : 'send_target_invalid');
    // `session` is valid for an external MCP call to a direct chat: the Primary Admin (tagged) or a contact (docs/design/external-session-contact-reply.md).
    const sessionInput = parsed.data.session;
    let contactSession = false;
    if (sessionInput) {
      if (!input.principalId.startsWith(EXTERNAL_PRINCIPAL_PREFIX) || !this.options.sessions) {
        throw new McpDomainError('INVALID_INPUT', 'session is available to external MCP clients only.');
      }
      if (target.chatType !== 'direct') {
        throw new McpDomainError('INVALID_INPUT', 'session is valid only when the target is a direct chat (the Primary Admin or a contact in list_send_targets).');
      }
      const admin = await findSharedAdminChat(client).catch(() => null);
      contactSession = !(admin && admin.accountId === accountId && target.chatId === admin.adminMid);
    }
    const sentSoFar = await messages.countJobLineSends(input.jobId, client);
    if (sentSoFar + this.pendingForJob(input.jobId) + items.length > SEND_ITEMS_PER_JOB_MAX) return reject(0, 'send_limit_exceeded');

    let workspacePath: string | null = null;
    let projectFolders: readonly string[] = [];
    const hasFile = items.some((item) => item.type === 'file');
    if (memberMode) projectFolders = memberFolders;
    else if (hasFile || (this.options.redactText && items.some((item) => item.type === 'text'))) {
      const job = await client.query<{ workspace_path: string }>('SELECT workspace_path FROM agent_jobs WHERE job_id = $1', [input.jobId]);
      workspacePath = job.rows[0]?.workspace_path ?? await this.options.workspacePath?.() ?? null;
      if (hasFile && workspacePath !== null && this.options.projectFolders) projectFolders = await this.options.projectFolders(input.jobId).catch(() => []);
    }
    const redactText = async (text: string): Promise<string> => this.options.redactText ? await this.options.redactText(text, workspacePath) : text;
    const planned: PlannedItem[] = [];
    for (const [index, item] of items.entries()) {
      if (input.accountScope !== undefined && input.accountScope !== null && item.type === 'message' && !input.accountScope.includes(item.accountId)) {
        return reject(index, 'send_source_unavailable');
      }
      // A member file item has no workspace: prepare() checks the real path against the project folders only.
      const outcome: PlannedItem | { code: SendErrorCode } = memberMode && item.type === 'file'
        ? { index, auditKind: 'file', kind: 'media', mediaKind: 'file', name: path.basename(item.path), source: { type: 'workspace', path: item.path } }
        : await this.planItem(client, item, index, workspacePath, input.accountScope, redactText);
      if ('code' in outcome) return reject(index, outcome.code);
      if (outcome.kind === 'media' && target.chatType === 'room') return reject(index, 'send_media_unsupported_chat');
      // linejs sends an image to a community and has no community file send (the worker answers COMMUNITY_SEND_UNSUPPORTED for a file).
      // A workspace item has its final kind only after prepare() (real path, extension); prepare() checks it again.
      if (outcome.kind === 'media' && target.chatType === 'community' && (outcome.source.type === 'stored'
        ? outcome.mediaKind === 'file' : !IMAGE_EXTENSIONS.has(path.extname(outcome.source.path).toLowerCase()))) return reject(index, 'send_media_unsupported_chat');
      planned.push(outcome);
    }
    // All checks passed: create or renew the session. The tag goes in front of the first text item (or one tag-only text).
    let session: SendPlan['session'];
    if (sessionInput) {
      const record = await this.options.sessions!.upsertSession(client, { sessionKey: sessionInput.key, label: sessionInput.label });
      const tag = sessionTag(record.label, record.seq);
      // A contact gets the message as written: no tag in front of the text and no tag-only text.
      const firstText = contactSession ? -1 : items.findIndex((item) => item.type === 'text');
      if (firstText >= 0) {
        const original = items[firstText] as Extract<McpSendItem, { type: 'text' }>;
        const tagged = await this.planItem(client, { type: 'text', text: `${tag}\n${original.text}` }, firstText, workspacePath, input.accountScope, redactText);
        if ('code' in tagged) return reject(firstText, tagged.code);
        planned[firstText] = tagged;
      }
      session = { key: record.sessionKey, seq: record.seq, label: record.label,
        ...(contactSession ? { contact: true as const } : firstText < 0 ? { tagOnlyText: true as const } : {}) };
    }
    return { kind: 'plan', plan: { jobId: input.jobId, principalId: input.principalId, accountId, chatType: target.chatType,
      chatId: target.chatId, workspacePath: memberMode ? null : workspacePath, ...(projectFolders.length > 0 ? { projectFolders } : {}),
      ...(memberMode ? { memberFilesOnly: true as const } : {}), items: planned, ...(target.newDirect ? { createDirectConversation: true } : {}),
      ...(session ? { session } : {}) } };
  }

  async finishRejected(outcome: Extract<AuthorizeOutcome, { kind: 'rejected' }>): Promise<void> {
    for (const row of outcome.afterCommitRows ?? []) await this.audit(row);
  }

  /** After a sent item of a direct chat without a row: creates the row (idempotent). A failure never changes the send result. */
  private async ensureConversation(plan: SendPlan): Promise<void> {
    if (!plan.createDirectConversation) return;
    try { await this.options.messages.ensureDirectConversation(plan.accountId, plan.chatId); } catch {
      // The send already happened, so the result stays "sent"; the failure goes to the operational audit.
      recordSendFault(this.options.audit, { accountId: plan.accountId, jobId: plan.jobId, requestId: randomUUID(), operation: 'sendText' },
        { source: 'local', outcome: 'failed', code: 'conversation_write_failed' });
    }
  }

  private async planItem(client: Queryable, item: McpSendItem, index: number, workspacePath: string | null, accountScope?: readonly string[] | null,
    redactText: (text: string) => Promise<string> = async (text) => text):
  Promise<PlannedItem | { code: SendErrorCode }> {
    const messages = this.options.messages;
    if (item.type === 'text') {
      const text = await redactText(item.text);
      return { index, auditKind: 'text', kind: 'text', parts: splitDeliveryText(text), byteSize: utf8Length(text) };
    }
    if (item.type === 'file') {
      if (workspacePath === null) return { code: 'send_file_invalid' };
      return { index, auditKind: 'file', kind: 'media', mediaKind: 'file', name: path.basename(item.path), source: { type: 'workspace', path: item.path } };
    }
    if (item.type === 'attachment') {
      const attachment = await messages.getSendAttachment(item.attachmentId, client);
      if (!attachment || attachment.masked || attachment.status !== ATTACHMENT_STORED_STATUS
        || (accountScope !== undefined && accountScope !== null && !accountScope.includes(attachment.accountId))
        || !attachment.relativePath || attachment.sizeBytes === null) return { code: 'send_attachment_unavailable' };
      return { index, auditKind: 'attachment', kind: 'media', mediaKind: attachment.kind === 'image' ? 'image' : 'file',
        name: attachment.name ?? path.posix.basename(attachment.relativePath),
        source: { type: 'stored', relativePath: attachment.relativePath, sizeBytes: attachment.sizeBytes, sha256: attachment.sha256 } };
    }
    const source = await messages.resolveSendSourceMessage(
      { accountId: item.accountId, chatType: item.chatType, chatId: item.chatId, messageId: item.messageId }, client);
    if (!source || source.masked || (accountScope !== undefined && accountScope !== null && !accountScope.includes(item.accountId))) return { code: 'send_source_unavailable' };
    if (source.kind === 'text') {
      if (!source.text) return { code: 'send_source_unavailable' };
      return { index, auditKind: 'message', kind: 'text', parts: splitDeliveryText(source.text), byteSize: utf8Length(source.text) };
    }
    if (source.kind !== 'image' && source.kind !== 'file' && source.kind !== 'video' && source.kind !== 'audio') {
      return { code: 'send_kind_unsupported' };
    }
    const attachment = source.attachments.find((candidate) => candidate.status === ATTACHMENT_STORED_STATUS
      && candidate.relativePath !== null && candidate.sizeBytes !== null);
    if (!attachment) return { code: 'send_attachment_unavailable' };
    return { index, auditKind: 'message', kind: 'media', mediaKind: source.kind === 'image' ? 'image' : 'file',
      name: attachment.name ?? path.posix.basename(attachment.relativePath!),
      source: { type: 'stored', relativePath: attachment.relativePath!, sizeBytes: attachment.sizeBytes!, sha256: attachment.sha256 } };
  }

  /** File system checks (no hashing) for every media item; a failure refuses the whole call before anything is queued. */
  private async prepare(plan: SendPlan): Promise<{ ok: true; items: ReadyItem[] } | { ok: false; index: number; code: SendErrorCode }> {
    const ready: ReadyItem[] = [];
    let workspaceReal: string | null = null;
    let projectReals: string[] | null = null;
    for (const item of plan.items) {
      if (item.kind === 'text') { ready.push(item); continue; }
      const unavailable: SendErrorCode = item.source.type === 'stored' ? 'send_attachment_unavailable' : 'send_file_invalid';
      let absolutePath: string;
      let mediaKind = item.mediaKind;
      let name = item.name;
      try {
        if (item.source.type === 'stored') {
          const resolved = await resolveManagedAttachment(this.options.attachmentRoot, item.source.relativePath);
          if (!resolved) return { ok: false, index: item.index, code: unavailable };
          absolutePath = resolved;
        } else if (plan.memberFilesOnly) {
          // A member sends a file of a bound project folder only, given by its full path. The work directory is never a source.
          if (!path.isAbsolute(item.source.path)) return { ok: false, index: item.index, code: unavailable };
          const real = await realpath(item.source.path);
          if (projectReals === null) {
            projectReals = [];
            for (const folder of plan.projectFolders ?? []) { try { projectReals.push(await realpath(folder)); } catch { /* left out */ } }
          }
          if (!projectReals.some((folder) => isInside(folder, real))) return { ok: false, index: item.index, code: unavailable };
          absolutePath = real;
          name = path.basename(real);
          mediaKind = IMAGE_EXTENSIONS.has(path.extname(real).toLowerCase()) ? 'image' : 'file';
        } else {
          workspaceReal ??= await realpath(plan.workspacePath!);
          const real = await realpath(path.resolve(workspaceReal, item.source.path));
          if (!isInside(workspaceReal, real)) {
            // A bound project folder is allowed too; a folder that cannot be resolved now is left out. Both sides are canonical.
            if (projectReals === null) {
              projectReals = [];
              for (const folder of plan.projectFolders ?? []) { try { projectReals.push(await realpath(folder)); } catch { /* left out */ } }
            }
            if (!projectReals.some((folder) => isInside(folder, real))) return { ok: false, index: item.index, code: unavailable };
          }
          absolutePath = real;
          name = path.basename(real);
          mediaKind = IMAGE_EXTENSIONS.has(path.extname(real).toLowerCase()) ? 'image' : 'file';
        }
        // linejs has no community file send: only an image goes to a community.
        if (plan.chatType === 'community' && mediaKind === 'file') return { ok: false, index: item.index, code: 'send_media_unsupported_chat' };
        const info = await stat(absolutePath);
        if (!info.isFile() || info.size < 1) return { ok: false, index: item.index, code: unavailable };
        if (item.source.type === 'stored' && info.size !== item.source.sizeBytes) return { ok: false, index: item.index, code: unavailable };
        if (info.size > (mediaKind === 'image' ? SEND_IMAGE_MAX_BYTES : SEND_FILE_MAX_BYTES)) {
          return { ok: false, index: item.index, code: 'send_too_large' };
        }
        ready.push({ ...item, mediaKind, name: truncateFileName(name), absolutePath, sizeBytes: info.size,
          expectedSha256: item.source.type === 'stored' ? item.source.sha256 : null });
      } catch { return { ok: false, index: item.index, code: unavailable }; }
    }
    return { ok: true, items: ready };
  }

  /** Writes one audit row; one retry on error, then an operational audit failure. It never throws and never changes a send result. */
  private audit(row: LineSendAuditRow): Promise<void> {
    const write = this.writeAudit(row);
    this.inflightAudits.add(write);
    void write.finally(() => { this.inflightAudits.delete(write); });
    return write;
  }

  private async writeAudit(row: LineSendAuditRow): Promise<void> {
    let lastError: unknown;
    // One send_id for both writes: a retry after a write that did commit makes no second row (ON CONFLICT DO NOTHING).
    const stable: LineSendAuditRow = { ...row, sendId: row.sendId ?? randomUUID() };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try { await this.options.messages.recordLineSend(stable); return; } catch (error) { lastError = error; }
    }
    try {
      this.options.audit?.failure?.(diagnosticFailure('database', 'persist', lastError),
        { accountId: row.accountId, jobId: row.jobId, requestId: randomUUID() });
    } catch { /* the audit never blocks or reveals a send */ }
  }

  /** Writes the skipped row of an item that did not start. The tag of a session call is not an item and has no row. */
  private async auditSkipped(plan: SendPlan, item: PlannedItem | ReadyItem, code: SkipCode): Promise<void> {
    if (item.index < 0) return;
    await this.audit({ jobId: plan.jobId, accountId: plan.accountId, principalId: plan.principalId, chatType: plan.chatType,
      chatId: plan.chatId, itemIndex: item.index, itemKind: item.auditKind, byteSize: item.kind === 'text' ? item.byteSize : 'sizeBytes' in item ? item.sizeBytes : 0,
      status: 'skipped', errorCode: code });
  }

  /**
   * Sends one text that Main itself owns (a system message schedule) through the SAME queue, per-account pacing, write gate,
   * binding / mode-ack checks and audit as send_to_target; only the principal ('system:schedule') and the audit job id (the run id)
   * differ. Text over the per-message limit is split by splitDeliveryText. It never runs inside a database transaction and is never
   * retried: `unknown` is final.
   */
  async sendSystemText(input: SystemTextInput): Promise<SystemTextResult> {
    const principalId = input.principalId ?? SYSTEM_SCHEDULE_PRINCIPAL;
    const unavailable: SystemTextResult = { status: 'failed', code: 'send_line_unavailable' };
    // A forwarded message is the user's own text and stays exact; every other system text hides the app paths.
    const text = this.options.redactText && principalId !== SYSTEM_FORWARD_PRINCIPAL
      ? await Promise.resolve(this.options.redactText(input.text, null)).catch(() => input.text) : input.text;
    const parts = input.physicalPart && principalId === SYSTEM_FORWARD_PRINCIPAL
      ? (text.length <= 4900 ? [text] : []) : splitDeliveryText(text);
    if (this.stopping || parts.length === 0) return unavailable;
    const messages = this.options.messages;
    const byteSize = utf8Length(text);
    let accountId: string | null;
    try { accountId = await messages.findAgentSendAccount(); } catch { return unavailable; }
    if (!accountId) return unavailable;
    const deny = async (code: SendErrorCode): Promise<SystemTextResult> => {
      await this.audit({ jobId: input.runId, accountId: accountId!, principalId, chatType: input.target.chatType,
        chatId: input.target.chatId, itemIndex: 0, itemKind: 'text', byteSize, status: 'denied', errorCode: code });
      return { status: 'failed', code };
    };
    if (accountId !== input.target.accountId || !await this.options.canWriteLine(accountId)) return deny('send_line_unavailable');
    const target = await messages.getSendTarget(accountId, input.target.chatType, input.target.chatId).catch(() => null);
    if (!target) return deny('send_target_invalid');
    const plan: SendPlan = { jobId: input.runId, principalId, accountId, chatType: target.chatType,
      chatId: target.chatId, workspacePath: null, items: [{ index: 0, auditKind: 'text', kind: 'text', parts, byteSize }],
      ...(input.onMessageSent ? { onMessageSent: input.onMessageSent } : {}) };
    const output = await this.run(plan, { signal: input.signal ?? new AbortController().signal, isLive: () => !this.stopping,
      ...(input.validateBeforeSend ? { validateBeforeSend: input.validateBeforeSend } : {}) });
    const result = output.results[0];
    if (result?.status === 'sent') return { status: 'sent' };
    if (result?.status === 'unknown') return { status: 'unknown', code: 'send_unknown' };
    if (result?.status === 'skipped') return { status: 'failed', code: 'send_line_unavailable' };
    return { status: 'failed', code: result?.status === 'failed' ? result.code ?? 'send_failed' : 'send_line_unavailable' };
  }

  async sendSystemAttachment(input: Omit<SystemTextInput,'text'> & { attachmentId:string;
    source:{accountId:string;chatType:string;chatId:string;messageId:string} }):Promise<SystemTextResult> {
    const fail: SystemTextResult={status:'failed',code:'send_attachment_unavailable'};
    if(this.stopping || input.target.chatType==='room' || !input.validateBeforeSend) return fail;
    const accountId=await this.options.messages.findAgentSendAccount();
    if(accountId!==input.target.accountId || !accountId || !await this.options.canWriteLine(accountId)) return fail;
    if(!await this.options.messages.getSendTarget(accountId,input.target.chatType,input.target.chatId)) return fail;
    const source=await this.options.messages.resolveSendSourceMessage(input.source);
    const attachment=source?.attachments.find((candidate)=>candidate.attachmentId===input.attachmentId);
    if(!source || source.masked || !attachment || attachment.accountId!==input.source.accountId
      || attachment.status!==ATTACHMENT_STORED_STATUS || !attachment.relativePath || !attachment.sha256 || attachment.sizeBytes===null) return fail;
    const plan:SendPlan={jobId:input.runId,principalId:SYSTEM_FORWARD_PRINCIPAL,accountId,chatType:input.target.chatType,
      chatId:input.target.chatId,workspacePath:null,managedForward:{attachmentId:input.attachmentId,source:input.source},
      items:[{index:0,auditKind:'attachment',kind:'media',mediaKind:attachment.kind==='image'?'image':'file',
        name:attachment.name??path.posix.basename(attachment.relativePath),source:{type:'stored',relativePath:attachment.relativePath,
          sizeBytes:attachment.sizeBytes,sha256:attachment.sha256}}]};
    const output=await this.run(plan,{signal:input.signal??this.controller.signal,isLive:()=>!this.stopping,validateBeforeSend:input.validateBeforeSend});
    const result=output.results[0];
    if(result?.status==='sent') return {status:'sent'};
    if(result?.status==='unknown') return {status:'unknown',code:'send_unknown'};
    return {status:'failed',code:result?.status==='failed'?result.code??'send_failed':'send_line_unavailable'};
  }

  private async currentBinding(accountId: string): Promise<ActiveBinding | null> {
    if (!await this.options.canWriteLine(accountId)) return null;
    const binding = await this.options.worker.binding(accountId);
    const acknowledged = !this.options.worker.waitModeAck || await this.options.worker.waitModeAck(accountId, 'ACTIVE_CONTROL', 0);
    return binding && binding.mode === 'ACTIVE_CONTROL' && acknowledged ? binding : null;
  }

  /** A refused call: the item at `index` is denied with `code`; every other item is skipped_after_failure. */
  private async writeRefusal(plan: SendPlan, index: number, code: SendErrorCode): Promise<void> {
    const item = plan.items[index]!;
    await this.audit({ jobId: plan.jobId, accountId: plan.accountId, principalId: plan.principalId, chatType: plan.chatType,
      chatId: plan.chatId, itemIndex: index, itemKind: item.auditKind, byteSize: item.kind === 'text' ? item.byteSize : 0,
      status: 'denied', errorCode: code });
    for (const [other, otherItem] of plan.items.entries()) {
      if (other === index) continue;
      await this.audit({ jobId: plan.jobId, accountId: plan.accountId, principalId: plan.principalId, chatType: plan.chatType,
        chatId: plan.chatId, itemIndex: other, itemKind: otherItem.auditKind, byteSize: otherItem.kind === 'text' ? otherItem.byteSize : 0,
        status: 'skipped', errorCode: 'skipped_after_failure' });
    }
  }

  /** The authorize transaction committed but the call never reached run(): it counts as a refusal of item 0. It never throws. */
  async abandonPlan(plan: SendPlan, cause: 'cancelled' | 'refused'): Promise<void> {
    try {
      if (plan.items.length === 0) return;
      if (this.stopping || cause === 'cancelled') await this.skipEveryItem(plan);
      else await this.writeRefusal(plan, 0, 'send_line_unavailable');
    } catch { /* the audit never blocks the error response */ }
  }

  /** A cancel or a stop before the queue: every item is skipped_stopping (service stopping) or skipped_cancelled; no denied row. */
  private async skipEveryItem(plan: SendPlan): Promise<void> {
    const code: SkipCode = this.stopping ? 'skipped_stopping' : 'skipped_cancelled';
    for (const item of plan.items) await this.auditSkipped(plan, item, code);
  }

  /** Tracks the call until it settles, so shutdown also waits for a call that is still in prepare or the binding read. */
  run(plan: SendPlan, context: { signal: AbortSignal; isLive(): boolean; validateBeforeSend?: (binding: WorkerBinding) => Promise<boolean> }): Promise<McpSendToTargetOutput> {
    const running = this.runCall(plan, context);
    const tracked = running.then(() => undefined, () => undefined);
    this.inflightRuns.add(tracked);
    void tracked.finally(() => { this.inflightRuns.delete(tracked); });
    return running;
  }

  private async runCall(plan: SendPlan, context: { signal: AbortSignal; isLive(): boolean; validateBeforeSend?: (binding: WorkerBinding) => Promise<boolean> }): Promise<McpSendToTargetOutput> {
    const count = plan.items.length;
    const refuse = async (index: number, code: SendErrorCode): Promise<McpSendToTargetOutput> => {
      // A cancel or a stop during prepare or the binding read wins over a later refusal: all items are skipped, no denied row.
      if (this.stopping || context.signal.aborted || !context.isLive()) return skipAll();
      await this.writeRefusal(plan, index, code);
      return failedAt(count, index, code);
    };
    /** A cancel or a stop before the queue: every item is skipped (skipped_cancelled or skipped_stopping); no denied row. */
    const skipAll = async (): Promise<McpSendToTargetOutput> => {
      await this.skipEveryItem(plan);
      return failedAt(count, 0, 'send_line_unavailable');
    };
    if (this.stopping || context.signal.aborted || !context.isLive()) return skipAll();
    const prepared = await this.prepare(plan);
    if (!prepared.ok) return refuse(prepared.index, prepared.code);
    // A binding read that throws is a refusal like a missing binding: first item denied, the others skipped_after_failure.
    const binding = await this.currentBinding(plan.accountId).catch(() => null);
    if (!binding) return refuse(0, 'send_line_unavailable');
    // A call with a session and no text item sends the tag first as one extra text message. It has index -1 and is not an item.
    const tagItems: ReadyItem[] = plan.session?.tagOnlyText
      ? (() => { const tag = sessionTag(plan.session.label, plan.session.seq);
        return [{ index: -1, auditKind: 'text', kind: 'text', parts: [tag], byteSize: utf8Length(tag) } satisfies ReadyItem]; })()
      : [];
    if (this.queue.length + count + tagItems.length > SEND_PENDING_MAX) return refuse(0, 'send_limit_exceeded');
    if (this.stopping || context.signal.aborted || !context.isLive()) return skipAll();

    const call: CallState = { plan, isLive: context.isLive, halted: false,
      baseline: { controlEpoch: binding.controlEpoch, workerInstanceId: binding.workerInstanceId },
      ...(context.validateBeforeSend ? { validateBeforeSend: context.validateBeforeSend } : {}) };
    const release = () => { void this.haltQueued(call, 'skipped_cancelled'); };
    const results = [...tagItems, ...prepared.items].map((item) => new Promise<McpSendResult>((resolve) => {
      this.queue.push({ call, item, resolve });
    }));
    context.signal.addEventListener('abort', release, { once: true });
    const timer = setTimeout(release, this.callBudgetMs);
    this.pump();
    try {
      const all = await Promise.all(results);
      const tagResult = all.find((result) => result.index < 0);
      const itemResults = all.filter((result) => result.index >= 0);
      // A tag that did not go out stops the call. The failure is reported on the first item.
      if (tagResult && tagResult.status !== 'sent' && tagResult.status !== 'skipped' && itemResults[0]) itemResults[0] = { ...tagResult, index: 0 };
      return { results: itemResults };
    } finally {
      clearTimeout(timer);
      context.signal.removeEventListener('abort', release);
    }
  }

  /** Marks the call finished and resolves its waiting items as skipped; an item already in flight still ends normally. */
  private haltQueued(call: CallState, reason: SkipCode): Promise<void> {
    call.halted = true;
    call.haltReason ??= reason;
    return this.purge((entry) => entry.call === call, reason);
  }

  /** Removes the matching waiting items at once, writes one skipped row for each, then resolves them as skipped. */
  private async purge(match: (entry: QueueEntry) => boolean, reason: SkipCode): Promise<void> {
    const kept: QueueEntry[] = [];
    const removed: QueueEntry[] = [];
    for (const entry of this.queue) {
      if (match(entry)) removed.push(entry); else kept.push(entry);
    }
    this.queue = kept;
    await Promise.all(removed.map(async (entry) => {
      try { await this.auditSkipped(entry.call.plan, entry.item, reason); }
      finally { entry.resolve(skipped(entry.item.index)); }
    }));
  }

  private pump(): void {
    if (this.pumping) return;
    this.pumping = this.loop().finally(() => {
      this.pumping = undefined;
      if (!this.stopping && this.queue.length) this.pump();
    });
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      const entry = this.queue.shift();
      if (!entry) return;
      this.active = entry;
      let result: McpSendResult;
      try { result = await this.process(entry); }
      catch {
        const fault: SendFault = { source: 'local', outcome: 'unknown', code: 'process_error' };
        result = { index: entry.item.index, status: 'unknown', code: 'send_unknown', detail: sendFaultDetail(fault) };
        // An exception that gives unknown writes one unknown row (the tag of a session call is not an item and has no row).
        if (entry.item.index >= 0) {
          const { plan } = entry.call;
          await this.audit({ jobId: plan.jobId, accountId: plan.accountId, principalId: plan.principalId, chatType: plan.chatType,
            chatId: plan.chatId, itemIndex: entry.item.index, itemKind: entry.item.auditKind,
            byteSize: entry.item.kind === 'text' ? entry.item.byteSize : entry.item.sizeBytes,
            status: 'unknown', errorCode: sendFaultDbCode(fault) });
        }
        recordSendFault(this.options.audit, { accountId: entry.call.plan.accountId, jobId: entry.call.plan.jobId, requestId: randomUUID(),
          operation: entry.item.kind === 'text' ? 'sendText' : 'sendMedia' }, fault);
      }
      finally { this.active = undefined; }
      // A failed or unknown result (the tag included) stops the call: the other items are skipped_after_failure.
      if (result.status === 'failed' || result.status === 'unknown') {
        void this.haltQueued(entry.call, 'skipped_after_failure');
      } else if (entry.item.index < 0 && result.status === 'skipped') {
        // A tag that ends skipped was stopped, cancelled or released, not failed: the items get the same cause.
        void this.haltQueued(entry.call, this.stopping ? 'skipped_stopping' : entry.call.haltReason ?? 'skipped_cancelled');
      }
      entry.resolve(result);
    }
  }

  private async process(entry: QueueEntry): Promise<McpSendResult> {
    const { call, item } = entry;
    const { plan } = call;
    const index = item.index;
    /** The item did not start: one skipped row with the cause (a stop, a cancel or an earlier failure), then the skipped result. */
    const skipNow = async (): Promise<McpSendResult> => {
      await this.auditSkipped(plan, item, this.stopping ? 'skipped_stopping' : call.haltReason ?? 'skipped_cancelled');
      return skipped(index);
    };
    if (call.halted || this.stopping || !call.isLive()) return skipNow();
    const byteSize = item.kind === 'text' ? item.byteSize : item.sizeBytes;
    // The session tag (index -1) is not an item and writes no agent_line_sends row. Its failure goes to the operational audit
    // (outcomeResult does that for a send fault; a refusal before the send is reported here) and the call stops.
    const record = async (status: LineSendAuditRow['status'], code: string | null): Promise<void> => {
      if (index < 0) {
        if (status === 'denied' || status === 'unknown' || status === 'failed') {
          recordSendFault(this.options.audit, { accountId: plan.accountId, jobId: plan.jobId, requestId: randomUUID(), operation: 'sendText' },
            { source: 'local', outcome: status === 'unknown' ? 'unknown' : 'failed', code: 'line_unavailable' });
        }
        return;
      }
      await this.audit({ jobId: plan.jobId, accountId: plan.accountId, principalId: plan.principalId, chatType: plan.chatType,
        chatId: plan.chatId, itemIndex: index, itemKind: item.auditKind, byteSize, status, errorCode: code });
    };
    const unavailable = async (sent: boolean): Promise<McpSendResult> => {
      // A capability released (or a shutdown) between two steps is a stop, not a failure, when nothing went out.
      if (!sent && (this.stopping || !call.isLive())) return skipNow();
      await record(sent ? 'failed' : 'denied', 'send_line_unavailable');
      return { index, status: 'failed', code: 'send_line_unavailable' };
    };
    /** The same binding the call was authorized under, still ACTIVE_CONTROL and acknowledged; null means drift. */
    const fresh = async (): Promise<ActiveBinding | null> => {
      if (this.stopping || !call.isLive()) return null;
      const binding = await this.currentBinding(plan.accountId);
      return binding && binding.controlEpoch === call.baseline.controlEpoch
        && binding.workerInstanceId === call.baseline.workerInstanceId ? binding : null;
    };
    /** The worker result is the truth only when it matches this request and binding; the worker error code and detail are kept. */
    let sentMessageId: string | null = null;
    const finish = (result: SendResult, requestId: string, binding: ActiveBinding): 'sent' | SendFault => {
      const matches = result.requestId === requestId && result.accountId === plan.accountId
        && result.workerInstanceId === binding.workerInstanceId && result.controlEpoch === binding.controlEpoch;
      if (!matches) return { source: 'local', outcome: 'unknown', code: 'result_mismatch' };
      if (result.status === 'sent') {
        sentMessageId = result.messageId ?? null;
        // LINE returns no message id for an image sent to a community (SquareChat.sendImage); that result is a sent message.
        if (!result.messageId && plan.chatType === 'community' && item.kind === 'media') return 'sent';
        return result.messageId ? 'sent' : { source: 'local', outcome: 'unknown', code: 'no_message_id' };
      }
      return workerFault(result, result.status === 'failed' ? 'failed' : 'unknown');
    };
    /**
     * Stores the LINE message id of the message that was just sent for the session of the call. For a contact it also opens or extends
     * the watch of the chat. A failure never changes the result.
     */
    const rememberSessionMessage = async (): Promise<void> => {
      if (plan.onMessageSent && sentMessageId !== null) {
        try { await plan.onMessageSent(sentMessageId); }
        catch { recordSendFault(this.options.audit, { accountId: plan.accountId, jobId: plan.jobId, requestId: randomUUID(), operation: 'sendText' },
          { source: 'local', outcome: 'failed', code: 'session_write_failed' }); }
      }
      if (!plan.session || !this.options.sessions || sentMessageId === null) return;
      try {
        await this.options.sessions.recordMessage({ accountId: plan.accountId, lineMessageId: sentMessageId, sessionKey: plan.session.key });
        if (plan.session.contact) {
          await this.options.sessions.openOrExtendWatch({ sessionKey: plan.session.key, chatId: plan.chatId });
        }
      } catch {
        recordSendFault(this.options.audit, { accountId: plan.accountId, jobId: plan.jobId, requestId: randomUUID(), operation: 'sendText' },
          { source: 'local', outcome: 'failed', code: 'session_write_failed' });
      }
    };
    /**
     * A target that was a new direct chat at authorization (no conversation row) is checked again just before the worker send: it needs a
     * row now (an earlier item of the call may have made it) or a friend contact. A failed read counts as no.
     */
    const targetStillAllowed = async (): Promise<boolean> => {
      if (!plan.createDirectConversation) return true;
      return await this.options.messages.getAgentSendTarget(plan.accountId, 'direct', plan.chatId).catch(() => null) !== null;
    };
    const refuseNotFriend = async (): Promise<McpSendResult> => {
      await record('denied', 'not_friend');
      return { index, status: 'failed', code: 'not_friend', message: NOT_FRIEND_MESSAGE };
    };
    const operation = item.kind === 'text' ? 'sendText' as const : 'sendMedia' as const;
    const outcomeResult = async (fault: SendFault, requestId: string): Promise<McpSendResult> => {
      const code: SendErrorCode = fault.outcome === 'failed' ? 'send_failed' : 'send_unknown';
      if (index >= 0) await record(fault.outcome, sendFaultDbCode(fault));
      recordSendFault(this.options.audit, { accountId: plan.accountId, jobId: plan.jobId, requestId, operation }, fault);
      return { index, status: fault.outcome, code, detail: sendFaultDetail(fault) };
    };

    /** One `unknown` row and result for a split text item that stopped after at least one part was sent. */
    const partlySent = async (): Promise<McpSendResult> => {
      await record('unknown', 'send_unknown_line_unavailable');
      return { index, status: 'unknown', code: 'send_unknown' };
    };

    if (item.kind === 'text') {
      let sentParts = 0;
      for (const part of item.parts) {
        const binding = await fresh();
        // An earlier part is already in LINE, so every later exit of this item (binding loss, stop, validate refusal, fault) is unknown.
        if (!binding) return sentParts > 0 ? partlySent() : unavailable(false);
        if(call.validateBeforeSend) {
          let valid=false;
          try { valid=await call.validateBeforeSend(binding); } catch { valid=false; }
          if(!valid) {
            if (sentParts > 0) return partlySent();
            await record('denied','send_line_unavailable'); return skipped(index);
          }
        }
        if (sentParts === 0 && !await targetStillAllowed()) return refuseNotFriend();
        const requestId = randomUUID();
        let outcome: 'sent' | SendFault;
        try {
          const result = await this.options.worker.send({ type: 'sendText', accountId: plan.accountId, chatType: plan.chatType,
            chatId: plan.chatId, workerInstanceId: binding.workerInstanceId, controlEpoch: binding.controlEpoch, requestId,
            text: part, replyToMessageId: null }, this.controller.signal);
          outcome = finish(result, requestId, binding);
        } catch (error) { outcome = gatewayFault(error); }
        // An earlier part is already in LINE, so any fault of a later part leaves the item unknown (a retry would send that part again).
        if (outcome !== 'sent' && sentParts > 0 && outcome.outcome === 'failed') outcome = { ...outcome, outcome: 'unknown' };
        if (outcome !== 'sent') return outcomeResult(outcome, requestId);
        await rememberSessionMessage();
        sentParts += 1;
      }
      await record('sent', null);
      await this.ensureConversation(plan);
      return { index, status: 'sent' };
    }

    const sendMedia = this.options.worker.sendMedia;
    if (!sendMedia || plan.chatType === 'room') return unavailable(false);
    const changed: SendErrorCode = item.source.type === 'stored' ? 'send_attachment_unavailable' : 'send_file_invalid';
    let hashed: { sha256: string; size: number };
    try { hashed = await hashFile(item.absolutePath, this.controller.signal); }
    catch {
      await record('denied', changed);
      return { index, status: 'failed', code: changed };
    }
    if (hashed.size !== item.sizeBytes || (item.expectedSha256 !== null && item.expectedSha256 !== hashed.sha256)) {
      await record('denied', changed);
      return { index, status: 'failed', code: changed };
    }
    const binding = await fresh();
    if (!binding) return unavailable(false);
    if(plan.managedForward) {
      const source=await this.options.messages.resolveSendSourceMessage(plan.managedForward.source);
      const current=source?.attachments.find((candidate)=>candidate.attachmentId===plan.managedForward!.attachmentId);
      if(!source || source.masked || !current || current.status!==ATTACHMENT_STORED_STATUS || current.relativePath!==
        (item.source.type==='stored'?item.source.relativePath:null) || current.sha256!==hashed.sha256 || current.sizeBytes!==hashed.size) return unavailable(false);
      const held=item.source.type==='stored' ? await openManagedBlob(this.options.attachmentRoot,item.source.relativePath,this.controller.signal).catch(()=>null) : null;
      if(!held) return unavailable(false);
      try {
        const bytes=await readHeldBytes(held,item.mediaKind==='image'?SEND_IMAGE_MAX_BYTES:SEND_FILE_MAX_BYTES,this.controller.signal);
        if(!bytes || createHash('sha256').update(bytes).digest('hex')!==hashed.sha256) return unavailable(false);
      } finally { await held.close(); }
    }
    if(call.validateBeforeSend && !await call.validateBeforeSend(binding).catch(()=>false)) return unavailable(false);
    if (!await targetStillAllowed()) return refuseNotFriend();
    const requestId = randomUUID();
    let outcome: 'sent' | SendFault;
    try {
      const result = await sendMedia.call(this.options.worker, { accountId: plan.accountId, workerInstanceId: binding.workerInstanceId,
        controlEpoch: binding.controlEpoch, chatType: plan.chatType, chatId: plan.chatId, requestId, kind: item.mediaKind,
        filePath: item.absolutePath, fileName: item.name, sizeBytes: item.sizeBytes, sha256: hashed.sha256 } as SendMediaRequest,
      this.controller.signal);
      outcome = finish(result, requestId, binding);
    } catch (error) { outcome = gatewayFault(error); }
    if (outcome !== 'sent') return outcomeResult(outcome, requestId);
    await rememberSessionMessage();
    await record('sent', null);
    await this.ensureConversation(plan);
    return { index, status: 'sent' };
  }

  /** Drops every pending item, aborts the in-flight send and waits a bounded time for the loop to end. */
  async shutdown(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    const purged = this.purge(() => true, 'skipped_stopping');
    this.controller.abort();
    const loop = this.pumping;
    // The wait for the skipped-row writes and for the loop is inside the one shutdown timeout, so a hung database write cannot hang shutdown.
    // Audit writes that start later (for example the halt of the item in flight) join the set; wait until the set is empty.
    const drained = (async (): Promise<void> => {
      await Promise.all([purged.catch(() => undefined), loop?.catch(() => undefined)]);
      // A run() in prepare or the binding read settles after it sees stopping and writes its skipped rows.
      while (this.inflightRuns.size > 0) await Promise.all([...this.inflightRuns]);
      while (this.inflightAudits.size > 0) await Promise.all([...this.inflightAudits]);
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([drained, new Promise<void>((resolve) => { timer = setTimeout(resolve, SHUTDOWN_DRAIN_MS); })]);
    } finally { if (timer) clearTimeout(timer); }
  }
}
