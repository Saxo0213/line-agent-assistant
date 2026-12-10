import { ACP_BOT_TOOL_NAMES, isAcpBotToolName, CODEX_ASSIST_TOOL_NAME, DELETE_FILES_TOOL_NAME, SAVE_MESSAGE_ATTACHMENT_TOOL_NAME,isAgentMemoryToolName, isAgentWorkerToolName, isReplyPlanToolName, type ChatNotesChat, type TodoChat, type TodoToolName, TODO_ADD_TOOL_NAME, TODO_LIST_TOOL_NAME, TODO_UPDATE_TOOL_NAME, isTodoToolName, GET_CHAT_NOTES_TOOL_NAME, UPDATE_CHAT_NOTES_TOOL_NAME, AGENT_TASK_ADMIN_TOOL_NAMES,AGENT_TASK_JOB_TOOL_NAMES, isAgentTaskToolName, isAgentMcpExtensionToolName, EXTERNAL_SESSION_TOOL_NAMES, FORWARD_TO_SESSION_TOOL_NAME, GET_CHAT_RULES_TOOL_NAME, SET_CHAT_RULES_TOOL_NAME, GET_SUMMARY_GUIDE_TOOL_NAME, SET_SUMMARY_GUIDE_TOOL_NAME, isExternalSessionToolName, AGENT_ROOM_HISTORY_TOOL_NAME, isChatDownloadFolderToolName, SET_CHAT_DEFAULT_DOWNLOAD_FOLDER_TOOL_NAME,LIST_SEND_TARGETS_TOOL_NAME, READ_MESSAGE_ATTACHMENT_TOOL_NAME, SEND_TO_TARGET_TOOL_NAME, SCHEDULE_TOOL_NAMES, isScheduleToolName, MCP_TOOL_EFFECTS, MCP_TOOL_PERMISSIONS, MCP_TOOL_NAMES, McpToolNameSchema, type McpInternalToolName, type EffectivePermissions, type ConversationKey, type McpToolName } from '@line-agent/contracts';
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { lockAndCheckAgentAuthorization, lockAndCheckFreeMode } from './agent-authorization.js';
import { findSharedAdminChat, type SharedAdminChat } from './agent-repository.js';
import { FREE_MODE_MEMBER_ID, allPermissions, findPrimaryAdminUser, isGroupAdmin, resolveLinkedChats, resolveUserPermissions, type JobPrincipal } from './agent-permissions.js';
import { parseRoleScope, type ProductRole } from './managed-mcp-scopes.js';
import { resolveAccountRefs } from './account-ref.js';
import { resolveAgentMemoryActor, type AgentMemoryActor } from './agent-memory-actor.js';

/** Fixed principal and account scopes of the token-less external local MCP client. */
export const LOCAL_CLIENT_PRINCIPAL_ID = 'local-client';
const LOCAL_CLIENT_ACCOUNT_SCOPES = ['role:AGENT', 'role:PRIMARY_ADMIN'] as const;

export type McpErrorCode =
  | 'MCP_INVALID_ACCOUNT_SCOPE'
  | 'AUTH_INVALID'
  | 'REVOKED'
  | 'EXPIRED'
  | 'SCOPE_DENIED'
  | 'PERMISSION_DENIED'
  | 'RATE_LIMITED'
  | 'CONTROL_CHANGED'
  | 'APPROVAL_REQUIRED'
  | 'INVALID_INPUT';

export class McpDomainError extends Error {
  constructor(
    public readonly code: McpErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'McpDomainError';
  }
}

/**
 * Only the Primary Admin's LINE jobs, the desktop operator's Agent room jobs and the operator's scheduled runs may send to LINE;
 * never a friend, room-grant user or external token.
 */
export const mayLineSend = (principalId: string): boolean =>
  principalId === 'internal:ui' || principalId === SCHEDULE_PRINCIPAL_ID || principalId.startsWith('internal:primary_admin:')
  || principalId.startsWith(TASK_PRINCIPAL_PREFIX);

/**
 * What a principal may do with `send_to_target`.
 * - `full`: every send and schedule tool (see `mayLineSend`).
 * - `own_chat_files`: a whitelisted member (chat-scoped or account-scoped principal). Only `send_to_target`, only to the chat of the job,
 *   only `file` items that are inside a project folder bound to that chat. Never `list_send_targets`, never the schedule tools.
 * - `null`: no send tool.
 */
export type LineSendAbility = 'full' | 'own_chat_files';

/** True for the principal id of a whitelisted member job (also a group free-mode job): `internal:chat_scoped:...` or `internal:account_scoped:...`. */
export const isMemberPrincipalId = (principalId: string): boolean =>
  principalId.startsWith('internal:chat_scoped:') || principalId.startsWith('internal:account_scoped:');

/** The one decision of the send ability of a principal id. The MCP server and the prompt both use it. */
export const lineSendAbility = (principalId: string): LineSendAbility | null =>
  mayLineSend(principalId) ? 'full' : isMemberPrincipalId(principalId) ? 'own_chat_files' : null;

/**
 * The send ability of a resolved internal principal. `own_chat_files` needs a WHITELISTED member: `chatFolderScope === 'own_chat'`
 * (resolveInternalPrincipal gives null to a group free-mode job, which has a chat-scoped id too). The tools/call gate and tools/list both use this.
 */
export const resolvedLineSendAbility = (principalId: string, chatFolderScope: ChatFolderScope | null): LineSendAbility | null => {
  const ability = lineSendAbility(principalId);
  return ability === 'own_chat_files' && chatFolderScope !== 'own_chat' ? null : ability;
};

/**
 * `lineSendAbility` for the principal of a job policy. It builds the same principal id that `resolveInternalPrincipal` gives to the job,
 * so the prompt and the MCP server use one decision. A user principal has a chat-scoped id: it has `own_chat_files`. An unresolved principal has none.
 */
export const jobPrincipalLineSendAbility = (principal: JobPrincipal): LineSendAbility | null => {
  switch (principal.kind) {
    case 'operator': return lineSendAbility('internal:ui');
    case 'task': return lineSendAbility(`${TASK_PRINCIPAL_PREFIX}${principal.taskId}`);
    case 'admin': return lineSendAbility(`internal:primary_admin:${principal.userId}`);
    // A group free-mode job is a `user` principal with the free-mode member id: not a whitelisted member, so no send.
    case 'user': return resolvedLineSendAbility('internal:chat_scoped:', principal.senderMid === FREE_MODE_MEMBER_ID ? null : 'own_chat');
    default: return null;
  }
};

/** True when the principal of a job policy has the full send ability (`mayLineSend`). A member has `own_chat_files` only: this is false. */
export const jobPrincipalMayLineSend = (principal: JobPrincipal): boolean => jobPrincipalLineSendAbility(principal) === 'full';

/** Principal of a task run: `internal:task:<taskId>`. Same data scope and permissions as the room operator, one audit identity per task. */
export const TASK_PRINCIPAL_PREFIX = 'internal:task:';

/** codex_assist (the Codex CLI does the work): the desktop operator, the Primary Admin's LINE jobs and task runs. Never a member job, a schedule or an external client. */
export const mayCodexAssist = (principalId: string): boolean =>
  principalId === 'internal:ui' || principalId.startsWith('internal:primary_admin:') || principalId.startsWith(TASK_PRINCIPAL_PREFIX);

/**
 * list_mcp_servers, save_mcp_server, delete_mcp_server and set_mcp_server_enabled (docs/architecture/agent-mcp-extensions.md): the Primary Admin's
 * LINE jobs and the desktop operator only. A member, a task, a schedule and an external token never have them.
 */
export const mayManageMcpExtensions = (principalId: string): boolean => principalId === 'internal:ui' || principalId.startsWith('internal:primary_admin:');

/** The Primary Admin's LINE jobs and the desktop operator list, add and update todos. Every other principal may only add (see todoSourceChat). */
export const mayManageTodos = (principalId: string): boolean => principalId === 'internal:ui' || principalId.startsWith('internal:primary_admin:');

/** The request id of a mention Agent job of a forwarding rule (`schedule:<scheduleId>:forward:<workId>`, see agent-schedule-service). */
const FORWARD_REQUEST_ID = /^schedule:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):forward:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** Who calls the task tools: an admin principal (the room or the Primary Admin), a task job with its own task id, or nobody that may. */
export type AgentTaskCaller = { kind: 'admin' } | { kind: 'task'; taskId: string };
export function agentTaskCallerOf(principalId: string): AgentTaskCaller | null {
  if (principalId === 'internal:ui' || principalId.startsWith('internal:primary_admin:')) return { kind: 'admin' };
  if (principalId.startsWith(TASK_PRINCIPAL_PREFIX) && principalId.length > TASK_PRINCIPAL_PREFIX.length) return { kind: 'task', taskId: principalId.slice(TASK_PRINCIPAL_PREFIX.length) };
  return null;
}
/** True when the caller may call the tool. A task job may call only the job tools, an admin only the admin tools. */
export function mayCallTaskTool(caller: AgentTaskCaller | null, toolName: string): boolean {
  if (!caller || !isAgentTaskToolName(toolName)) return false;
  return (caller.kind === 'admin' ? AGENT_TASK_ADMIN_TOOL_NAMES : AGENT_TASK_JOB_TOOL_NAMES).includes(toolName);
}

/**
 * Full authority over the download folders of any chat of the account: only the Primary Admin's LINE jobs and the desktop
 * operator's Agent room jobs. A scheduled run, a room member and an external token have none.
 * A whitelisted user has the narrower `own_chat` authority (see `ChatFolderScope`).
 */
export const mayManageChatDownloadFolders = (principalId: string): boolean =>
  principalId === 'internal:ui' || principalId.startsWith('internal:primary_admin:');

/**
 * Authority of an internal principal over download folders.
 * - `full`: Primary Admin and the Agent room; any chat, absolute paths, the default folder.
 * - `own_chat`: a whitelisted user's job (direct friend grant); only the chat of the job, classification folders as subfolders of the
 *   default folder, no change of the default folder. A group free-mode (room member) job has none (null).
 */
export type ChatFolderScope = 'full' | 'own_chat';
/** Message of the PERMISSION_DENIED error for an own-chat principal that asks for the default folder tool; the caller maps it to code ADMIN_ONLY. */
export const CHAT_FOLDER_ADMIN_ONLY_MESSAGE = 'ADMIN_ONLY';

/**
 * Principal of a scheduled Agent run. Same data scope and permissions as the room operator (internal:ui), but a distinct audit
 * identity, and it is not an Agent room job: it has no room history. It is accepted by exactly the tools `mayLineSend` gates
 * (list_send_targets, send_to_target and the schedule tools; create/update/delete_schedule are refused for schedule jobs by McpService).
 */
export const SCHEDULE_PRINCIPAL_ID = 'internal:schedule';

/** Data scope derived server-side from the job row; never from tool arguments. */
export type InternalDataScope =
  | { kind: 'full' }
  /** Account scope copied from an externally created schedule to its durable job row. */
  | { kind: 'accounts'; accountIds: readonly string[] }
  /** `records.query_all_chats` ALLOW: every chat of the job's own account, the only widening past the current chat. */
  | { kind: 'account'; accountId: string }
  /** The job's own chat plus the group/room chats of the user's linked folders. */
  | { kind: 'chat'; accountId: string; chatType: ConversationKey['chatType']; chatId: string;
      linkedChats: ReadonlyArray<Pick<ConversationKey, 'chatType' | 'chatId'>> };

export type InternalAgentExecutionContext =
  | { sourceType: 'ui'; requestId?: string }
  | { sourceType: 'line'; jobId: string }
  /**
   * Main itself reading for a program schedule (new_messages) with no job row. Same principal (`internal:schedule`), scope, permissions and
   * audit row as a scheduled Agent run (resolveInternalPrincipal maps a schedule job to this same context); no Agent room history.
   */
  | { sourceType: 'schedule'; accountScope?: readonly string[] | null }
  /**
   * Built-in Agent MCP capability: the durable job row (running, exact generation, account)
   * is rechecked on every request and its source_type decides the authority.
   */
  | { sourceType: 'job'; jobId: string; generation: number; accountId: string | null };

export interface McpAuditRecord {
  auditId: number;
  tokenId: string | null;
  principalId: string;
  initiator: 'user' | 'external_agent' | 'internal_agent';
  action: 'TOKEN_ISSUED' | 'TOKEN_REVOKED' | 'TOOL_CALLED' | 'AUTH_REJECTED';
  toolName: McpInternalToolName | null;
  accountScopes: string[];
  grantVersion: number | null;
  disposition:
    | 'ISSUED'
    | 'REVOKED_BY_OPERATOR'
    | 'ALLOWED'
    | 'AUTH_INVALID'
    | 'REVOKED'
    | 'EXPIRED'
    | 'SCOPE_DENIED'
    | 'PERMISSION_DENIED'
    | 'RATE_LIMITED'
    | 'CONTROL_CHANGED'
    | 'APPROVAL_REQUIRED'
    | 'INVALID_INPUT';
  resultCount: number | null;
  occurredAt: string;
}

export class McpTokenRepository {
  private pendingMcpAcquisitions = 0;
  /** The Agent job of the internal tool call that runs in a transaction. insertAudit writes it to mcp_agent_audit.job_id. */
  private readonly auditJobs = new WeakMap<object, string>();
  constructor(private readonly pool: Pool) {}

  private async withMcpTransaction<T>(signal: AbortSignal | undefined, operation: (client: PoolClient) => Promise<T>): Promise<T> {
    if (signal?.aborted) throw new Error('MCP request cancelled');
    let client: PoolClient | undefined;
    let released = false;
    let cancelled = false;
    const release = (destroy = false) => {
      if (!client || released) return;
      released = true;
      client.release(destroy);
    };
    let rejectCancellation!: (error: Error) => void;
    const cancelledPromise = new Promise<never>((_resolve, reject) => { rejectCancellation = reject; });
    const cancel = () => {
      cancelled = true;
      release(true);
      rejectCancellation(new Error('MCP request cancelled'));
    };
    signal?.addEventListener('abort', cancel, { once: true });

    if (this.pendingMcpAcquisitions >= 8) {
      signal?.removeEventListener('abort', cancel);
      throw new Error('MCP database connection admission limit exceeded');
    }
    this.pendingMcpAcquisitions += 1;
    let acquisitionSettled = false;
    const acquisition = this.pool.connect().then((acquired) => {
      acquisitionSettled = true;
      this.pendingMcpAcquisitions -= 1;
      client = acquired;
      if (cancelled) release(true);
      return acquired;
    }, (error: unknown) => {
      acquisitionSettled = true;
      this.pendingMcpAcquisitions -= 1;
      throw error;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        cancelled = true;
        release(true);
        reject(new Error('MCP database acquisition or transaction deadline exceeded'));
      }, 4_000);
    });
    try {
      const connection = await Promise.race([acquisition, cancelledPromise, deadline]);
      if (cancelled || signal?.aborted) throw new Error('MCP request cancelled');
      await connection.query('BEGIN');
      await connection.query("SET LOCAL statement_timeout = '2000ms'");
      await connection.query("SET LOCAL lock_timeout = '1000ms'");
      const result = await operation(connection);
      if (cancelled || signal?.aborted) throw new Error('MCP request cancelled');
      await connection.query('COMMIT');
      if (cancelled || signal?.aborted) throw new Error('MCP request cancelled');
      return result;
    } catch (error) {
      if (!cancelled && client) await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      // The pool reuses the client: the job of this call must not reach the audit rows of the next call.
      if (client) this.auditJobs.delete(client);
      release(cancelled || signal?.aborted === true);
      if (!acquisitionSettled) void acquisition.then(() => release(true), () => undefined);
    }
  }

  /**
   * Request path of the external local MCP client. The client has no token. The 127.0.0.1 bind and the HTTP
   * request guard are the only gate. Authority is fixed: the AGENT and PRIMARY_ADMIN accounts, every external tool.
   */
  async executeLocalClientRead<T>(input: {
    toolName: McpInternalToolName | null;
    /** A unique identity for one external MCP request; never supplied by the client. */
    principalId?: string;
    requestedAccountId?: string;
    /**
     * The identity of an ACP bot token that the HTTP layer verified. The call then runs as that principal, only with the account roles and
     * the tools of the token. A call without it is the token-less local client.
     */
    caller?: { tokenId: string; principalId: string; accountScopes: readonly string[]; toolScopes: readonly string[] };
    rateLimiter?: () => boolean;
    signal?: AbortSignal;
    execute: (context: {
      client: PoolClient;
      principalId: string;
      authorizedAccountIds: string[];
      toolScopes: McpInternalToolName[];
    }) => Promise<{ data: T; resultCount?: number }>;
  }): Promise<T> {
    return this.withMcpTransaction(input.signal, async (client) => {
      const principalId = input.caller?.principalId ?? input.principalId ?? LOCAL_CLIENT_PRINCIPAL_ID;
      const callerTokenId = input.caller?.tokenId ?? null;
      const effectiveAccountScopes: readonly string[] = input.caller
        ? LOCAL_CLIENT_ACCOUNT_SCOPES.filter((scope) => input.caller!.accountScopes.includes(scope)) : LOCAL_CLIENT_ACCOUNT_SCOPES;
      const reject = async (accountScopes: readonly string[], disposition: McpAuditRecord['disposition']): Promise<void> => {
        await this.insertAudit(client, {
          tokenId: callerTokenId, principalId, initiator: 'external_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
          accountScopes, grantVersion: null, disposition, resultCount: null,
        });
        await client.query('COMMIT');
      };

      // One shared bucket limits all external requests.
      if (input.rateLimiter && !input.rateLimiter()) {
        await reject([], 'RATE_LIMITED');
        throw new McpDomainError('RATE_LIMITED', 'MCP request rate limit exceeded.');
      }

      // The local loopback client can use the explicitly supported LINE send and schedule tools.
      // Agent-room history remains internal-only.
      const externalTool = input.toolName === null ? null : McpToolNameSchema.safeParse(input.toolName);
      const localEffectTool = input.toolName === LIST_SEND_TARGETS_TOOL_NAME || input.toolName === SEND_TO_TARGET_TOOL_NAME || isScheduleToolName(input.toolName)
        || isExternalSessionToolName(input.toolName) || input.toolName === READ_MESSAGE_ATTACHMENT_TOOL_NAME
        || input.toolName === GET_CHAT_NOTES_TOOL_NAME || input.toolName === TODO_LIST_TOOL_NAME
        // The ACP bot registration tools belong to the token-less local client; a bot token never includes them (checked below).
        || isAcpBotToolName(input.toolName);
      if (input.toolName !== null && !externalTool?.success && !localEffectTool) {
        await reject([], 'SCOPE_DENIED');
        throw new McpDomainError('SCOPE_DENIED', `The external MCP endpoint does not offer tool "${input.toolName}".`);
      }
      // A token reaches only the tools in its tool scopes.
      if (input.caller && input.toolName !== null && !input.caller.toolScopes.includes(input.toolName)) {
        await reject([], 'SCOPE_DENIED');
        throw new McpDomainError('SCOPE_DENIED', `The token does not allow tool "${input.toolName}".`);
      }

      // Approval is fail-closed for every tool without an explicit read classification.
      if (input.toolName !== null && externalTool?.success && MCP_TOOL_EFFECTS[externalTool.data] !== 'read') {
        await reject([], 'APPROVAL_REQUIRED');
        throw new McpDomainError('APPROVAL_REQUIRED', 'Operator approval is required for this MCP tool.');
      }

      const requestedAccount = input.requestedAccountId?.trim();
      const roleScopes = effectiveAccountScopes.flatMap((scope) => {
        const role = parseRoleScope(scope);
        return role ? [role] : [];
      });
      const existingAccounts = await client.query<{ account_id: string; control_epoch: string; product_role: ProductRole | null }>(
        `SELECT a.account_id, c.control_epoch, a.product_role
         FROM line_accounts a CROSS JOIN account_control c
         WHERE a.product_role = ANY($1::text[])
           AND a.mode <> 'PAUSED' AND c.singleton = true
         ORDER BY a.account_id ASC`,
        [roleScopes],
      );
      const resolvedAccountIds = existingAccounts.rows.map((item) => item.account_id);
      if (requestedAccount && !resolvedAccountIds.includes(requestedAccount)) {
        await reject([requestedAccount], 'SCOPE_DENIED');
        throw new McpDomainError('SCOPE_DENIED', `The external MCP client is not authorized for LINE account "${requestedAccount}".`);
      }
      const authorizedAccountIds = requestedAccount ? [requestedAccount] : resolvedAccountIds;
      const resolvedRoleBindings = existingAccounts.rows.filter((account) => account.product_role !== null
        && authorizedAccountIds.includes(account.account_id));
      const controlEpoch = existingAccounts.rows[0]?.control_epoch;
      if (authorizedAccountIds.length === 0) {
        await reject(effectiveAccountScopes, 'SCOPE_DENIED');
        throw new McpDomainError('SCOPE_DENIED', 'No authorized LINE accounts remain active for the external MCP client.');
      }

      // The ACP registration tools are in the list of the token-less client only. A bot token cannot include them.
      const offeredToolScopes: McpInternalToolName[] = [...MCP_TOOL_NAMES, LIST_SEND_TARGETS_TOOL_NAME, SEND_TO_TARGET_TOOL_NAME, READ_MESSAGE_ATTACHMENT_TOOL_NAME, GET_CHAT_NOTES_TOOL_NAME, TODO_LIST_TOOL_NAME, ...SCHEDULE_TOOL_NAMES, ...EXTERNAL_SESSION_TOOL_NAMES];
      const callerToolScopes = input.caller
        ? offeredToolScopes.filter((name) => input.caller!.toolScopes.includes(name)) : [...offeredToolScopes, ...ACP_BOT_TOOL_NAMES];
      let data: T;
      let resultCount: number | undefined;
      try {
        ({ data, resultCount } = await input.execute({
          client,
          principalId,
          authorizedAccountIds,
          toolScopes: callerToolScopes,
        }));
      } catch (stepError) {
        if (stepError instanceof McpDomainError && stepError.code === 'INVALID_INPUT') {
          await reject(authorizedAccountIds, 'INVALID_INPUT');
        }
        throw stepError;
      }

      // Recheck account control with fresh statements. Hold control -> account locks only until COMMIT
      // (never across the protected read).
      const currentControl = (await client.query<{ control_epoch: string }>(
        'SELECT control_epoch FROM account_control WHERE singleton=true FOR SHARE')).rows[0];
      const currentAccounts = (await client.query<{ account_id: string; product_role: ProductRole | null; mode: string }>(
        `SELECT account_id,product_role,mode FROM line_accounts WHERE account_id=ANY($1::text[])
         ORDER BY CASE product_role WHEN 'PRIMARY_ADMIN' THEN 0 WHEN 'AGENT' THEN 1 ELSE 2 END,account_id FOR SHARE`,
        [authorizedAccountIds])).rows;
      const authorityCurrent = currentControl?.control_epoch === controlEpoch
        && currentAccounts.length === authorizedAccountIds.length && currentAccounts.every((account) => account.mode !== 'PAUSED')
        && resolvedRoleBindings.every((expected) => currentAccounts.some((account) => account.account_id === expected.account_id
          && account.product_role === expected.product_role));
      if (!authorityCurrent) {
        await reject(authorizedAccountIds, 'CONTROL_CHANGED');
        throw new McpDomainError('CONTROL_CHANGED', 'Account control changed before the request completed.');
      }

      if (input.toolName !== null) {
        await this.insertAudit(client, {
          tokenId: callerTokenId,
          principalId,
          initiator: 'external_agent',
          action: 'TOOL_CALLED',
          toolName: input.toolName,
          accountScopes: authorizedAccountIds,
          grantVersion: null,
          disposition: 'ALLOWED',
          resultCount: resultCount ?? null,
        });
      }

      return data;
    });
  }

  private async rejectInternal(client: PoolClient, toolName: McpInternalToolName | null, accountScopes: string[], message: string): Promise<never> {
    await this.insertAudit(client, {
      tokenId: null,
      principalId: 'internal:line:unauthorized',
      initiator: 'internal_agent',
      action: 'AUTH_REJECTED',
      toolName,
      accountScopes,
      grantVersion: null,
      disposition: 'SCOPE_DENIED',
      resultCount: null,
    });
    await client.query('COMMIT');
    throw new McpDomainError('SCOPE_DENIED', message);
  }

  /** Resolves the internal principal from durable state; audits and throws on denial. */
  private async resolveInternalPrincipal(
    client: PoolClient,
    initial: InternalAgentExecutionContext,
    toolName: McpInternalToolName | null,
    includeHistory = toolName === AGENT_ROOM_HISTORY_TOOL_NAME,
  ): Promise<{ principalId: string; scope: InternalDataScope; permissions: EffectivePermissions; history: { allowed: boolean; shared: SharedAdminChat | null };
    chatFolderScope: ChatFolderScope | null }> {
    let context: { sourceType: 'ui' } | { sourceType: 'schedule'; accountScope: string[] | null } | { sourceType: 'task'; taskId: string } | { sourceType: 'line'; jobId: string };
    if (initial.sourceType === 'job') {
      const row = (await client.query<{ account_id: string | null; generation: string | number; status: string; source_type: string; mcp_account_scope: string[] | null; task_id: string | null }>(
        `SELECT account_id, generation, status, source_type, mcp_account_scope, task_id FROM agent_jobs WHERE job_id = $1`,
        [initial.jobId],
      )).rows[0];
      // A UI job of the shared Agent room has no account (NULL === NULL); a LINE job must match its account exactly,
      // and the DB CHECK guarantees a LINE job is never account-less.
      if (!row || row.status !== 'running' || Number(row.generation) !== initial.generation || row.account_id !== initial.accountId
        || (row.source_type !== 'ui' && row.source_type !== 'line' && row.source_type !== 'schedule' && row.source_type !== 'task') || (row.source_type === 'line' && row.account_id === null)
        || (row.source_type === 'task' && row.task_id === null)) {
        return this.rejectInternal(client, toolName, row?.account_id ? [row.account_id] : [], 'The Agent job is no longer authorized to use LINEJS MCP tools.');
      }
      context = row.source_type === 'ui' ? { sourceType: 'ui' } : row.source_type === 'schedule' ? { sourceType: 'schedule', accountScope: row.mcp_account_scope }
        : row.source_type === 'task' ? { sourceType: 'task', taskId: row.task_id! } : { sourceType: 'line', jobId: initial.jobId };
    } else context = initial.sourceType === 'schedule' ? { sourceType: 'schedule', accountScope: initial.accountScope == null ? null : [...initial.accountScope] } : initial;
    if (context.sourceType === 'task') {
      // The principal names the task of the job row, never a tool argument. Full operator data scope; no room history, no chat folders.
      return { principalId: `${TASK_PRINCIPAL_PREFIX}${context.taskId}`, scope: { kind: 'full' }, permissions: allPermissions('ALLOW'),
        history: { allowed: false, shared: null }, chatFolderScope: null };
    }
    if (context.sourceType === 'schedule') {
      // NULL is legacy/internal full operator scope; externally created schedules carry their fixed account scope.
      // The stored scope holds account references; they resolve to the live account ids here, so a former Agent id never matches.
      let accountIds: string[] = [];
      if (context.accountScope !== null) {
        const resolved = await resolveAccountRefs(client, context.accountScope);
        accountIds = [...new Set([...resolved.values()].filter((id): id is string => id !== null))];
      }
      return { principalId: SCHEDULE_PRINCIPAL_ID,
        scope: context.accountScope === null ? { kind: 'full' } : { kind: 'accounts', accountIds },
        permissions: allPermissions('ALLOW'), history: { allowed: false, shared: null }, chatFolderScope: null };
    }
    if (context.sourceType === 'ui') {
      return { principalId: 'internal:ui', scope: { kind: 'full' }, permissions: allPermissions('ALLOW'),
        history: { allowed: true, shared: includeHistory ? await findSharedAdminChat(client) : null }, chatFolderScope: 'full' };
    }
    const jobResult = await client.query<{
      job_id: string;
      account_id: string;
      chat_type: ConversationKey['chatType'];
      chat_id: string;
      source_type: string;
      source_message_id: string | null;
      direct_friend_grant_id: string | null;
      direct_friend_grant_version: string | number | null;
      free_mode: boolean;
    }>(
      `SELECT job_id, account_id, chat_type, chat_id, source_type, source_message_id, direct_friend_grant_id, direct_friend_grant_version,
              free_mode
       FROM agent_jobs
       WHERE job_id = $1`,
      [context.jobId],
    );
    const job = jobResult.rows[0];
    if (!job || job.source_type !== 'line' || !job.source_message_id) {
      return this.rejectInternal(client, toolName, [], 'Internal MCP archive queries are restricted to authorized LINE-origin Agent jobs and the local console UI.');
    }
    if (job.free_mode) {
      // Group free mode: always the room-member principal, even when the batch contains the administrator's messages.
      // Only the room's free-mode window is rechecked (there is no per-sender friend grant); permissions are the default member rules.
      const roomStillAuthorized = await lockAndCheckFreeMode(client, job.account_id, job.chat_type, job.chat_id);
      if (!roomStillAuthorized) return this.rejectInternal(client, toolName, [job.account_id], 'The Agent job grant is no longer active.');
      const memberPermissions = await resolveUserPermissions(client, job.account_id, FREE_MODE_MEMBER_ID,
        { chatType: job.chat_type, chatId: job.chat_id });
      const memberAccountWide = memberPermissions['records.query_all_chats'] === 'ALLOW';
      return {
        principalId: (memberAccountWide ? `internal:account_scoped:${job.account_id}` : `internal:chat_scoped:${job.chat_type}:${job.chat_id}`).slice(0, 128),
        scope: memberAccountWide
          ? { kind: 'account', accountId: job.account_id }
          : { kind: 'chat', accountId: job.account_id, chatType: job.chat_type, chatId: job.chat_id, linkedChats: [] },
        permissions: memberPermissions,
        history: { allowed: false, shared: null },
        // A room member (free mode) is not a whitelisted user: no download folder authority.
        chatFolderScope: null,
      };
    }
    const adminUserId = await findPrimaryAdminUser(client, job.account_id, job.source_message_id);
    if (adminUserId) {
      // History access: only the admin-direct chat the Agent room currently shares, re-derived on every call.
      const shared = includeHistory && job.chat_type === 'direct' ? await findSharedAdminChat(client) : null;
      const sharedHere = shared !== null && shared.accountId === job.account_id && shared.adminMid === job.chat_id;
      return { principalId: `internal:primary_admin:${adminUserId}`, scope: { kind: 'full' }, permissions: allPermissions('ALLOW'),
        history: { allowed: sharedHere, shared: sharedHere ? shared : null }, chatFolderScope: 'full' };
    }
    // Whitelisted friend (1:1) or whitelisted group member: only while the stored grant still passes the same
    // predicate message admission uses; the effective permissions then decide the scope (current chat by default).
    if (job.direct_friend_grant_id !== null) {
      const sender = (await client.query<{ sender_id: string }>(
        'SELECT sender_id FROM messages WHERE account_id = $1 AND message_id = $2', [job.account_id, job.source_message_id],
      )).rows[0];
      const stillAuthorized = !!sender && job.direct_friend_grant_id !== null && job.direct_friend_grant_version !== null
        && await lockAndCheckAgentAuthorization(client, job.account_id, job.chat_type, job.chat_id, sender.sender_id, {
          directGrantId: job.direct_friend_grant_id,
          directGrantVersion: Number(job.direct_friend_grant_version),
        });
      if (!stillAuthorized) {
        return this.rejectInternal(client, toolName, [job.account_id], 'The Agent job grant is no longer active.');
      }
      // Same transaction as the grant recheck; job-row data only (sender, account), never tool arguments.
      const permissions = await resolveUserPermissions(client, job.account_id, sender!.sender_id,
        { chatType: job.chat_type, chatId: job.chat_id });
      const accountWide = permissions['records.query_all_chats'] === 'ALLOW';
      return {
        // Audit rows carry the scope in the principal (column limit 128 chars).
        principalId: (accountWide ? `internal:account_scoped:${job.account_id}` : `internal:chat_scoped:${job.chat_type}:${job.chat_id}`).slice(0, 128),
        scope: accountWide
          ? { kind: 'account', accountId: job.account_id }
          : { kind: 'chat', accountId: job.account_id, chatType: job.chat_type, chatId: job.chat_id,
              // A community job has no folder links (a community member is never a whitelisted Talk user).
              linkedChats: job.chat_type === 'community' || job.chat_type === 'thread' ? [] : await resolveLinkedChats(client, job.account_id, sender!.sender_id) },
        permissions,
        history: { allowed: false, shared: null },
        // Whitelisted user: the grant was rechecked above in this transaction.
        chatFolderScope: 'own_chat',
      };
    }
    return this.rejectInternal(client, toolName, [job.account_id], 'Only the verified Primary Administrator or a granted chat participant may invoke internal MCP archive queries from LINE.');
  }

  /** Per-request durable authority recheck for non-tool MCP methods (initialize, tools/list). */
  async verifyInternalAgent(input: { context: InternalAgentExecutionContext; signal?: AbortSignal }): Promise<EffectivePermissions> {
    return (await this.verifyInternalAgentAccess(input)).permissions;
  }

  /**
   * Like verifyInternalAgent, plus whether the Agent room history and LINE send tools may be listed (hints; tools/call
   * re-checks). `lineSend` is true only for the Primary Admin and the desktop operator (internal:ui).
   */
  async verifyInternalAgentAccess(input: { context: InternalAgentExecutionContext; signal?: AbortSignal }): Promise<{ permissions: EffectivePermissions; roomHistory: boolean; lineSend: boolean;
    /** True only for a whitelisted member job: send_to_target of project folder files to its own chat (never list_send_targets). A hint; tools/call re-checks. */
    lineSendOwnChatFiles: boolean; chatFolders: boolean; chatFolderScope: ChatFolderScope | null;
    /** True only for a job of the Primary Admin in the direct chat of the Agent account (forward_to_session). */
    forwardToSession: boolean;
    /** True only for a job of the Primary Admin in the 1:1 chat, or an Agent room job (set_summary_guide). */
    summaryGuideWrite: boolean;
    /** True only for a LINE job of the Primary Admin in a group or room (get_chat_rules, set_chat_rules). */
    chatRules: boolean;
    /** True for every principal except the task and schedule jobs (get_chat_notes, update_chat_notes; tools/call re-checks the chat). */
    chatNotes: boolean;
    /** The todo tools the principal may call (a hint for tools/list; tools/call re-checks). */
    todoTools: TodoToolName[];
    /** True only for a LINE job in a direct chat that is not a free-mode job (reply_plan, reply_item, reply_item_skip); tools/call re-checks. */
    replyTools: boolean;
    /** True only for a job that has a memory principal (a direct-chat LINE job, an Agent room job); a hint for tools/list, tools/call re-checks. */
    memoryTools: boolean;
    /** The task tools the principal may call (admin tools, job tools, or none); a hint for tools/list, tools/call re-checks. */
    taskCaller: AgentTaskCaller | null;
    /** True only for a Codex main Agent job of a LINE direct chat (start_worker, list_workers, stop_worker); a hint for tools/list, tools/call re-checks. */
    workerTools: boolean;
    /** True only for the desktop operator and the Primary Admin (the MCP extension registration tools); a hint for tools/list, tools/call re-checks. */
    mcpExtensionTools: boolean;
    /** True only for the desktop operator, the Primary Admin and a task run (codex_assist); a hint for tools/list, tools/call re-checks. */
    codexAssist: boolean }> {
    return this.withMcpTransaction(input.signal, async (client) => {
      const resolved = await this.resolveInternalPrincipal(client, input.context, null, true);
      const adminDirect = (await this.primaryAdminDirectJobAccount(client, input.context, resolved.principalId)) !== null;
      return { taskCaller: agentTaskCallerOf(resolved.principalId), codexAssist: mayCodexAssist(resolved.principalId),
        mcpExtensionTools: mayManageMcpExtensions(resolved.principalId),
        permissions: resolved.permissions, roomHistory: resolved.history.allowed, lineSend: mayLineSend(resolved.principalId),
        lineSendOwnChatFiles: resolvedLineSendAbility(resolved.principalId, resolved.chatFolderScope) === 'own_chat_files',
        chatFolders: resolved.chatFolderScope !== null, chatFolderScope: resolved.chatFolderScope,
        forwardToSession: adminDirect, summaryGuideWrite: adminDirect || resolved.principalId === 'internal:ui',
        chatRules: (await this.primaryAdminRulesChat(client, input.context, resolved.principalId)) !== null,
        chatNotes: !resolved.principalId.startsWith(TASK_PRINCIPAL_PREFIX) && resolved.principalId !== SCHEDULE_PRINCIPAL_ID,
        todoTools: await this.todoToolsFor(client, input.context, resolved.principalId),
        replyTools: (await this.replyToolsJob(client, input.context)) !== null,
        workerTools: (await this.workerToolsJob(client, input.context, resolved.principalId)) !== null,
        memoryTools: (await this.memoryActor(client, input.context)) !== null };
    });
  }

  /**
   * The memory principal of the job, or null (resolveAgentMemoryActor). The job row was already checked by resolveInternalPrincipal.
   * A direct-chat LINE job (not free mode): the account and the chat partner. An Agent room job: the Primary Admin. Every other job: none.
   */
  private async memoryActor(client: PoolClient, context: InternalAgentExecutionContext): Promise<AgentMemoryActor | null> {
    if (context.sourceType !== 'job' && context.sourceType !== 'line') return null;
    return resolveAgentMemoryActor(client, context.jobId);
  }

  /**
   * The chat of a job that may call the reply tools, or null: a LINE job in a direct chat that is not a free-mode job. A task, schedule,
   * Agent room, group and room job never passes. The job row was already checked by resolveInternalPrincipal.
   */
  private async replyToolsJob(client: PoolClient, context: InternalAgentExecutionContext): Promise<{ accountId: string; chatId: string } | null> {
    if (context.sourceType !== 'job' && context.sourceType !== 'line') return null;
    const row = (await client.query<{ account_id: string; chat_id: string }>(
      "SELECT account_id, chat_id FROM agent_jobs WHERE job_id = $1 AND source_type = 'line' AND chat_type = 'direct' AND free_mode = false", [context.jobId])).rows[0];
    return row ? { accountId: row.account_id, chatId: row.chat_id } : null;
  }

  /**
   * The chat of a job that may call the worker tools, or null: a Codex main Agent job of a LINE direct chat (a LINE job, not a free-mode job).
   * A worker job, a task, a schedule, an Agent room, a group, a room and a Claude job never pass (Claude has its own sub-agent tool).
   * The job row was already checked by resolveInternalPrincipal; the provider is read now, so a failover switch of the job counts.
   */
  private async workerToolsJob(client: PoolClient, context: InternalAgentExecutionContext, principalId: string): Promise<{ accountId: string; chatId: string } | null> {
    if (context.sourceType !== 'job' && context.sourceType !== 'line') return null;
    // The admin principal (the Primary Admin) only: a member (policy principal) has no MCP in a worker run and could not run commands there.
    if (!principalId.startsWith('internal:primary_admin:')) return null;
    const row = (await client.query<{ account_id: string; chat_id: string }>(
      "SELECT account_id, chat_id FROM agent_jobs WHERE job_id = $1 AND source_type = 'line' AND chat_type = 'direct' AND free_mode = false AND provider = 'codex'", [context.jobId])).rows[0];
    return row ? { accountId: row.account_id, chatId: row.chat_id } : null;
  }

  /**
   * The group or room that a todo_add call of a chat job or a schedule job may use, or null. A chat job: the group or room of its job row.
   * A schedule job: the source chat of the rule run that started it (the work row named by its request id `schedule:<id>:forward:<workId>`).
   * The job row was already checked by resolveInternalPrincipal.
   */
  private async todoSourceChat(client: PoolClient, context: InternalAgentExecutionContext, principalId: string): Promise<{ chat: TodoChat; scheduleId: string | null } | null> {
    if (context.sourceType !== 'job' && context.sourceType !== 'line') return null;
    if (principalId === SCHEDULE_PRINCIPAL_ID) {
      const job = (await client.query<{ source_request_id: string | null }>(
        "SELECT source_request_id FROM agent_jobs WHERE job_id = $1 AND source_type = 'schedule'", [context.jobId])).rows[0];
      const parts = job?.source_request_id ? FORWARD_REQUEST_ID.exec(job.source_request_id) : null;
      if (!parts) return null;
      const work = (await client.query<{ account_id: string; chat_type: string; chat_id: string }>(
        'SELECT account_id, chat_type, chat_id FROM agent_schedule_forward_work WHERE schedule_id = $1 AND work_id = $2', [parts[1], parts[2]])).rows[0];
      if (!work || (work.chat_type !== 'group' && work.chat_type !== 'room' && work.chat_type !== 'community')) return null;
      return { chat: { accountId: work.account_id, chatType: work.chat_type, chatId: work.chat_id }, scheduleId: parts[1]! };
    }
    if (principalId.startsWith(TASK_PRINCIPAL_PREFIX)) return null;
    const own = (await client.query<{ account_id: string; chat_type: string; chat_id: string }>(
      "SELECT account_id, chat_type, chat_id FROM agent_jobs WHERE job_id = $1 AND source_type = 'line'", [context.jobId])).rows[0];
    if (!own || (own.chat_type !== 'group' && own.chat_type !== 'room' && own.chat_type !== 'community')) return null;
    return { chat: { accountId: own.account_id, chatType: own.chat_type, chatId: own.chat_id }, scheduleId: null };
  }

  /** The todo tools that the principal may call. Admin principals: all. A chat job or a schedule job of a rule: todo_add. A task job: none. */
  private async todoToolsFor(client: PoolClient, context: InternalAgentExecutionContext, principalId: string): Promise<TodoToolName[]> {
    if (mayManageTodos(principalId)) return [TODO_LIST_TOOL_NAME, TODO_ADD_TOOL_NAME, TODO_UPDATE_TOOL_NAME];
    return (await this.todoSourceChat(client, context, principalId)) ? [TODO_ADD_TOOL_NAME] : [];
  }

  /**
   * The chat of a LINE job row (account, chat type, chat id), or null. The job row was already checked by resolveInternalPrincipal.
   * Only the job row decides: the value never comes from a tool argument.
   */
  private async jobChat(client: PoolClient, context: InternalAgentExecutionContext): Promise<ConversationKey | null> {
    if (context.sourceType !== 'job' && context.sourceType !== 'line') return null;
    const row = (await client.query<{ account_id: string; chat_type: ConversationKey['chatType']; chat_id: string }>(
      "SELECT account_id, chat_type, chat_id FROM agent_jobs WHERE job_id = $1 AND source_type = 'line'", [context.jobId])).rows[0];
    return row ? { accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id } : null;
  }

  /**
   * The group or room of a LINE job of the Primary Admin or of a group admin of that chat, or null. The job row was already checked by
   * resolveInternalPrincipal. A group admin job is a non-free-mode LINE job whose sender is an ACTIVE group admin of the job chat
   * (the covering grant is read in the same query).
   */
  private async primaryAdminRulesChat(client: PoolClient, context: InternalAgentExecutionContext, principalId: string): Promise<ConversationKey | null> {
    if (context.sourceType !== 'job' && context.sourceType !== 'line') return null;
    const row = (await client.query<{ account_id: string; chat_type: ConversationKey['chatType']; chat_id: string; free_mode: boolean;
      source_type: string; source_message_id: string | null; source_sender_id: string | null }>(
      'SELECT account_id, chat_type, chat_id, free_mode, source_type, source_message_id, source_sender_id FROM agent_jobs WHERE job_id = $1', [context.jobId])).rows[0];
    if (!row || (row.chat_type !== 'group' && row.chat_type !== 'room' && row.chat_type !== 'community')) return null;
    const chat: ConversationKey = { accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id };
    if (principalId.startsWith('internal:primary_admin:')) return chat;
    if (row.source_type !== 'line' || row.free_mode) return null;
    const senderMid = row.source_sender_id ?? (row.source_message_id === null ? null : (await client.query<{ sender_id: string }>(
      'SELECT sender_id FROM messages WHERE account_id = $1 AND message_id = $2', [row.account_id, row.source_message_id])).rows[0]?.sender_id ?? null);
    return senderMid !== null && await isGroupAdmin(client, row.account_id, row.chat_type, row.chat_id, senderMid) ? chat : null;
  }

  /**
   * The account of a job of the Primary Admin in a direct chat (the only job that may call forward_to_session), or null. The job row
   * was already checked by resolveInternalPrincipal; this adds the principal and the chat type.
   */
  private async primaryAdminDirectJobAccount(client: PoolClient, context: InternalAgentExecutionContext, principalId: string): Promise<string | null> {
    if (context.sourceType !== 'job' || !principalId.startsWith('internal:primary_admin:')) return null;
    const row = (await client.query<{ account_id: string; chat_type: string }>('SELECT account_id, chat_type FROM agent_jobs WHERE job_id = $1', [context.jobId])).rows[0];
    return row && row.chat_type === 'direct' ? row.account_id : null;
  }

  async executeForInternalAgent<T>(input: {
    context: InternalAgentExecutionContext;
    toolName: McpInternalToolName;
    requestedAccountId?: string;
    /** Explicit chat the tool call asks for; a chat-scoped job asking for any other chat is denied. */
    requestedChat?: { chatType?: ConversationKey['chatType']; chatId?: string };
    /** Chat notes tools only: the chat that the call names (`chat` argument). A chat job may not name one. */
    requestedNotesChat?: ChatNotesChat;
    /** todo_add only: the chat that the call names (`chat` argument). A chat job and a schedule job may not name one. */
    requestedTodoChat?: TodoChat;
    signal?: AbortSignal;
    execute: (context: {
      client: PoolClient;
      principalId: string;
      authorizedAccountIds: string[];
      /** Present for chat-scoped jobs; must be passed to the message queries so SQL enforces it. */
      conversationScope?: ConversationKey;
      /** Linked-folder chats that stay visible next to conversationScope; pass both to the message queries. */
      extraConversationScopes?: ReadonlyArray<Pick<ConversationKey, 'chatType' | 'chatId'>>;
      /** True for every non-admin principal: names come from each member's own LINE display name, never the owner's nickname. */
      ownLineNamesOnly: boolean;
      /** Present for schedule jobs; null is full operator scope and an array is the persisted account fence. */
      accountScope?: readonly string[] | null;
      /** Agent room history only: the admin-direct chat shared at this call, or null; pass to queryAgentRoomHistory. */
      sharedAdminChat?: SharedAdminChat | null;
      /** Download folder tools only: the authority of the principal, re-derived in this transaction. */
      chatFolderScope?: ChatFolderScope;
      /** Download folder tools: the effective permissions of the principal, re-derived in this transaction. */
      permissions?: EffectivePermissions;
      /** Chat rules tools, member send_to_target and save_message_attachment: the chat of the job, read from the job row. */
      ownChat?: ConversationKey;
      /** send_to_target of a whitelisted member only: the call may send project folder files to `ownChat` and nothing else. */
      memberSendScope?: 'own_chat_files';
      /** Memory, skill and Dialogue State tools only: the principal of the job, derived from the job row. */
      memoryActor?: AgentMemoryActor;
      /** Chat notes tools only: the chat whose note the call reads or writes, derived from the job row (a chat job) or the call (Primary Admin, internal:ui). */
      notesChat?: ChatNotesChat;
      /** todo_add only: the group or room of the new todo, derived from the job row (a chat job, a schedule job) or from the call (Primary Admin, internal:ui). */
      todoChat?: TodoChat;
      /** todo_add only: the rule that started a schedule job; null for every other caller. */
      todoScheduleId?: string | null;
    }) => Promise<{ data: T; resultCount?: number;
      /** Download folder and chat notes tools only: the call was refused by the tool body; it is audited as AUTH_REJECTED with this disposition. */
      refused?: 'SCOPE_DENIED' | 'PERMISSION_DENIED' | 'INVALID_INPUT' }>;
  }): Promise<T> {
    return this.withMcpTransaction(input.signal, async (client) => {
      // Every audit row of this call names the job (the restart rule reads it).
      if ('jobId' in input.context) this.auditJobs.set(client, input.context.jobId);

      const { principalId, scope, permissions, history, chatFolderScope } = await this.resolveInternalPrincipal(client, input.context, input.toolName);

      // Agent room history: the Agent room (internal:ui) or the admin-direct LINE job while the room shares that chat.
      // Re-derived from durable state on every call; tools/list is only a hint.
      if (input.toolName === AGENT_ROOM_HISTORY_TOOL_NAME) {
        if (!history.allowed) {
          await this.insertAudit(client, {
            tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: scope.kind === 'accounts' ? [...scope.accountIds] : [], grantVersion: null, disposition: 'PERMISSION_DENIED', resultCount: null,
          });
          await client.query('COMMIT');
          throw new McpDomainError('PERMISSION_DENIED', 'This Agent job does not have permission to use this tool.');
        }
        const { data, resultCount } = await input.execute({
          client, principalId, authorizedAccountIds: [], ownLineNamesOnly: false, sharedAdminChat: history.shared,
        });
        await this.insertAudit(client, {
          tokenId: null, principalId, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: input.toolName,
          accountScopes: scope.kind === 'accounts' ? [...scope.accountIds] : [], grantVersion: null, disposition: 'ALLOWED', resultCount: resultCount ?? null,
        });
        return data;
      }

      // forward_to_session: only a job of the Primary Admin in the direct chat, re-derived on every call. The tool body writes the
      // reply inside this transaction; the caller wakes the waiting client after the commit.
      if (input.toolName === FORWARD_TO_SESSION_TOOL_NAME) {
        const accountId = await this.primaryAdminDirectJobAccount(client, input.context, principalId);
        if (accountId === null) {
          await this.insertAudit(client, {
            tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: [], grantVersion: null, disposition: 'PERMISSION_DENIED', resultCount: null,
          });
          await client.query('COMMIT');
          throw new McpDomainError('PERMISSION_DENIED', 'This Agent job does not have permission to use this tool.');
        }
        let executed: { data: T; resultCount?: number };
        try { executed = await input.execute({ client, principalId, authorizedAccountIds: [accountId], ownLineNamesOnly: false }); }
        catch (error) {
          if (error instanceof McpDomainError && error.code === 'INVALID_INPUT') {
            await this.insertAudit(client, {
              tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
              accountScopes: [accountId], grantVersion: null, disposition: 'INVALID_INPUT', resultCount: null,
            });
            await client.query('COMMIT');
          }
          throw error;
        }
        await this.insertAudit(client, {
          tokenId: null, principalId, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: input.toolName,
          accountScopes: [accountId], grantVersion: null, disposition: 'ALLOWED', resultCount: executed.resultCount ?? null,
        });
        return executed.data;
      }

      // Reply tools: only a LINE job in a direct chat (not free mode), re-derived on every call. The tool body gets the chat of the job
      // (`ownChat`) and runs after this transaction; the LINE send of reply_item never runs inside it.
      if (isReplyPlanToolName(input.toolName)) {
        const own = await this.replyToolsJob(client, input.context);
        if (own === null) {
          await this.insertAudit(client, {
            tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: [], grantVersion: null, disposition: 'PERMISSION_DENIED', resultCount: null,
          });
          await client.query('COMMIT');
          throw new McpDomainError('PERMISSION_DENIED', 'This Agent job does not have permission to use this tool.');
        }
        const { data, resultCount } = await input.execute({ client, principalId, authorizedAccountIds: [own.accountId], ownLineNamesOnly: false,
          ownChat: { accountId: own.accountId, chatType: 'direct', chatId: own.chatId } });
        await this.insertAudit(client, {
          tokenId: null, principalId, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: input.toolName,
          accountScopes: [own.accountId], grantVersion: null, disposition: 'ALLOWED', resultCount: resultCount ?? null,
        });
        return data;
      }

      // Worker tools: only a Codex main Agent job of a LINE direct chat, re-derived on every call. The tool body gets the chat of the job (`ownChat`)
      // and runs after this transaction; the worker start and stop never run inside it.
      if (isAgentWorkerToolName(input.toolName)) {
        const own = await this.workerToolsJob(client, input.context, principalId);
        if (own === null) {
          await this.insertAudit(client, {
            tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: [], grantVersion: null, disposition: 'PERMISSION_DENIED', resultCount: null,
          });
          await client.query('COMMIT');
          throw new McpDomainError('PERMISSION_DENIED', 'This Agent job does not have permission to use this tool.');
        }
        const { data, resultCount } = await input.execute({ client, principalId, authorizedAccountIds: [own.accountId], ownLineNamesOnly: false,
          ownChat: { accountId: own.accountId, chatType: 'direct', chatId: own.chatId } });
        await this.insertAudit(client, {
          tokenId: null, principalId, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: input.toolName,
          accountScopes: [own.accountId], grantVersion: null, disposition: 'ALLOWED', resultCount: resultCount ?? null,
        });
        return data;
      }

      // Memory, skill and Dialogue State tools: only a job that has a principal, re-derived from the job row on every call. A task,
      // schedule, group, free-mode and unknown job is refused for every tool. The principal never comes from the tool input.
      if (isAgentMemoryToolName(input.toolName)) {
        const actor = await this.memoryActor(client, input.context);
        // The audit rows of these tools hold no MID: the principal id of the job (internal:chat_scoped:..., internal:primary_admin:...)
        // is replaced by a fixed prefix and a hash of the memory principal.
        if (actor === null) {
          await this.insertAudit(client, {
            tokenId: null, principalId: 'internal:memory:none', initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: [], grantVersion: null, disposition: 'PERMISSION_DENIED', resultCount: null,
          });
          await client.query('COMMIT');
          throw new McpDomainError('PERMISSION_DENIED', 'This Agent job does not have permission to use this tool.');
        }
        const auditPrincipal = `internal:memory:${createHash('sha256').update(`linejs-memory-audit\u0000${actor.principalId}`).digest('hex').slice(0, 16)}`;
        const { data, resultCount, refused } = await input.execute({ client, principalId: auditPrincipal, authorizedAccountIds: [actor.accountId], ownLineNamesOnly: false, memoryActor: actor });
        await this.insertAudit(client, refused
          ? { tokenId: null, principalId: auditPrincipal, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: [actor.accountId], grantVersion: null, disposition: refused, resultCount: null }
          : { tokenId: null, principalId: auditPrincipal, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: input.toolName,
            accountScopes: [actor.accountId], grantVersion: null, disposition: 'ALLOWED', resultCount: resultCount ?? null });
        return data;
      }

      // Download folder tools: the Primary Admin and the Agent room (full), or a whitelisted user (own chat only), re-derived on every
      // call. The tool body resolves the target chat inside this transaction and applies the own-chat limits; the folder change runs
      // after it commits.
      if (isChatDownloadFolderToolName(input.toolName)) {
        // A whitelisted user may not set or clear the default folder; refused here, before the tool body runs.
        if (chatFolderScope === 'own_chat' && input.toolName === SET_CHAT_DEFAULT_DOWNLOAD_FOLDER_TOOL_NAME) {
          await this.insertAudit(client, {
            tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: [], grantVersion: null, disposition: 'PERMISSION_DENIED', resultCount: null,
          });
          await client.query('COMMIT');
          throw new McpDomainError('PERMISSION_DENIED', CHAT_FOLDER_ADMIN_ONLY_MESSAGE);
        }
        if (chatFolderScope === null) {
          await this.insertAudit(client, {
            tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: [], grantVersion: null, disposition: 'PERMISSION_DENIED', resultCount: null,
          });
          await client.query('COMMIT');
          throw new McpDomainError('PERMISSION_DENIED', 'This Agent job does not have permission to use this tool.');
        }
        const live = (await client.query<{ account_id: string }>("SELECT account_id FROM line_accounts WHERE mode <> 'PAUSED' ORDER BY account_id ASC")).rows.map((row) => row.account_id);
        const requested = input.requestedAccountId?.trim();
        if (requested && !live.includes(requested)) return this.rejectInternal(client, input.toolName, [requested], `Requested LINE account "${requested}" is unavailable or paused.`);
        const authorizedAccountIds = requested ? [requested] : live;
        const { data, resultCount, refused } = await input.execute({ client, principalId, authorizedAccountIds, ownLineNamesOnly: false, chatFolderScope, permissions });
        await this.insertAudit(client, refused
          ? { tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: authorizedAccountIds, grantVersion: null, disposition: refused, resultCount: null }
          : { tokenId: null, principalId, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: input.toolName,
            accountScopes: authorizedAccountIds, grantVersion: null, disposition: 'ALLOWED', resultCount: resultCount ?? null });
        return data;
      }

      // Agent LINE send tools: only the Primary Admin and the desktop operator, re-derived on every call. The tool body
      // authorizes inside this transaction; any LINE effect happens after it commits, outside any transaction.
      // Schedule tools share the send tools' principals (Primary Admin and desktop operator only).
      if (input.toolName === LIST_SEND_TARGETS_TOOL_NAME || input.toolName === SEND_TO_TARGET_TOOL_NAME || isScheduleToolName(input.toolName)) {
        const sendAbility = resolvedLineSendAbility(principalId, chatFolderScope);
        // A whitelisted member has send_to_target only (own chat, project folder files). list_send_targets and the schedule tools stay closed to it.
        if (sendAbility === null || (sendAbility === 'own_chat_files' && input.toolName !== SEND_TO_TARGET_TOOL_NAME)) {
          await this.insertAudit(client, {
            tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: scope.kind === 'accounts' ? [...scope.accountIds] : [], grantVersion: null, disposition: 'PERMISSION_DENIED', resultCount: null,
          });
          await client.query('COMMIT');
          throw new McpDomainError('PERMISSION_DENIED', 'This Agent job does not have permission to use this tool.');
        }
        if (sendAbility === 'own_chat_files') {
          // The chat of the member comes from the job row, never from the tool arguments. A job without a LINE chat row has no send.
          const memberChat = await this.jobChat(client, input.context);
          if (memberChat === null) {
            await this.insertAudit(client, {
              tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
              accountScopes: [], grantVersion: null, disposition: 'PERMISSION_DENIED', resultCount: null,
            });
            await client.query('COMMIT');
            throw new McpDomainError('PERMISSION_DENIED', 'This Agent job does not have permission to use this tool.');
          }
          const { data, resultCount } = await input.execute({ client, principalId, authorizedAccountIds: [memberChat.accountId], ownLineNamesOnly: false,
            ownChat: memberChat, memberSendScope: 'own_chat_files' });
          await this.insertAudit(client, {
            tokenId: null, principalId, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: input.toolName,
            accountScopes: [memberChat.accountId], grantVersion: null, disposition: 'ALLOWED', resultCount: resultCount ?? null,
          });
          return data;
        }
        let authorizedAccountIds: string[] = [];
        let effectiveAccountScope: string[] | null = null;
        if (scope.kind === 'accounts') {
          const requested = input.requestedAccountId?.trim();
          const live = (await client.query<{ account_id: string }>("SELECT account_id FROM line_accounts WHERE product_role = ANY($1::text[]) AND mode <> 'PAUSED' AND account_id = ANY($2::text[]) ORDER BY account_id ASC", [['AGENT', 'PRIMARY_ADMIN'], scope.accountIds])).rows.map((row) => row.account_id);
          effectiveAccountScope = live;
          if (requested && !live.includes(requested)) return this.rejectInternal(client, input.toolName, [requested], 'This scheduled Agent job may only access its authorized LINE accounts.');
          const agentAccount = (await client.query<{ account_id: string }>("SELECT account_id FROM line_accounts WHERE product_role = 'AGENT' AND connection_mode = 'SYSTEM_LOGIN' LIMIT 1")).rows[0]?.account_id ?? null;
          if ((input.toolName === LIST_SEND_TARGETS_TOOL_NAME || input.toolName === SEND_TO_TARGET_TOOL_NAME) && (!agentAccount || !scope.accountIds.includes(agentAccount) || !live.includes(agentAccount))) {
            return this.rejectInternal(client, input.toolName, agentAccount ? [agentAccount] : [], 'This scheduled Agent job may not send from an account outside its authorized scope.');
          }
          authorizedAccountIds = requested ? [requested] : live;
        }
        const { data, resultCount } = await input.execute({
          client, principalId, authorizedAccountIds, ownLineNamesOnly: false,
          accountScope: effectiveAccountScope,
        });
        await this.insertAudit(client, {
          tokenId: null, principalId, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: input.toolName,
          accountScopes: scope.kind === 'accounts' ? [...scope.accountIds] : [], grantVersion: null, disposition: 'ALLOWED', resultCount: resultCount ?? null,
        });
        return data;
      }

      // Task tools: an admin principal (admin tools) or a task job (job tools), re-derived on every call from the job row.
      // The tool body works on the task of the principal only; it runs after this transaction (the caller reads the job row inside execute).
      if (isAgentTaskToolName(input.toolName)) {
        if (!mayCallTaskTool(agentTaskCallerOf(principalId), input.toolName)) {
          await this.insertAudit(client, {
            tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: [], grantVersion: null, disposition: 'PERMISSION_DENIED', resultCount: null,
          });
          await client.query('COMMIT');
          throw new McpDomainError('PERMISSION_DENIED', 'This Agent job does not have permission to use this tool.');
        }
        const { data, resultCount } = await input.execute({ client, principalId, authorizedAccountIds: [], ownLineNamesOnly: false });
        await this.insertAudit(client, {
          tokenId: null, principalId, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: input.toolName,
          accountScopes: [], grantVersion: null, disposition: 'ALLOWED', resultCount: resultCount ?? null,
        });
        return data;
      }

      // MCP extension registration tools: the desktop operator and the Primary Admin only, re-derived on every call from the job row.
      // The tool body reads the request chat from the job row (never from an argument); the work runs after this transaction.
      if (isAgentMcpExtensionToolName(input.toolName)) {
        if (!mayManageMcpExtensions(principalId)) {
          await this.insertAudit(client, {
            tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: [], grantVersion: null, disposition: 'PERMISSION_DENIED', resultCount: null,
          });
          await client.query('COMMIT');
          throw new McpDomainError('PERMISSION_DENIED', 'This Agent job does not have permission to use this tool.');
        }
        const { data, resultCount } = await input.execute({ client, principalId, authorizedAccountIds: [], ownLineNamesOnly: false });
        await this.insertAudit(client, {
          tokenId: null, principalId, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: input.toolName,
          accountScopes: [], grantVersion: null, disposition: 'ALLOWED', resultCount: resultCount ?? null,
        });
        return data;
      }

      // delete_files: a LINE job of the Primary Admin or of a member. The tool body only authorizes (it resolves the writable folders at this
      // call); the files go to the Recycle Bin after this transaction commits. This row is the audit row before the effect: its
      // result_count is the number of requested paths. The caller writes a second row with the number of deleted files. No path, no content.
      // save_message_attachment has the same principals, the same writable-folder gate and the same two audit rows. Its tool body also gets the chat
      // of the job (read from the job row) and the effective permissions, so it can check that the attachment is in this chat and readable by the job.
      if (input.toolName === DELETE_FILES_TOOL_NAME || input.toolName === SAVE_MESSAGE_ATTACHMENT_TOOL_NAME) {
        const refuse = async (disposition: 'PERMISSION_DENIED' | 'INVALID_INPUT'): Promise<never> => {
          await this.insertAudit(client, {
            tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: [], grantVersion: null, disposition, resultCount: null,
          });
          await client.query('COMMIT');
          throw new McpDomainError(disposition, disposition === 'INVALID_INPUT' ? 'Invalid arguments.' : 'This Agent job does not have permission to use this tool.');
        };
        if (!principalId.startsWith('internal:primary_admin:') && !principalId.startsWith('internal:chat_scoped:') && !principalId.startsWith('internal:account_scoped:')) {
          return refuse('PERMISSION_DENIED');
        }
        let savedChat: ConversationKey | null = null;
        if (input.toolName === SAVE_MESSAGE_ATTACHMENT_TOOL_NAME) {
          savedChat = await this.jobChat(client, input.context);
          if (savedChat === null) return refuse('PERMISSION_DENIED');
        }
        let executed: { data: T; resultCount?: number };
        try {
          executed = await input.execute({ client, principalId, authorizedAccountIds: savedChat ? [savedChat.accountId] : [], ownLineNamesOnly: false,
            ...(savedChat ? { ownChat: savedChat, permissions } : {}) });
        }
        catch (error) {
          if (error instanceof McpDomainError && (error.code === 'PERMISSION_DENIED' || error.code === 'INVALID_INPUT')) await refuse(error.code);
          throw error;
        }
        await this.insertAudit(client, {
          tokenId: null, principalId, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: input.toolName,
          accountScopes: savedChat ? [savedChat.accountId] : [], grantVersion: null, disposition: 'ALLOWED', resultCount: executed.resultCount ?? null,
        });
        return executed.data;
      }

      // codex_assist: the desktop operator, the Primary Admin and a task run, re-derived on every call from the job row.
      // The tool body only reads the job row; the Codex work runs after this transaction commits.
      if (input.toolName === CODEX_ASSIST_TOOL_NAME) {
        if (!mayCodexAssist(principalId)) {
          await this.insertAudit(client, {
            tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: [], grantVersion: null, disposition: 'PERMISSION_DENIED', resultCount: null,
          });
          await client.query('COMMIT');
          throw new McpDomainError('PERMISSION_DENIED', 'This Agent job does not have permission to use this tool.');
        }
        const { data, resultCount } = await input.execute({ client, principalId, authorizedAccountIds: [], ownLineNamesOnly: false });
        await this.insertAudit(client, {
          tokenId: null, principalId, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: input.toolName,
          accountScopes: [], grantVersion: null, disposition: 'ALLOWED', resultCount: resultCount ?? null,
        });
        return data;
      }

      // get_chat_rules and set_chat_rules: only a LINE job of the Primary Admin in a group or room, re-derived on every call.
      // The chat is the chat of the job row. The tool has no chat argument.
      if (input.toolName === GET_CHAT_RULES_TOOL_NAME || input.toolName === SET_CHAT_RULES_TOOL_NAME) {
        const ownChat = await this.primaryAdminRulesChat(client, input.context, principalId);
        if (ownChat === null) {
          await this.insertAudit(client, {
            tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: [], grantVersion: null, disposition: 'SCOPE_DENIED', resultCount: null,
          });
          await client.query('COMMIT');
          throw new McpDomainError('SCOPE_DENIED', 'Only the Primary Admin or a group admin of this chat can use this tool, and only in a group or room chat.');
        }
        let executed: { data: T; resultCount?: number };
        try { executed = await input.execute({ client, principalId, authorizedAccountIds: [ownChat.accountId], ownLineNamesOnly: false, ownChat }); }
        catch (error) {
          if (error instanceof McpDomainError && error.code === 'INVALID_INPUT') {
            await this.insertAudit(client, {
              tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
              accountScopes: [ownChat.accountId], grantVersion: null, disposition: 'INVALID_INPUT', resultCount: null,
            });
            await client.query('COMMIT');
          }
          throw error;
        }
        await this.insertAudit(client, {
          tokenId: null, principalId, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: input.toolName,
          accountScopes: [ownChat.accountId], grantVersion: null, disposition: 'ALLOWED', resultCount: executed.resultCount ?? null,
        });
        return executed.data;
      }

      // get_chat_notes and update_chat_notes: a LINE job reaches its own chat only. The Primary Admin job and the desktop operator
      // (internal:ui) may name any chat. Task and schedule jobs never reach the notes. Re-derived on every call from the job row.
      if (input.toolName === GET_CHAT_NOTES_TOOL_NAME || input.toolName === UPDATE_CHAT_NOTES_TOOL_NAME) {
        const refuse = async (disposition: 'SCOPE_DENIED' | 'PERMISSION_DENIED' | 'INVALID_INPUT', message: string): Promise<never> => {
          await this.insertAudit(client, {
            tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: [], grantVersion: null, disposition, resultCount: null,
          });
          await client.query('COMMIT');
          throw new McpDomainError(disposition, message);
        };
        const requested = input.requestedNotesChat ?? null;
        let notesChat: ChatNotesChat;
        if (principalId === 'internal:ui') {
          if (!requested) return refuse('INVALID_INPUT', 'chat is required.');
          notesChat = requested;
        } else if (principalId.startsWith(TASK_PRINCIPAL_PREFIX) || principalId === SCHEDULE_PRINCIPAL_ID
          || (input.context.sourceType !== 'job' && input.context.sourceType !== 'line')) {
          return refuse('PERMISSION_DENIED', 'This Agent job does not have permission to use this tool.');
        } else {
          const own = (await client.query<{ account_id: string; chat_type: ConversationKey['chatType']; chat_id: string }>(
            "SELECT account_id, chat_type, chat_id FROM agent_jobs WHERE job_id = $1 AND source_type = 'line'", [input.context.jobId])).rows[0];
          if (!own || (own.chat_type !== 'direct' && own.chat_type !== 'group' && own.chat_type !== 'room' && own.chat_type !== 'community')) {
            return refuse('PERMISSION_DENIED', 'This Agent job does not have permission to use this tool.');
          }
          const ownChat: ChatNotesChat = { accountId: own.account_id, chatType: own.chat_type, chatId: own.chat_id };
          if (principalId.startsWith('internal:primary_admin:')) notesChat = requested ?? ownChat;
          else if (requested) return refuse('SCOPE_DENIED', 'This Agent job may use the notes of its own chat only. Leave out chat.');
          else notesChat = ownChat;
        }
        let executed: { data: T; resultCount?: number; refused?: 'SCOPE_DENIED' | 'PERMISSION_DENIED' | 'INVALID_INPUT' };
        try {
          executed = await input.execute({ client, principalId, authorizedAccountIds: [notesChat.accountId], ownLineNamesOnly: false, notesChat });
        } catch (error) {
          if (error instanceof McpDomainError && error.code === 'INVALID_INPUT') {
            await this.insertAudit(client, {
              tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
              accountScopes: [notesChat.accountId], grantVersion: null, disposition: 'INVALID_INPUT', resultCount: null,
            });
            await client.query('COMMIT');
          }
          throw error;
        }
        // A refusal of the tool body (a write that names an old version) is audited as AUTH_REJECTED; the caller still gets its result.
        await this.insertAudit(client, executed.refused
          ? { tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: [notesChat.accountId], grantVersion: null, disposition: executed.refused, resultCount: null }
          : { tokenId: null, principalId, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: input.toolName,
            accountScopes: [notesChat.accountId], grantVersion: null, disposition: 'ALLOWED', resultCount: executed.resultCount ?? null });
        return executed.data;
      }

      // todo_list, todo_add and todo_update (docs/design/group-todos.md). Re-derived on every call from the job row.
      // The Primary Admin job and the desktop operator (internal:ui) may call all three. A chat job may add a todo to its own group or room.
      // A schedule job may add a todo to the source chat of its rule. Task jobs never reach the todos. Only an admin changes a status.
      if (isTodoToolName(input.toolName)) {
        const refuse = async (disposition: 'SCOPE_DENIED' | 'PERMISSION_DENIED' | 'INVALID_INPUT', message: string): Promise<never> => {
          await this.insertAudit(client, {
            tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: [], grantVersion: null, disposition, resultCount: null,
          });
          await client.query('COMMIT');
          throw new McpDomainError(disposition, message);
        };
        const denied = 'This Agent job does not have permission to use this tool.';
        let todoChat: TodoChat | undefined;
        let todoScheduleId: string | null = null;
        if (input.toolName !== TODO_ADD_TOOL_NAME) {
          if (!mayManageTodos(principalId)) return refuse('PERMISSION_DENIED', denied);
        } else {
          const requested = input.requestedTodoChat ?? null;
          if (mayManageTodos(principalId)) {
            // The desktop operator names the chat. A Primary Admin job names it, or uses the group or room of the job.
            const own = principalId === 'internal:ui' ? null : (await this.todoSourceChat(client, input.context, principalId))?.chat ?? null;
            const chat = requested ?? own;
            if (!chat) return refuse('INVALID_INPUT', 'chat is required.');
            todoChat = chat;
          } else {
            if (principalId.startsWith(TASK_PRINCIPAL_PREFIX)) return refuse('PERMISSION_DENIED', denied);
            if (requested) return refuse('SCOPE_DENIED', 'This Agent job may add todos to its own chat only. Leave out chat.');
            const source = await this.todoSourceChat(client, input.context, principalId);
            if (!source) return refuse('PERMISSION_DENIED', denied);
            todoChat = source.chat;
            todoScheduleId = source.scheduleId;
          }
        }
        let executed: { data: T; resultCount?: number; refused?: 'SCOPE_DENIED' | 'PERMISSION_DENIED' | 'INVALID_INPUT' };
        const accountScopes = todoChat ? [todoChat.accountId] : [];
        try {
          executed = await input.execute({ client, principalId, authorizedAccountIds: accountScopes, ownLineNamesOnly: false,
            ...(todoChat ? { todoChat } : {}), todoScheduleId });
        } catch (error) {
          if (error instanceof McpDomainError && error.code === 'INVALID_INPUT') {
            await this.insertAudit(client, {
              tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
              accountScopes, grantVersion: null, disposition: 'INVALID_INPUT', resultCount: null,
            });
            await client.query('COMMIT');
          }
          throw error;
        }
        await this.insertAudit(client, { tokenId: null, principalId, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: input.toolName,
          accountScopes, grantVersion: null, disposition: 'ALLOWED', resultCount: executed.resultCount ?? null });
        return executed.data;
      }

      // set_summary_guide: only a job of the Primary Admin in the 1:1 chat, or an Agent room job, re-derived on every call.
      if (input.toolName === SET_SUMMARY_GUIDE_TOOL_NAME) {
        const allowed = principalId === 'internal:ui' || (await this.primaryAdminDirectJobAccount(client, input.context, principalId)) !== null;
        if (!allowed) {
          await this.insertAudit(client, {
            tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
            accountScopes: [], grantVersion: null, disposition: 'PERMISSION_DENIED', resultCount: null,
          });
          await client.query('COMMIT');
          throw new McpDomainError('PERMISSION_DENIED', 'This Agent job does not have permission to use this tool.');
        }
        let executed: { data: T; resultCount?: number };
        try { executed = await input.execute({ client, principalId, authorizedAccountIds: [], ownLineNamesOnly: false }); }
        catch (error) {
          if (error instanceof McpDomainError && error.code === 'INVALID_INPUT') {
            await this.insertAudit(client, {
              tokenId: null, principalId, initiator: 'internal_agent', action: 'AUTH_REJECTED', toolName: input.toolName,
              accountScopes: [], grantVersion: null, disposition: 'INVALID_INPUT', resultCount: null,
            });
            await client.query('COMMIT');
          }
          throw error;
        }
        await this.insertAudit(client, {
          tokenId: null, principalId, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: input.toolName,
          accountScopes: [], grantVersion: null, disposition: 'ALLOWED', resultCount: executed.resultCount ?? null,
        });
        return executed.data;
      }

      // The tool's permission is re-resolved on every call and is the authority; tools/list is only a hint.
      // read_message_attachment reads a message attachment, so it needs the same permission as query_target_messages.
      // get_summary_guide has the same gate, so every job that can read messages can read the summary rules.
      const permissionTool = (input.toolName === READ_MESSAGE_ATTACHMENT_TOOL_NAME || input.toolName === GET_SUMMARY_GUIDE_TOOL_NAME ? 'query_target_messages' : input.toolName) as McpToolName;
      if (!MCP_TOOL_PERMISSIONS[permissionTool].some((permission) => permissions[permission] === 'ALLOW')) {
        await this.insertAudit(client, {
          tokenId: null,
          principalId,
          initiator: 'internal_agent',
          action: 'AUTH_REJECTED',
          toolName: input.toolName,
          accountScopes: scope.kind === 'full' ? [] : scope.kind === 'accounts' ? [...scope.accountIds] : [scope.accountId],
          grantVersion: null,
          disposition: 'PERMISSION_DENIED',
          resultCount: null,
        });
        await client.query('COMMIT');
        throw new McpDomainError('PERMISSION_DENIED', 'This Agent job does not have permission to use this tool.');
      }

      const deny = async (accountScopes: string[], message: string): Promise<never> => {
        await this.insertAudit(client, {
          tokenId: null,
          principalId,
          initiator: 'internal_agent',
          action: 'AUTH_REJECTED',
          toolName: input.toolName,
          accountScopes,
          grantVersion: null,
          disposition: 'SCOPE_DENIED',
          resultCount: null,
        });
        await client.query('COMMIT');
        throw new McpDomainError('SCOPE_DENIED', message);
      };

      const accountsResult = await client.query<{ account_id: string }>(
        "SELECT account_id FROM line_accounts WHERE mode <> 'PAUSED' ORDER BY account_id ASC",
      );
      const nonPausedAccounts = accountsResult.rows.map((row) => row.account_id);
      const requestedAccount = input.requestedAccountId?.trim();
      if (scope.kind === 'accounts') {
        const scopedLive = (await client.query<{ account_id: string }>(
          "SELECT account_id FROM line_accounts WHERE product_role = ANY($1::text[]) AND mode <> 'PAUSED' AND account_id = ANY($2::text[]) ORDER BY account_id ASC",
          [['AGENT', 'PRIMARY_ADMIN'], scope.accountIds],
        )).rows.map((row) => row.account_id);
        if (requestedAccount && !scopedLive.includes(requestedAccount)) return deny([requestedAccount], 'This scheduled Agent job may only query records of its authorized LINE accounts.');
        const authorizedAccountIds = requestedAccount ? [requestedAccount] : scopedLive;
        const { data, resultCount } = await input.execute({ client, principalId, authorizedAccountIds, ownLineNamesOnly: false,
          accountScope: scopedLive });
        await this.insertAudit(client, { tokenId: null, principalId, initiator: 'internal_agent', action: 'TOOL_CALLED', toolName: input.toolName,
          accountScopes: authorizedAccountIds, grantVersion: null, disposition: 'ALLOWED', resultCount: resultCount ?? null });
        return data;
      }
      // Chat-scoped principals get one uniform denial (below) so error text never reveals whether another account exists.
      if (scope.kind === 'full' && requestedAccount && !nonPausedAccounts.includes(requestedAccount)) {
        await this.insertAudit(client, {
          tokenId: null,
          principalId,
          initiator: 'internal_agent',
          action: 'AUTH_REJECTED',
          toolName: input.toolName,
          accountScopes: [requestedAccount],
          grantVersion: null,
          disposition: 'SCOPE_DENIED',
          resultCount: null,
        });
        await client.query('COMMIT');
        throw new McpDomainError(
          'SCOPE_DENIED',
          `Requested LINE account "${requestedAccount}" is unavailable or paused.`,
        );
      }

      let conversationScope: ConversationKey | undefined;
      let extraConversationScopes: ReadonlyArray<Pick<ConversationKey, 'chatType' | 'chatId'>> = [];
      if (scope.kind === 'account') {
        if (!nonPausedAccounts.includes(scope.accountId) || (requestedAccount && requestedAccount !== scope.accountId)) {
          return deny([scope.accountId], 'This Agent job may only query records of its own LINE account.');
        }
      } else if (scope.kind === 'chat') {
        const requestedChat = input.requestedChat;
        const visible = [{ chatType: scope.chatType, chatId: scope.chatId }, ...scope.linkedChats];
        const requestedId = requestedChat?.chatId?.trim();
        if (
          !nonPausedAccounts.includes(scope.accountId)
          || (requestedAccount && requestedAccount !== scope.accountId)
          || (requestedChat?.chatType && !visible.some((chat) => chat.chatType === requestedChat.chatType))
          || (requestedId && !visible.some((chat) => chat.chatId === requestedId
            && (!requestedChat?.chatType || chat.chatType === requestedChat.chatType)))
        ) {
          return deny([scope.accountId], 'This Agent job may only query records of its own chat room.');
        }
        conversationScope = { accountId: scope.accountId, chatType: scope.chatType, chatId: scope.chatId };
        extraConversationScopes = scope.linkedChats;
      }

      const authorizedAccountIds = scope.kind === 'chat' || scope.kind === 'account'
        ? [scope.accountId]
        : requestedAccount ? [requestedAccount] : nonPausedAccounts;
      const { data, resultCount } = await input.execute({
        client,
        principalId,
        authorizedAccountIds,
        ownLineNamesOnly: scope.kind !== 'full',
        ...(conversationScope ? { conversationScope } : {}),
        ...(extraConversationScopes.length > 0 ? { extraConversationScopes } : {}),
      });

      await this.insertAudit(client, {
        tokenId: null,
        principalId,
        initiator: 'internal_agent',
        action: 'TOOL_CALLED',
        toolName: input.toolName,
        accountScopes: authorizedAccountIds,
        grantVersion: null,
        disposition: 'ALLOWED',
        resultCount: resultCount ?? null,
      });

      return data;
    });
  }

  async recordAudit(entry: {
    tokenId: string | null;
    principalId: string;
    initiator: 'user' | 'external_agent' | 'internal_agent';
    action: 'TOKEN_ISSUED' | 'TOKEN_REVOKED' | 'TOOL_CALLED' | 'AUTH_REJECTED';
    toolName: McpInternalToolName | null;
    accountScopes: readonly string[];
    grantVersion: number | null;
    disposition: McpAuditRecord['disposition'];
    resultCount: number | null;
  }): Promise<void> {
    await this.insertAudit(this.pool, entry);
  }

  async listAuditRecords(limit = 100): Promise<McpAuditRecord[]> {
    const safeLimit = Math.max(1, Math.min(1000, Math.trunc(limit)));
    const result = await this.pool.query<{
      audit_id: string;
      token_id: string | null;
      principal_id: string;
      initiator: McpAuditRecord['initiator'];
      action: McpAuditRecord['action'];
      tool_name: McpInternalToolName | null;
      account_scopes: string[];
      grant_version: string | null;
      disposition: McpAuditRecord['disposition'];
      result_count: number | null;
      occurred_at: Date;
    }>(
      `SELECT audit_id, token_id, principal_id, initiator, action, tool_name,
              account_scopes, grant_version, disposition, result_count, occurred_at
       FROM mcp_agent_audit
       ORDER BY occurred_at DESC, audit_id DESC
       LIMIT $1`,
      [safeLimit],
    );
    return result.rows.map((row) => ({
      auditId: Number(row.audit_id),
      tokenId: row.token_id,
      principalId: row.principal_id,
      initiator: row.initiator,
      action: row.action,
      toolName: row.tool_name,
      accountScopes: row.account_scopes ?? [],
      grantVersion: row.grant_version === null ? null : Number(row.grant_version),
      disposition: row.disposition,
      resultCount: row.result_count,
      occurredAt: row.occurred_at.toISOString(),
    }));
  }

  private async insertAudit(
    queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>,
    entry: {
      tokenId: string | null;
      principalId: string;
      initiator: 'user' | 'external_agent' | 'internal_agent';
      action: 'TOKEN_ISSUED' | 'TOKEN_REVOKED' | 'TOOL_CALLED' | 'AUTH_REJECTED';
      toolName: McpInternalToolName | null;
      accountScopes: readonly string[];
      grantVersion: number | null;
      disposition: McpAuditRecord['disposition'];
      resultCount: number | null;
    },
  ): Promise<void> {
    await queryable.query(
      `INSERT INTO mcp_agent_audit (
         token_id, principal_id, initiator, action, tool_name,
         account_scopes, grant_version, disposition, result_count, job_id
       )
       VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9, $10)`,
      [
        entry.tokenId,
        entry.principalId.trim().slice(0, 128) || 'unknown',
        entry.initiator,
        entry.action,
        entry.toolName,
        [...entry.accountScopes],
        entry.grantVersion,
        entry.disposition,
        entry.resultCount,
        this.auditJobs.get(queryable) ?? null,
      ],
    );
  }
}
