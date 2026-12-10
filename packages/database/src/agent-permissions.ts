import { randomUUID } from 'node:crypto';
import {
  AGENT_PERMISSIONS,
  AGENT_PERMISSION_IDS,
  type AgentPermissionEffect,
  type AgentPermissionId,
  type AgentPermissionSubject,
  type AgentToolPolicy,
  type ConversationKey,
  type EffectivePermissions,
  type SetAgentFolderLinkInput,
  type SetAgentGroupAdminInput,
  type SetAgentPermissionInput,
  type SetAgentPermissionDefaultInput,
  LINK_WRITE_UNSUPPORTED_MESSAGE,
  BASH_COMMAND_MAX_LENGTH,
  AgentExecutionLevelSchema,
  AgentApprovalTimeoutActionSchema,
  type AgentExecutionLevel,
  type AgentExecutionPolicy,
  type AgentToolAllowlistEntry,
  type SetAgentExecutionPolicyInput,
} from '@line-agent/contracts';
import type { Pool, PoolClient } from 'pg';
import { activeAccountRef, currentRoleAccountSql, resolveAccountRef } from './account-ref.js';
import { withBoundedTransaction } from './bounded-transaction.js';
import { resolveCommunityActor } from './community-member-grant-repository.js';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export type AgentPermissionErrorCode = 'PERMISSION_VERSION_CONFLICT' | 'UNKNOWN_PERMISSION' | 'INVALID_CHAT' | 'INVALID_LINK' | 'LINK_WRITE_UNSUPPORTED' | 'INVALID_ALLOWLIST' | 'INVALID_POLICY';
export class AgentPermissionError extends Error {
  constructor(public readonly code: AgentPermissionErrorCode, message: string) {
    super(message);
    this.name = 'AgentPermissionError';
  }
}

/** Who a job acts as. Derived only from the durable job row, never from tool arguments or prompt text. */
/** The community chat (m...) that holds a thread, from the thread conversation row, or null when the thread is unknown. */
export async function resolveThreadParentChatId(queryable: Queryable, accountId: string, threadChatId: string): Promise<string | null> {
  const result = await queryable.query<{ parent_chat_id: string | null }>(
    `SELECT native_metadata->>'parentChatId' AS parent_chat_id FROM conversations
     WHERE account_id = $1 AND chat_type = 'thread' AND chat_id = $2`, [accountId, threadChatId]);
  return result.rows[0]?.parent_chat_id ?? null;
}

export type JobPrincipal =
  | { kind: 'operator' }
  /** A task run: the operator's own authority, unattended (no interactive approval). */
  | { kind: 'task'; taskId: string }
  | { kind: 'admin'; userId: string }
  | { kind: 'user'; senderMid: string }
  | { kind: 'unresolved' };

export function allPermissions(effect: AgentPermissionEffect): EffectivePermissions {
  return Object.fromEntries(AGENT_PERMISSION_IDS.map((id) => [id, effect])) as EffectivePermissions;
}

/**
 * Effective permission resolution for a whitelisted user:
 * chat rule, then user rule, then the 所有人 rule, then the global default, then the catalog default. Rows with ids outside the registry are ignored.
 * The group admin role does not change these capabilities. It gives only the group management commands.
 * Operator and admin never reach this function; callers short-circuit them to ALLOW.
 */
export async function resolveUserPermissions(queryable: Queryable, accountId: string, senderMid: string,
  requestedChat?: { chatType: ConversationKey['chatType']; chatId: string }): Promise<EffectivePermissions> {
  // A thread has the chat rules of the community chat that holds it (conversations.native_metadata.parentChatId).
  // A thread without a stored parent has no chat rule: the rules of the user and of everyone still apply.
  let chat = requestedChat;
  if (requestedChat?.chatType === 'thread') {
    const parent = await resolveThreadParentChatId(queryable, accountId, requestedChat.chatId);
    chat = parent === null ? undefined : { chatType: 'community', chatId: parent };
  }
  const rows =await queryable.query<{ subject_kind: 'EVERYONE' | 'USER'; permission: string; effect: AgentPermissionEffect; chat_type: string | null }>(
    `SELECT subject_kind, permission, effect, chat_type FROM agent_permission_rules
     WHERE ${currentRoleAccountSql('$1', 'AGENT')} AND (
       (subject_kind = 'EVERYONE' AND chat_type IS NULL)
       OR (subject_kind = 'USER' AND subject_mid = $2 AND chat_type IS NULL)
       OR (subject_kind = 'USER' AND subject_mid = $2 AND chat_type = $3 AND chat_id = $4))`,
    [accountId, senderMid, chat?.chatType ?? null, chat?.chatId ?? null],
  );
  const defaultRows = await queryable.query<{ permission: string; effect: AgentPermissionEffect }>(
    'SELECT permission, effect FROM agent_permission_global_defaults');
  const everyone = new Map<string, AgentPermissionEffect>();
  const user = new Map<string, AgentPermissionEffect>();
  const scoped = new Map<string, AgentPermissionEffect>();
  const globalDefaults = new Map(defaultRows.rows.map((row) => [row.permission, row.effect]));
  for (const row of rows.rows) {
    if (row.subject_kind === 'EVERYONE') everyone.set(row.permission, row.effect);
    else if (row.chat_type !== null) scoped.set(row.permission, row.effect);
    else user.set(row.permission, row.effect);
  }
  const resolved = Object.fromEntries(AGENT_PERMISSIONS.map((entry) => [entry.id,
    scoped.get(entry.id) ?? user.get(entry.id) ?? everyone.get(entry.id) ?? globalDefaults.get(entry.id) ?? entry.defaultEffect])) as EffectivePermissions;
  return resolved;
}

/**
 * SQL condition (no leading keyword): an ACTIVE group admin row exists for the given chat and member, AND an ACTIVE AGENT_USE grant
 * still covers that chat for that member (scope ACCOUNT, or scope CHAT of the same chat). The grant is read in the same statement,
 * so a revoked grant ends the role at once. No friend or contact relation is read.
 */
function groupAdminExistsSql(account: string, chatType: string, chatId: string, member: string): string {
  return `EXISTS (
    SELECT 1 FROM agent_group_admins ga
    WHERE ${currentRoleAccountSql(account, 'AGENT')} AND ga.chat_type = ${chatType} AND ga.chat_id = ${chatId} AND ga.member_mid = ${member}
      AND ga.state = 'ACTIVE'
      AND EXISTS (
        SELECT 1 FROM line_friend_whitelist_grants g
        WHERE g.target_mid = ga.member_mid AND g.capability = 'AGENT_USE' AND g.state = 'ACTIVE'
          AND (g.scope_kind = 'ACCOUNT' OR (g.scope_kind = 'CHAT' AND g.chat_type = ga.chat_type AND g.chat_id = ga.chat_id))))`;
}

/** True when the member is an ACTIVE group admin of this group or room and an ACTIVE AGENT_USE grant covers the chat for the member. */
export async function isGroupAdmin(queryable: Queryable, accountId: string, chatType: ConversationKey['chatType'], chatId: string, memberMid: string): Promise<boolean> {
  // A community has no group admin rows. The member that the Primary Admin marked as himself (role PRIMARY_ADMIN of an ACTIVE grant) is its admin.
  // A thread has the admin of its community.
  if (chatType === 'community' || chatType === 'thread') return (await resolveCommunityActor(queryable, accountId, chatId, memberMid))?.role === 'PRIMARY_ADMIN';
  if (chatType !== 'group' && chatType !== 'room') return false;
  const result = await queryable.query<{ ok: boolean }>(
    `SELECT ${groupAdminExistsSql('$1', '$2', '$3', '$4')} AS ok`, [accountId, chatType, chatId, memberMid]);
  return result.rows[0]?.ok === true;
}

export async function resolvePrincipalPermissions(queryable: Queryable, accountId: string, principal: JobPrincipal,
  chat?: { chatType: ConversationKey['chatType']; chatId: string }): Promise<EffectivePermissions> {
  if (principal.kind === 'operator' || principal.kind === 'task' || principal.kind === 'admin') return allPermissions('ALLOW');
  if (principal.kind === 'unresolved') return allPermissions('DENY');
  return resolveUserPermissions(queryable, accountId, principal.senderMid, chat);
}

/** The trigger sender is the account's Primary Administrator (the one existing admin rule). */
export async function findPrimaryAdminUser(queryable: Queryable, accountId: string, messageId: string): Promise<string | null> {
  const result = await queryable.query<{ user_id: string }>(
    `SELECT aa.user_id
     FROM messages m
     JOIN account_administrators aa
       ON aa.agent_role = 'AGENT' AND aa.user_id = m.sender_id AND aa.role = 'PRIMARY_ADMIN'
     WHERE m.account_id = $1 AND m.message_id = $2 AND ${currentRoleAccountSql('$1', 'AGENT')}`,
    [accountId, messageId],
  );
  if (result.rows[0]) return result.rows[0].user_id;
  // A community message: the sender is the member that the Primary Admin marked as himself in that community.
  const community = await queryable.query<{ member_mid: string }>(
    `SELECT g.member_mid FROM messages m
     JOIN conversations c ON c.account_id = m.account_id AND c.chat_type = m.chat_type AND c.chat_id = m.chat_id
     JOIN line_accounts a ON a.account_id = m.account_id AND a.product_role = 'AGENT'
     JOIN community_member_grants g ON g.account_id = m.account_id AND g.square_mid = c.native_metadata->>'communityId'
       AND g.member_mid = m.sender_id AND g.role = 'PRIMARY_ADMIN' AND g.status = 'ACTIVE'
     WHERE m.account_id = $1 AND m.message_id = $2 AND m.chat_type IN ('community', 'thread')`,
    [accountId, messageId],
  );
  return community.rows[0]?.member_mid ?? null;
}

/**
 * True when the job is a free-mode LINE job and its trigger message was sent by the account's Primary Administrator.
 * A group admin is a normal member here.
 */
export async function isFreeModePrimaryAdminTrigger(queryable: Queryable, jobId: string): Promise<boolean> {
  const result = await queryable.query<{ ok: boolean }>(
    `SELECT 1 AS ok
     FROM agent_jobs j
     JOIN messages m
       ON m.account_id = j.account_id AND m.message_id = j.source_message_id
     WHERE j.job_id = $1 AND j.source_type = 'line' AND j.free_mode = true
       AND EXISTS (SELECT 1 FROM account_administrators aa JOIN line_accounts ag ON ag.account_id = m.account_id AND ag.product_role = 'AGENT'
         WHERE aa.agent_role = 'AGENT' AND aa.user_id = m.sender_id AND aa.role = 'PRIMARY_ADMIN')`,
    [jobId],
  );
  return result.rows.length > 0;
}

async function findPrimaryAdminSender(queryable: Queryable, accountId: string, senderMid: string,
  chat?: { chatType: ConversationKey['chatType']; chatId: string }): Promise<string | null> {
  // A community sender is a Square member: only the PRIMARY_ADMIN mark of its ACTIVE grant in this community counts.
  if (chat?.chatType === 'community' || chat?.chatType === 'thread') {
    return (await resolveCommunityActor(queryable, accountId, chat.chatId, senderMid))?.role === 'PRIMARY_ADMIN' ? senderMid : null;
  }
  const result = await queryable.query<{ user_id: string }>(
    `SELECT user_id FROM account_administrators
     WHERE agent_role='AGENT' AND user_id=$2 AND role='PRIMARY_ADMIN' AND ${currentRoleAccountSql('$1', 'AGENT')}`,
    [accountId, senderMid],
  );
  return result.rows[0]?.user_id ?? null;
}

export const MAX_FOLDER_LINKS = 32;
export interface LinkedChat { folderId: string; chatType: 'group' | 'room'; chatId: string }

/**
 * Group/room folders linked to a whitelisted user. Read inside the caller's transaction without row locks, so a
 * removed link takes effect on the next call.
 */
export async function resolveLinkedChats(queryable: Queryable, accountId: string, subjectMid: string): Promise<LinkedChat[]> {
  const rows = await queryable.query<{ folder_id: string; chat_type: 'group' | 'room'; chat_id: string }>(
    `SELECT l.folder_id, f.chat_type, f.chat_id FROM agent_folder_links l
     JOIN chat_folders f ON f.folder_id = l.folder_id
     WHERE ${currentRoleAccountSql('$1', 'AGENT')} AND l.subject_mid = $2 AND f.account_ref = 'role:AGENT' AND f.chat_type IN ('group', 'room')
     ORDER BY f.created_at, f.folder_id LIMIT ${MAX_FOLDER_LINKS}`, [accountId, subjectMid]);
  return rows.rows.map((row) => ({ folderId: row.folder_id, chatType: row.chat_type, chatId: row.chat_id }));
}

export interface JobPolicy {
  principal: JobPrincipal;
  /** null (with chatType/chatId) only for the shared Agent room's UI jobs, which belong to no LINE account. */
  accountId: string | null;
  chatType: ConversationKey['chatType'] | null;
  chatId: string | null;
  permissions: EffectivePermissions;
  /** Group/room folders linked to the trigger user; only populated for whitelisted users with current-chat records ALLOW. */
  linkedChats: LinkedChat[];
  /** True only for a non-free-mode LINE job in a group or room whose sender is a group admin of that chat. False for admin and operator. */
  groupAdmin: boolean;
}

/** Job-start resolution used by agent-service; unresolvable state is all-DENY, never ALLOW. */
/** Stand-in sender of a group free-mode job: resolves to the default room-member rules (user rows never exist for it). */
export const FREE_MODE_MEMBER_ID = 'free-mode:member';

export async function resolveJobPolicy(queryable: Queryable, jobId: string): Promise<JobPolicy | null> {
  const job = (await queryable.query<{ account_id: string | null; chat_type: ConversationKey['chatType'] | null; chat_id: string | null; source_type: string;
    source_message_id: string | null; source_sender_id: string | null; free_mode: boolean; task_id: string | null }>(
    'SELECT account_id, chat_type, chat_id, source_type, source_message_id, source_sender_id, free_mode, task_id FROM agent_jobs WHERE job_id = $1', [jobId])).rows[0];
  if (!job) return null;
  // A worker job (agent_workers) runs with the requester and the permission result of its parent job: the parent job row decides, never the worker row.
  // The worker job has no account and no chat of its own; the policy that comes back names the chat of the parent.
  if (job.source_type === 'worker') {
    const parent = (await queryable.query<{ parent_job_id: string }>(
      "SELECT parent_job_id FROM agent_workers WHERE job_id = $1 AND kind = 'app_worker'", [jobId])).rows[0];
    return parent ? resolveJobPolicy(queryable, parent.parent_job_id) : null;
  }
  // The shared Agent room and scheduled runs are the operator's own: account-less, full permissions, no chat folders.
  if (job.source_type === 'ui' || job.source_type === 'schedule') {
    return { principal: { kind: 'operator' }, accountId: null, chatType: null, chatId: null, permissions: allPermissions('ALLOW'), linkedChats: [], groupAdmin: false };
  }
  // A task run has the same authority, but nobody is there to approve a prompt.
  if (job.source_type === 'task' && job.task_id !== null) {
    return { principal: { kind: 'task', taskId: job.task_id }, accountId: null, chatType: null, chatId: null, permissions: allPermissions('ALLOW'), linkedChats: [], groupAdmin: false };
  }
  if (job.account_id === null || job.chat_type === null || job.chat_id === null) return null;
  let principal: JobPrincipal = { kind: 'unresolved' };
  if (job.source_type === 'line' && job.free_mode) principal = { kind: 'user', senderMid: FREE_MODE_MEMBER_ID };
  else if (job.source_type === 'line' && job.source_sender_id) {
    const admin = await findPrimaryAdminSender(queryable, job.account_id, job.source_sender_id, { chatType: job.chat_type, chatId: job.chat_id });
    if (admin) principal = { kind: 'admin', userId: admin };
    else principal = { kind: 'user', senderMid: job.source_sender_id };
  } else if (job.source_type === 'line' && job.source_message_id) {
    const admin = await findPrimaryAdminUser(queryable, job.account_id, job.source_message_id);
    if (admin) principal = { kind: 'admin', userId: admin };
    else {
      const sender = (await queryable.query<{ sender_id: string }>(
        'SELECT sender_id FROM messages WHERE account_id = $1 AND message_id = $2', [job.account_id, job.source_message_id])).rows[0];
      if (sender) principal = { kind: 'user', senderMid: sender.sender_id };
    }
  }
  const permissions = await resolvePrincipalPermissions(queryable, job.account_id, principal, { chatType: job.chat_type, chatId: job.chat_id });
  // A community or thread job has no folder links (a community member is never a whitelisted Talk user).
  const linkedChats = principal.kind === 'user' && job.chat_type !== 'community' && job.chat_type !== 'thread' ? await resolveLinkedChats(queryable, job.account_id, principal.senderMid) : [];
  const groupAdmin = principal.kind === 'user' && !job.free_mode
    && await isGroupAdmin(queryable, job.account_id, job.chat_type, job.chat_id, principal.senderMid);
  // A thread job reads every chat setting (chat folder, rules, MCP extensions, project folders) from its community chat: the policy
  // names that chat. The permissions above were resolved with the thread key, which resolveUserPermissions maps to the same chat.
  if (job.chat_type === 'thread') {
    const parent = await resolveThreadParentChatId(queryable, job.account_id, job.chat_id);
    if (parent === null) return null;
    return { principal, accountId: job.account_id, chatType: 'community', chatId: parent, permissions, linkedChats, groupAdmin };
  }
  return { principal, accountId: job.account_id, chatType: job.chat_type, chatId: job.chat_id, permissions, linkedChats, groupAdmin };
}

/**
 * Provider built-in tool flags. Operator/admin use the global execution level; a whitelisted user retains the
 * per-user permissions, capped by that level. Unresolved principals receive no local tools.
 */
export function deriveToolPolicy(policy: Pick<JobPolicy, 'principal' | 'permissions'>, level: AgentExecutionLevel = 'workspace_write'): AgentToolPolicy {
  const { principal, permissions } = policy;
  if (principal.kind === 'operator' || principal.kind === 'task' || principal.kind === 'admin') return { localTools: true, fileRead: true, fileWrite: level !== 'read_only', linkedReadDirs: [], projectDirs: [], workspaceRootDir: null, attachmentRootDir: null, chatAttachmentsBlocked: false, level, webTools: true, interactiveApproval: principal.kind === 'operator', approvalMode: principal.kind === 'operator' ? 'operator' : 'none' };
  if (principal.kind === 'unresolved') return { localTools: false, fileRead: false, fileWrite: false, linkedReadDirs: [], projectDirs: [], workspaceRootDir: null, attachmentRootDir: null, chatAttachmentsBlocked: false, level: 'read_only', webTools: false, interactiveApproval: false, approvalMode: 'none' };
  return {
    localTools: permissions['agent.local_tools'] === 'ALLOW',
    fileRead: permissions['chat_folder.read'] === 'ALLOW',
    fileWrite: permissions['chat_folder.write'] === 'ALLOW' && level !== 'read_only',
    linkedReadDirs: [],
    projectDirs: [],
    workspaceRootDir: null,
    attachmentRootDir: null,
    chatAttachmentsBlocked: false,
    level,
    webTools: true,
    interactiveApproval: false,
    // A member's permission requests are answered by the app from the current permissions (no card).
    approvalMode: 'policy',
  };
}

const policyDefaults: AgentExecutionPolicy = { level: 'full', approvalTimeoutSeconds: 180, timeoutAction: 'DENY', version: 1, updatedAt: new Date(0).toISOString() };
const dangerousTool = (value: string) => value.toLowerCase() === 'bash';

export function normalizeAllowlistValue(kind: 'tool' | 'bash_command', raw: string): string {
  if (kind === 'bash_command') {
    if (!raw || !raw.trim() || raw.includes('\0') || raw.length > BASH_COMMAND_MAX_LENGTH) throw new AgentPermissionError('INVALID_ALLOWLIST', 'Invalid Bash command.');
    return raw;
  }
  const value = raw.trim().replace(/\s+/g, ' ');
  if (kind !== 'tool' || value.length > 96 || (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value) && !/^mcp__[a-z0-9_]+__[a-z0-9_]+$/.test(value)) || dangerousTool(value)) {
    throw new AgentPermissionError('INVALID_ALLOWLIST', 'Invalid tool name.');
  }
  return value;
}

export type ChatFolderChatType = 'direct' | 'group' | 'room' | 'community';
export interface ChatFolderRow {
  folderId: string;
  accountId: string;
  chatType: ChatFolderChatType;
  chatId: string;
  /** Group title, or the friend's LINE display name for a 1:1 chat. */
  title: string;
}

const CHAT_TITLE_SQL = "COALESCE(NULLIF(c.title, ''), NULLIF(lc.display_name, ''), c.chat_id)";
const CHAT_CONTACT_JOIN = "LEFT JOIN line_contacts lc ON lc.account_id = c.account_id AND c.chat_type = 'direct' AND lc.mid = c.chat_id";

export interface PermissionState {
  subjects: Array<{ kind: 'USER'; mid: string; displayName: string; grantScope: 'ACCOUNT' | 'CHAT'; chatScopes: Array<{ chatType: 'group' | 'room'; chatId: string }> }>;
  rules: Array<{ subject: AgentPermissionSubject; chatType: ChatFolderChatType | null; chatId: string | null; permission: AgentPermissionId; effect: AgentPermissionEffect; version: number }>;
  defaults: Array<{ permission: AgentPermissionId; effect: AgentPermissionEffect; version: number }>;
  links: Array<{ subjectMid: string; folderId: string; access: 'READ' | 'WRITE'; version: number }>;
  folders: ChatFolderRow[];
  eligibleChats: Array<{ chatType: ChatFolderChatType; chatId: string; title: string }>;
  /** ACTIVE group admin rows of the account. */
  groupAdmins: Array<{ mid: string; chatType: 'group' | 'room'; chatId: string; version: number }>;
}

export class AgentPermissionRepository {
  constructor(private readonly pool: Pool) {}

  /**
   * The execution-policy and allowlist methods run in withBoundedTransaction: a 2 s server statement timeout plus one
   * application deadline over acquisition, BEGIN, the body, COMMIT and ROLLBACK, so every caller observes a definite settle.
   */
  async getExecutionPolicy(): Promise<AgentExecutionPolicy> {
    const row = await withBoundedTransaction(this.pool, async (client) => (await client.query<{ level: string; approval_timeout_seconds: number;
      timeout_action: 'ALLOW' | 'DENY'; version: number; updated_at: Date }>('SELECT level, approval_timeout_seconds, timeout_action, version, updated_at FROM agent_execution_policy WHERE singleton = true')).rows[0]);
    return row ? { level: AgentExecutionLevelSchema.parse(row.level), approvalTimeoutSeconds: row.approval_timeout_seconds,
      timeoutAction: AgentApprovalTimeoutActionSchema.parse(row.timeout_action), version: row.version, updatedAt: row.updated_at.toISOString() } : policyDefaults;
  }

  async setExecutionPolicy(input: SetAgentExecutionPolicyInput, actor = 'operator'): Promise<number> {
    const parsed = AgentExecutionLevelSchema.safeParse(input.level);
    if (!parsed.success || !AgentApprovalTimeoutActionSchema.safeParse(input.timeoutAction).success || !Number.isInteger(input.approvalTimeoutSeconds) || input.approvalTimeoutSeconds < 10 || input.approvalTimeoutSeconds > 900
      || !Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) {
      throw new AgentPermissionError('INVALID_POLICY', 'Invalid execution policy.');
    }
    // A stalled write is cancelled by PostgreSQL or the application deadline and rolled back or destroyed, so it never
    // commits after the caller has seen the failure (except an uncertain COMMIT, which the version check makes safe).
    return withBoundedTransaction(this.pool, async (client) => {
      await client.query("INSERT INTO agent_execution_policy (singleton) VALUES (true) ON CONFLICT (singleton) DO NOTHING");
      const result = await client.query<{ version: number }>(
        `UPDATE agent_execution_policy SET level=$1, approval_timeout_seconds=$2, timeout_action=$3, version=version+1, updated_at=clock_timestamp()
         WHERE singleton=true AND version=$4 RETURNING version`, [input.level, input.approvalTimeoutSeconds, input.timeoutAction, input.expectedVersion]);
      if (!result.rowCount) throw new AgentPermissionError('PERMISSION_VERSION_CONFLICT', 'Agent execution policy changed.');
      const version = result.rows[0]!.version;
      await client.query(`INSERT INTO agent_permission_audit (account_id,subject_kind,permission,old_effect,new_effect,new_version,actor,audit_kind,detail)
        VALUES ('*','EVERYONE','execution_policy',NULL,NULL,$1,$2,'EXECUTION_POLICY',$3::jsonb)`,
      [version, actor, JSON.stringify({ level: input.level, approvalTimeoutSeconds: input.approvalTimeoutSeconds, timeoutAction: input.timeoutAction })]);
      return version;
    });
  }

  async listToolAllowlist(): Promise<AgentToolAllowlistEntry[]> {
    const rows = await withBoundedTransaction(this.pool, async (client) => (await client.query<{ id: string; kind: 'tool' | 'bash_command'; value: string;
      created_at: Date }>('SELECT id,kind,value,created_at FROM agent_tool_allowlist ORDER BY created_at,id')).rows);
    return rows.map((row) => ({ id: row.id, kind: row.kind, value: row.value, createdAt: row.created_at.toISOString() }));
  }

  async recordExecutionApproval(detail: Record<string, unknown>, actor: string): Promise<void> {
    await withBoundedTransaction(this.pool, async (client) => {
      await client.query(
        `INSERT INTO agent_permission_audit (account_id, subject_kind, permission, new_version, actor, audit_kind, detail)
         VALUES ('*', 'EVERYONE', 'execution_approval', 1, $1, 'EXECUTION_APPROVAL', $2::jsonb)`,
        [actor, JSON.stringify(detail)]);
    });
  }

  async addToolAllowlistEntry(kind: 'tool' | 'bash_command', rawValue: string, actor = 'operator'): Promise<AgentToolAllowlistEntry> {
    const value = normalizeAllowlistValue(kind, rawValue);
    const row = await withBoundedTransaction(this.pool, async (client) => {
      const result = await client.query<{ id: string; kind: 'tool' | 'bash_command'; value: string; created_at: Date }>(
        'INSERT INTO agent_tool_allowlist (kind,value) VALUES ($1,$2) RETURNING id,kind,value,created_at', [kind, value]);
      await client.query(`INSERT INTO agent_permission_audit (account_id,subject_kind,permission,new_version,actor,audit_kind,detail)
        VALUES ('*','EVERYONE','execution_allowlist',1,$1,'ALLOWLIST',$2::jsonb)`, [actor, JSON.stringify({ action: 'add', kind, value })]);
      return result.rows[0]!;
    });
    return { id: row.id, kind: row.kind, value: row.value, createdAt: row.created_at.toISOString() };
  }

  async removeToolAllowlistEntry(id: string, actor = 'operator'): Promise<void> {
    await withBoundedTransaction(this.pool, async (client) => {
      const result = await client.query<{ kind: 'tool' | 'bash_command'; value: string }>('DELETE FROM agent_tool_allowlist WHERE id=$1 RETURNING kind,value', [id]);
      const row = result.rows[0];
      if (row) await client.query(`INSERT INTO agent_permission_audit (account_id,subject_kind,permission,new_version,actor,audit_kind,detail)
        VALUES ('*','EVERYONE','execution_allowlist',1,$1,'ALLOWLIST',$2::jsonb)`, [actor, JSON.stringify({ action: 'remove', ...row })]);
    });
  }

  async clearToolAllowlist(actor = 'operator'): Promise<void> {
    await withBoundedTransaction(this.pool, async (client) => {
      const result = await client.query<{ count: string }>('WITH deleted AS (DELETE FROM agent_tool_allowlist RETURNING 1) SELECT count(*)::text count FROM deleted');
      await client.query(`INSERT INTO agent_permission_audit (account_id,subject_kind,permission,new_version,actor,audit_kind,detail)
        VALUES ('*','EVERYONE','execution_allowlist',1,$1,'ALLOWLIST',$2::jsonb)`, [actor, JSON.stringify({ action: 'clear', count: Number(result.rows[0]?.count ?? 0) })]);
    });
  }

  async getState(accountId: string): Promise<PermissionState> {
    const agent = await this.pool.query('SELECT 1 FROM line_accounts WHERE account_id = $1 AND product_role = \'AGENT\'', [accountId]);
    if (!agent.rowCount) throw new AgentPermissionError('INVALID_CHAT', 'Permissions are available only for the connected Agent account.');
    const subjects = await this.pool.query<{ target_mid: string; display_name: string | null; scope_kind: 'ACCOUNT' | 'CHAT'; chat_scopes: Array<{ chat_type: 'group' | 'room'; chat_id: string }> }>(
      `SELECT g.target_mid,
              COALESCE(NULLIF(lc.display_name, ''),
                (SELECT NULLIF(cm.display_name, '') FROM conversation_members cm
                  WHERE cm.account_id = $1 AND cm.member_id = g.target_mid AND NULLIF(cm.display_name, '') IS NOT NULL LIMIT 1)) AS display_name,
              CASE WHEN bool_or(g.scope_kind = 'ACCOUNT') THEN 'ACCOUNT' ELSE 'CHAT' END AS scope_kind,
              COALESCE(jsonb_agg(DISTINCT jsonb_build_object('chat_type', g.chat_type, 'chat_id', g.chat_id))
                FILTER (WHERE g.scope_kind = 'CHAT'), '[]'::jsonb) AS chat_scopes
       FROM line_friend_whitelist_grants g
       LEFT JOIN line_contacts lc ON lc.account_id = $1 AND lc.mid = g.target_mid
       WHERE g.capability = 'AGENT_USE' AND g.state = 'ACTIVE'
       GROUP BY g.target_mid, lc.display_name
       ORDER BY 2 NULLS LAST, g.target_mid`,
      [accountId],
    );
    const rules = await this.pool.query<{ subject_kind: 'EVERYONE' | 'USER'; subject_mid: string | null; chat_type: ChatFolderChatType | null; chat_id: string | null; permission: string; effect: AgentPermissionEffect; version: string }>(
      'SELECT subject_kind, subject_mid, chat_type, chat_id, permission, effect, version FROM agent_permission_rules ORDER BY rule_id');
    const defaults = await this.getGlobalDefaults();
    // The folders of the Agent role (the account is the current Agent). The titles come from the conversations of this account.
    const folderRef = await activeAccountRef(this.pool, accountId);
    const folders = await this.pool.query<{ folder_id: string; chat_type: ChatFolderChatType; chat_id: string; title: string }>(
      `SELECT f.folder_id, f.chat_type, f.chat_id, ${CHAT_TITLE_SQL} AS title FROM chat_folders f
       JOIN conversations c ON c.account_id = $1 AND c.chat_type = f.chat_type AND c.chat_id = f.chat_id
       ${CHAT_CONTACT_JOIN}
       WHERE f.account_ref = $2 ORDER BY f.created_at, f.folder_id`, [accountId, folderRef]);
    // Every group, room and community of the Agent account, plus the 1:1 chats of friends whose whitelist grant covers the whole account.
    const chats = await this.pool.query<{ chat_type: ChatFolderChatType; chat_id: string; title: string }>(
      `SELECT c.chat_type, c.chat_id, ${CHAT_TITLE_SQL} AS title FROM conversations c
       ${CHAT_CONTACT_JOIN}
       WHERE c.account_id = $1 AND (
         c.chat_type IN ('group', 'room', 'community')
         OR (c.chat_type = 'direct' AND EXISTS (
            SELECT 1 FROM line_friend_whitelist_grants g
            WHERE g.target_mid = c.chat_id AND g.capability = 'AGENT_USE'
              AND g.state = 'ACTIVE' AND g.scope_kind = 'ACCOUNT')))
       ORDER BY c.chat_type, 3, c.chat_id`, [accountId]);
    const links = await this.pool.query<{ subject_mid: string; folder_id: string; access: 'READ' | 'WRITE'; version: string }>(
      'SELECT subject_mid, folder_id, access, version FROM agent_folder_links ORDER BY subject_mid, folder_id');
    const groupAdmins = await this.pool.query<{ member_mid: string; chat_type: 'group' | 'room'; chat_id: string; version: string }>(
      `SELECT member_mid, chat_type, chat_id, version FROM agent_group_admins
       WHERE state = 'ACTIVE' ORDER BY chat_type, chat_id, member_mid`);
    const known = new Set<string>(AGENT_PERMISSION_IDS);
    return {
      groupAdmins: groupAdmins.rows.map((row) => ({ mid: row.member_mid, chatType: row.chat_type, chatId: row.chat_id, version: Number(row.version) })),
      links: links.rows.map((row) => ({ subjectMid: row.subject_mid, folderId: row.folder_id, access: row.access, version: Number(row.version) })),
      subjects: subjects.rows.map((row) => ({ kind: 'USER' as const, mid: row.target_mid, displayName: row.display_name ?? row.target_mid, grantScope: row.scope_kind,
        chatScopes: row.chat_scopes.map((scope) => ({ chatType: scope.chat_type, chatId: scope.chat_id })) })),
      rules: rules.rows.filter((row) => known.has(row.permission)).map((row) => ({
        subject: row.subject_kind === 'EVERYONE' ? { kind: 'EVERYONE' as const } : { kind: 'USER' as const, mid: row.subject_mid! },
        chatType: row.chat_type, chatId: row.chat_id, permission: row.permission as AgentPermissionId, effect: row.effect, version: Number(row.version) })),
      defaults: defaults.rules,
      folders: folders.rows.map((row) => ({ folderId: row.folder_id, accountId, chatType: row.chat_type, chatId: row.chat_id, title: row.title })),
      eligibleChats: chats.rows.map((row) => ({ chatType: row.chat_type, chatId: row.chat_id, title: row.title })),
    };
  }

  /**
   * The per-member rules of one community chat. getState also returns them; the `/權限` dialogue of a community target reads
   * only the rules of one chat here. The rows have the shape of getState rules.
   */
  async getCommunityRules(chatId: string): Promise<Array<{ mid: string; permission: AgentPermissionId; effect: AgentPermissionEffect; version: number }>> {
    const rows = await this.pool.query<{ subject_mid: string; permission: string; effect: AgentPermissionEffect; version: string }>(
      `SELECT subject_mid, permission, effect, version FROM agent_permission_rules
       WHERE subject_kind='USER' AND chat_type='community' AND chat_id=$1 ORDER BY rule_id`, [chatId]);
    const known = new Set<string>(AGENT_PERMISSION_IDS);
    return rows.rows.filter((row) => known.has(row.permission)).map((row) => ({ mid: row.subject_mid,
      permission: row.permission as AgentPermissionId, effect: row.effect, version: Number(row.version) }));
  }

  async getGlobalDefaults(): Promise<{ rules: Array<{ permission: AgentPermissionId; effect: AgentPermissionEffect; version: number }> }> {
    const rows = await this.pool.query<{ permission: string; effect: AgentPermissionEffect; version: string }>(
      'SELECT permission, effect, version FROM agent_permission_global_defaults ORDER BY permission');
    const known = new Set<string>(AGENT_PERMISSION_IDS);
    return { rules: rows.rows.filter((row) => known.has(row.permission)).map((row) => ({ permission: row.permission as AgentPermissionId,
      effect: row.effect, version: Number(row.version) })) };
  }

  async setGlobalDefault(input: SetAgentPermissionDefaultInput, actor: string): Promise<number> {
    if (!(AGENT_PERMISSION_IDS as readonly string[]).includes(input.permission)) {
      throw new AgentPermissionError('UNKNOWN_PERMISSION', `Unknown Agent permission "${String(input.permission)}".`);
    }
    return withBoundedTransaction(this.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [JSON.stringify(['agent-global-permission-default', input.permission])]);
      const current = (await client.query<{ effect: AgentPermissionEffect; version: string }>(
        'SELECT effect, version FROM agent_permission_global_defaults WHERE permission=$1 FOR UPDATE', [input.permission])).rows[0];
      if ((current ? Number(current.version) : 0) !== input.expectedVersion) {
        throw new AgentPermissionError('PERMISSION_VERSION_CONFLICT', 'The global permission default changed elsewhere; reload and retry.');
      }
      if (input.effect === 'INHERIT' && !current) return 0;
      const prior = Number((await client.query<{ version: string | null }>(
        `SELECT max(new_version)::text AS version FROM agent_permission_audit
         WHERE account_id='*' AND subject_kind='EVERYONE' AND permission=$1 AND audit_kind='GLOBAL_PERMISSION_DEFAULT'`,
        [input.permission])).rows[0]?.version ?? 0);
      const version = prior + 1;
      if (input.effect === 'INHERIT') {
        await client.query('DELETE FROM agent_permission_global_defaults WHERE permission=$1', [input.permission]);
      } else {
        await client.query(
          `INSERT INTO agent_permission_global_defaults (permission, effect, version, updated_by)
           VALUES ($1,$2,$3,$4) ON CONFLICT (permission) DO UPDATE
           SET effect=EXCLUDED.effect, version=EXCLUDED.version, updated_at=clock_timestamp(), updated_by=EXCLUDED.updated_by`,
          [input.permission, input.effect, version, actor]);
      }
      await client.query(
        `INSERT INTO agent_permission_audit (account_id, subject_kind, permission, old_effect, new_effect, new_version, actor, audit_kind)
         VALUES ('*','EVERYONE',$1,$2,$3,$4,$5,'GLOBAL_PERMISSION_DEFAULT')`,
        [input.permission, current?.effect ?? null, input.effect === 'INHERIT' ? null : input.effect, version, actor]);
      return version;
    });
  }

  /** Returns the new rule version (the monotonic audit version, also for INHERIT). Throws PERMISSION_VERSION_CONFLICT on a stale expectedVersion. */
  async setPermission(input: SetAgentPermissionInput, actor: string): Promise<number> {
    if (!(AGENT_PERMISSION_IDS as readonly string[]).includes(input.permission)) {
      throw new AgentPermissionError('UNKNOWN_PERMISSION', `Unknown Agent permission "${String(input.permission)}".`);
    }
    const subjectMid = input.subject.mid;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout = '2000ms'");
      await client.query("SET LOCAL lock_timeout = '1000ms'");
      const account = await client.query('SELECT 1 FROM line_accounts WHERE account_id=$1 AND product_role=\'AGENT\' FOR SHARE', [input.accountId]);
      if (!account.rowCount) throw new AgentPermissionError('INVALID_CHAT', 'Permission rules can only be changed for the Agent account.');
      if (input.chatType === 'community') {
        // A community member (p...) has no whitelist grant: its ACTIVE row of community_member_grants in this chat is the eligibility.
        if (!await resolveCommunityActor(client, input.accountId, input.chatId, subjectMid)) {
          throw new AgentPermissionError('INVALID_CHAT', 'The selected member is no longer eligible for this community.');
        }
      } else {
        const chat = await client.query(
          `SELECT 1 FROM conversations c
           WHERE c.account_id=$1 AND c.chat_type=$2 AND c.chat_id=$3 AND (
             $2 IN ('group','room')
             OR ($2='direct' AND c.chat_id=$4))`, [input.accountId, input.chatType, input.chatId, subjectMid]);
        if (!chat.rowCount) throw new AgentPermissionError('INVALID_CHAT', 'The selected chat is not eligible for Agent permissions.');
        const grant = await client.query(
          `SELECT 1 FROM line_friend_whitelist_grants g WHERE g.target_mid=$1 AND g.capability='AGENT_USE' AND g.state='ACTIVE'
           AND (g.scope_kind='ACCOUNT' OR (g.scope_kind='CHAT' AND g.chat_type=$2 AND g.chat_id=$3)) LIMIT 1`,
          [subjectMid, input.chatType, input.chatId]);
        if (!grant.rowCount) throw new AgentPermissionError('INVALID_CHAT', 'The selected user is no longer eligible for this chat.');
      }
      // The lock key has no account: a rule belongs to the Agent role.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [JSON.stringify(['agent-permission', subjectMid, input.chatType, input.chatId, input.permission])]);
      const current = (await client.query<{ rule_id: string; effect: AgentPermissionEffect; version: string }>(
        `SELECT rule_id, effect, version FROM agent_permission_rules
         WHERE subject_kind='USER' AND subject_mid=$1 AND chat_type=$2 AND chat_id=$3 AND permission=$4`,
        [subjectMid, input.chatType, input.chatId, input.permission])).rows[0];
      const actual = current ? Number(current.version) : 0;
      if (actual !== input.expectedVersion) {
        throw new AgentPermissionError('PERMISSION_VERSION_CONFLICT', 'The permission was changed elsewhere; reload and retry.');
      }
      if (input.effect === 'INHERIT' && !current) {
        await client.query('COMMIT');
        return 0;
      }
      // The audit keeps the real account id of each event. The version counts over the rule key on every account,
      // so it keeps growing across Agent account replacements.
      const priorVersion = Number((await client.query<{ v: string | null }>(
        `SELECT max(new_version) AS v FROM agent_permission_audit
         WHERE subject_kind='USER' AND subject_mid=$1 AND chat_type=$2 AND chat_id=$3 AND permission=$4`,
        [subjectMid, input.chatType, input.chatId, input.permission])).rows[0]?.v ?? 0);
      const nextVersion = Math.max(priorVersion, actual) + 1;
      if (input.effect === 'INHERIT') {
        await client.query('DELETE FROM agent_permission_rules WHERE rule_id = $1', [current!.rule_id]);
      } else if (current) {
        await client.query('UPDATE agent_permission_rules SET effect = $2, version = $3, updated_at = clock_timestamp(), updated_by = $4 WHERE rule_id = $1',
          [current.rule_id, input.effect, nextVersion, actor]);
      } else {
        await client.query(
          `INSERT INTO agent_permission_rules (subject_kind, subject_mid, chat_type, chat_id, permission, effect, version, updated_by)
           VALUES ('USER', $1, $2, $3, $4, $5, $6, $7)`,
          [subjectMid, input.chatType, input.chatId, input.permission, input.effect, nextVersion, actor]);
      }
      await client.query(
        `INSERT INTO agent_permission_audit (account_id, subject_kind, subject_mid, chat_type, chat_id, permission, old_effect, new_effect, new_version, actor)
         VALUES ($1, 'USER', $2, $3, $4, $5, $6, $7, $8, $9)`,
        [input.accountId, subjectMid, input.chatType, input.chatId, input.permission, current?.effect ?? null,
          input.effect === 'INHERIT' ? null : input.effect, nextVersion, actor]);
      await client.query('COMMIT');
      return nextVersion;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Names or removes a group admin of one group or room. Returns the new row version (the unchanged version when nothing changes).
   * The member needs no friend or contact relation: an ACTIVE AGENT_USE grant of scope ACCOUNT, or of scope CHAT for this chat, is enough.
   * expectedVersion is the version of the ACTIVE row, or 0 when no ACTIVE row exists (no row, or a REVOKED row).
   * Throws PERMISSION_VERSION_CONFLICT on a stale expectedVersion. The stored row counter keeps growing: the new version is the stored version plus 1.
   */
  async setGroupAdmin(input: SetAgentGroupAdminInput, actor: string): Promise<number> {
    if (input.chatType !== 'group' && input.chatType !== 'room') throw new AgentPermissionError('INVALID_CHAT', 'A group admin belongs to a group or room.');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout = '2000ms'");
      await client.query("SET LOCAL lock_timeout = '1000ms'");
      const account = await client.query('SELECT 1 FROM line_accounts WHERE account_id=$1 AND product_role=\'AGENT\' FOR SHARE', [input.accountId]);
      if (!account.rowCount) throw new AgentPermissionError('INVALID_CHAT', 'A group admin can only be changed for the Agent account.');
      const chat = await client.query('SELECT 1 FROM conversations WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3', [input.accountId, input.chatType, input.chatId]);
      if (!chat.rowCount) throw new AgentPermissionError('INVALID_CHAT', 'The selected chat is not a group or room of the Agent account.');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [JSON.stringify(['agent-group-admin', input.chatType, input.chatId, input.mid])]);
      if (input.enabled) {
        // FOR SHARE: a concurrent revoke of the grant waits for this transaction, so the row never outlives its grant by a race.
        const grant = await client.query(
          `SELECT 1 FROM line_friend_whitelist_grants g WHERE g.target_mid=$1 AND g.capability='AGENT_USE' AND g.state='ACTIVE'
           AND (g.scope_kind='ACCOUNT' OR (g.scope_kind='CHAT' AND g.chat_type=$2 AND g.chat_id=$3)) FOR SHARE OF g`,
          [input.mid, input.chatType, input.chatId]);
        if (!grant.rowCount) throw new AgentPermissionError('INVALID_CHAT', 'The selected user is not allowed to use the Agent in this chat.');
      }
      const current = (await client.query<{ state: 'ACTIVE' | 'REVOKED'; version: string }>(
        `SELECT state, version FROM agent_group_admins
         WHERE chat_type=$1 AND chat_id=$2 AND member_mid=$3 FOR UPDATE`,
        [input.chatType, input.chatId, input.mid])).rows[0];
      const stored = current ? Number(current.version) : 0;
      const actual = current?.state === 'ACTIVE' ? stored : 0;
      if (actual !== input.expectedVersion) {
        throw new AgentPermissionError('PERMISSION_VERSION_CONFLICT', 'The group admin was changed elsewhere; reload and retry.');
      }
      const target = input.enabled ? 'ACTIVE' : 'REVOKED';
      if ((current?.state ?? 'REVOKED') === target) {
        await client.query('COMMIT');
        return actual;
      }
      const nextVersion = stored + 1;
      if (!current) {
        await client.query(
          `INSERT INTO agent_group_admins (chat_type, chat_id, member_mid, state, version, actor)
           VALUES ($1,$2,$3,'ACTIVE',$4,$5)`,
          [input.chatType, input.chatId, input.mid, nextVersion, actor]);
      } else {
        await client.query(
          `UPDATE agent_group_admins
           SET state=$4, version=$5, actor=$6, updated_at=clock_timestamp(),
               revoked_at=CASE WHEN $4='REVOKED' THEN clock_timestamp() ELSE NULL END
           WHERE chat_type=$1 AND chat_id=$2 AND member_mid=$3`,
          [input.chatType, input.chatId, input.mid, target, nextVersion, actor]);
      }
      await client.query(
        `INSERT INTO agent_group_admin_audit (account_id, chat_type, chat_id, member_mid, old_state, new_state, version, actor)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [input.accountId, input.chatType, input.chatId, input.mid, current?.state ?? null, target, nextVersion, actor]);
      await client.query('COMMIT');
      return nextVersion;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Operator-only link of a group/room folder into one whitelisted user's jobs. Returns the new monotonic version.
   * Rejects direct (friend 1:1) folders, unknown folders, non-whitelisted subjects, and WRITE (fails closed).
   */
  async setFolderLink(input: SetAgentFolderLinkInput, actor: string): Promise<number> {
    if (input.access === 'WRITE') throw new AgentPermissionError('LINK_WRITE_UNSUPPORTED', LINK_WRITE_UNSUPPORTED_MESSAGE);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout = '2000ms'");
      await client.query("SET LOCAL lock_timeout = '1000ms'");
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [JSON.stringify(['agent-folder-link', input.subjectMid, input.folderId])]);
      const folderRef = await activeAccountRef(client, input.accountId);
      const folder = folderRef === null ? undefined : (await client.query<{ chat_type: ChatFolderChatType }>(
        'SELECT chat_type FROM chat_folders WHERE folder_id = $1 AND account_ref = $2', [input.folderId, folderRef])).rows[0];
      if (!folder || folder.chat_type === 'direct' || folder.chat_type === 'community') {
        throw new AgentPermissionError('INVALID_LINK', 'Only existing group or room folders can be linked.');
      }
      const whitelisted = await client.query(
        `SELECT 1 FROM line_friend_whitelist_grants WHERE target_mid = $1 AND capability = 'AGENT_USE' AND state = 'ACTIVE' LIMIT 1`,
        [input.subjectMid]);
      if (whitelisted.rowCount === 0) throw new AgentPermissionError('INVALID_LINK', 'The subject is not a whitelisted user.');
      const current = (await client.query<{ access: 'READ' | 'WRITE'; version: string }>(
        'SELECT access, version FROM agent_folder_links WHERE subject_mid = $1 AND folder_id = $2',
        [input.subjectMid, input.folderId])).rows[0];
      if ((current ? Number(current.version) : 0) !== input.expectedVersion) {
        throw new AgentPermissionError('PERMISSION_VERSION_CONFLICT', 'The link was changed elsewhere; reload and retry.');
      }
      if (input.access === 'NONE' && !current) {
        await client.query('COMMIT');
        return 0;
      }
      if (input.access === 'READ' && !current) {
        const count = Number((await client.query<{ n: string }>(
          'SELECT count(*) AS n FROM agent_folder_links WHERE subject_mid = $1', [input.subjectMid])).rows[0]!.n);
        if (count >= MAX_FOLDER_LINKS) throw new AgentPermissionError('INVALID_LINK', 'Too many linked folders for this user.');
      }
      // The audit keeps the real account id of each event. The version counts over the link key on every account.
      const priorVersion = Number((await client.query<{ v: string | null }>(
        `SELECT max(new_version) AS v FROM agent_permission_audit
         WHERE subject_kind = 'USER' AND subject_mid = $1 AND permission = 'folder_link' AND folder_id = $2`,
        [input.subjectMid, input.folderId])).rows[0]?.v ?? 0);
      const nextVersion = Math.max(priorVersion, current ? Number(current.version) : 0) + 1;
      if (input.access === 'NONE') {
        await client.query('DELETE FROM agent_folder_links WHERE subject_mid = $1 AND folder_id = $2',
          [input.subjectMid, input.folderId]);
      } else {
        await client.query(
          `INSERT INTO agent_folder_links (subject_mid, folder_id, access, version, updated_by)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (subject_mid, folder_id)
           DO UPDATE SET access = EXCLUDED.access, version = EXCLUDED.version, updated_at = clock_timestamp(), updated_by = EXCLUDED.updated_by`,
          [input.subjectMid, input.folderId, input.access, nextVersion, actor]);
      }
      await client.query(
        `INSERT INTO agent_permission_audit (account_id, subject_kind, subject_mid, permission, folder_id, old_effect, new_effect, new_version, actor)
         VALUES ($1, 'USER', $2, 'folder_link', $3, NULL, NULL, $4, $5)`,
        [input.accountId, input.subjectMid, input.folderId, nextVersion, actor]);
      await client.query('COMMIT');
      return nextVersion;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Idempotent: returns the existing row or creates one for an existing conversation. The row is keyed by the account reference
   * (role:AGENT for the Agent), so a replaced Agent account keeps the folders. An account that has no right to its reference
   * (a former Agent) gets INVALID_CHAT.
   */
  async ensureChatFolder(accountId: string, chatType: string, chatId: string, createdBy: string): Promise<ChatFolderRow> {
    if (chatType !== 'direct' && chatType !== 'group' && chatType !== 'room' && chatType !== 'community') {
      throw new AgentPermissionError('INVALID_CHAT', 'Only direct, group, room and community chats have folders.');
    }
    const ref = await activeAccountRef(this.pool, accountId);
    if (ref === null) throw new AgentPermissionError('INVALID_CHAT', 'The account has no chat folders.');
    await this.pool.query(
      `INSERT INTO chat_folders (folder_id, account_ref, chat_type, chat_id, created_by)
       SELECT $1, $5, c.chat_type, c.chat_id, $6 FROM conversations c
       WHERE c.account_id = $2 AND c.chat_type = $3 AND c.chat_id = $4
       ON CONFLICT (account_ref, chat_type, chat_id) DO NOTHING`,
      [randomUUID(), accountId, chatType, chatId, ref, createdBy]);
    const row = await this.ownChatFolder(accountId, chatType, chatId);
    if (!row) throw new AgentPermissionError('INVALID_CHAT', 'The chat does not exist.');
    return row;
  }

  /** Read-only lookup; archive queries must not create a folder row as a side effect. */
  async getChatFolderForConversation(accountId: string, chatType: string, chatId: string): Promise<ChatFolderRow | null> {
    return this.ownChatFolder(accountId, chatType, chatId);
  }

  /** The folder of the account reference of `accountId` for the chat, with the title from the conversation of `accountId`. */
  private async ownChatFolder(accountId: string, chatType: string, chatId: string): Promise<ChatFolderRow | null> {
    if (chatType !== 'direct' && chatType !== 'group' && chatType !== 'room' && chatType !== 'community') return null;
    const ref = await activeAccountRef(this.pool, accountId);
    if (ref === null) return null;
    const row = (await this.pool.query<{ folder_id: string; title: string }>(
      `SELECT f.folder_id, ${CHAT_TITLE_SQL} AS title FROM chat_folders f
       JOIN conversations c ON c.account_id = $1 AND c.chat_type = f.chat_type AND c.chat_id = f.chat_id
       ${CHAT_CONTACT_JOIN}
       WHERE f.account_ref = $2 AND f.chat_type = $3 AND f.chat_id = $4`, [accountId, ref, chatType, chatId])).rows[0];
    return row ? { folderId: row.folder_id, accountId, chatType, chatId, title: row.title } : null;
  }

  /** The folder by id. Its account reference resolves to the live account now; a reference without a live account gives null. */
  async getChatFolder(folderId: string): Promise<ChatFolderRow | null> {
    const stored = (await this.pool.query<{ account_ref: string; chat_type: ChatFolderChatType; chat_id: string }>(
      'SELECT account_ref, chat_type, chat_id FROM chat_folders WHERE folder_id = $1', [folderId])).rows[0];
    if (!stored) return null;
    const accountId = await resolveAccountRef(this.pool, stored.account_ref);
    if (accountId === null) return null;
    const row = await this.ownChatFolder(accountId, stored.chat_type, stored.chat_id);
    return row && row.folderId === folderId ? row : null;
  }
}
