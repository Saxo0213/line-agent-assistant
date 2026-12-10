import { mkdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureNoLocalFileMemoryRule } from '@line-agent/agent-bridge';
import type { AgentExtensionScope, AgentRunExtensions, AgentToolPolicy } from '@line-agent/contracts';
import { FREE_MODE_MEMBER_ID, deriveToolPolicy, jobPrincipalLineSendAbility, jobPrincipalMayLineSend, type JobPolicy } from '@line-agent/database';
import type { AgentExecutionLevel } from '@line-agent/contracts';
import type { MemberToolState } from './agent-member-permission.js';
import type { WritableFolder } from './agent-delete-files.js';
import { CHAT_ATTACHMENTS_DIRECTORY, type ChatFolderService } from './chat-folders.js';
import type { ChatRulesService } from './chat-rules-service.js';
import type { NetworkDriveMapper } from './network-drive-path.js';

/** Who asked. `admin` is the Primary Admin (an operator job counts as admin); every other asker is a member. */
export type JobRequester = 'admin' | 'member';
/** The 發問者 line of a LINE job prompt. */
export const REQUESTER_LINES: Record<JobRequester, string> = { admin: '發問者：主要管理者', member: '發問者：成員' };

/** What one run can do, from the real tool policy and permissions of the job (the values that choose the provider tools). */
export interface SpeakerCapabilities {
  fileRead: boolean;
  fileWrite: boolean;
  /** The job has at least one writable folder, so `delete_files` is offered. */
  deleteFiles: boolean;
  /** Local commands: Bash or PowerShell. */
  localCommands: boolean;
  /** The job may query the messages of its chat. */
  chatHistory: boolean;
  /** The job has at least one writable folder, so `save_message_attachment` is offered (the same condition as `deleteFiles`). */
  saveAttachment: boolean;
  /** The job principal has the full send ability (MCP tool `send_to_target`); the same decision as `mayLineSend` of the MCP server. */
  send: boolean;
  /**
   * A whitelisted member that has at least one readable project folder bound to this chat: `send_to_target` for the files of those folders,
   * to this chat only. The same decision as `lineSendAbility` of the MCP server (`own_chat_files`). Never true when `send` is true.
   */
  sendFiles: boolean;
}

export type AgentJobPlan =
  | { ok: true; workspacePath: string; tools: AgentToolPolicy; extensions?: AgentRunExtensions;
    /** Who asked, from the durable job policy: the Primary Admin (and the operator) or a member. */
    requester?: 'admin' | 'member';
    /** What this run can do; used by the 「本輪發話者」 block of a group or room job. */
    speaker?: SpeakerCapabilities }
  | { ok: false; code: string; message: string };

/** Main-owned decision of where a job runs and which provider tools it gets; consumed by agent-service. */
export interface AgentJobEnvironment {
  /** `topLayer` is the workspace stored on the job row; the bridge validates it exactly as before. */
  prepare(jobId: string, topLayer?: string): Promise<AgentJobPlan>;
  /** End of the job (any outcome): undoes changes a protected job made to its chat folder's rule files. */
  finish?(jobId: string): Promise<void>;
}

export interface AgentJobEnvironmentDependencies {
  resolvePolicy(jobId: string): Promise<JobPolicy | null>;
  getExecutionLevel?(): Promise<AgentExecutionLevel>;
  /** Stored extra MCP servers (secrets opened) and built-in tool additions; consulted only for eligible principals. */
  resolveExtensions?(scope: AgentExtensionScope): Promise<AgentRunExtensions | null>;
  /** Names of the enabled extra MCP servers bound to a chat; used for the permission answers of a member job. */
  resolveChatExtensionServers?(key: { accountId: string; chatType: string; chatId: string }): Promise<string[]>;
  folders: Pick<ChatFolderService, 'resolve'>;
  /** The chat's /folder bindings, re-validated now (missing or relocated folders already left out and audited). */
  resolveProjectFolders?(key: { accountId: string; chatType: string; chatId: string }): Promise<Array<{ path: string; mode: 'READ' | 'READ_WRITE' }>>;
  /** UNC path -> mapped drive-letter form, for the tool policy that goes to the provider. Absent: UNC paths stay as they are. */
  mapNetworkDrives?: NetworkDriveMapper;
  workspace: { current(): Promise<string> };
  /** The system attachment root (absolute path), or null. Mounted only for operator and admin jobs. Absent: no attachment mount. */
  attachmentRoot?(): Promise<string | null>;
  /** Per-chat Agent rules: synced at the start of a chat-folder job, protected until its end. */
  chatRules?: Pick<ChatRulesService, 'begin' | 'end'>;
}

/**
 * Who may use the user's extra MCP servers and built-in tool additions: the desktop operator (Agent room and schedules) and the
 * Primary Admin. The principal comes from the durable job row; group/room members and free-mode jobs resolve to `user`.
 */
export const extensionsEligible = (policy: Pick<JobPolicy, 'principal'> | null): boolean =>
  policy?.principal.kind === 'operator' || policy?.principal.kind === 'task' || policy?.principal.kind === 'admin';

/**
 * Which extra MCP servers a job loads. Operator, task and admin jobs load every enabled server and the built-in tool additions.
 * A user job loads only the servers bound to its chat; the chat key comes only from the durable job policy. Any other job
 * (a user without a chat, an unresolved job, no policy) loads nothing: the result is null.
 */
export function extensionScope(policy: Pick<JobPolicy, 'principal' | 'accountId' | 'chatType' | 'chatId'> | null): AgentExtensionScope | null {
  if (!policy) return null;
  if (extensionsEligible(policy)) return { kind: 'all' };
  const { accountId, chatType, chatId } = policy;
  if (policy.principal.kind === 'user' && accountId !== null && chatType !== null && chatId !== null) return { kind: 'chat', accountId, chatType, chatId };
  return null;
}

/** Adds the project folders: reading them needs the file read tools, writing a writable one needs the file write tools. */
function withProjectDirs(tools: AgentToolPolicy, projectDirs: AgentToolPolicy['projectDirs']): AgentToolPolicy {
  return projectDirs.length === 0 ? tools
    : { ...tools, fileRead: true, fileWrite: tools.fileWrite || projectDirs.some((dir) => dir.writable), projectDirs,
      ...(!tools.fileWrite && projectDirs.some((dir) => dir.writable) ? { ownFolderReadOnly: true } : {}) };
}

/**
 * What a run can do. The values follow the provider tool choice: file tools need the level to allow writes, local commands need
 * `localTools` and a level above read_only, delete_files needs a writable folder (a writable project folder, or the chat folder
 * with chat_folder.write ALLOW), and the chat history needs a record-query permission.
 */
export function speakerCapabilities(policy: Pick<JobPolicy, 'permissions' | 'principal'>, tools: AgentToolPolicy): SpeakerCapabilities {
  const writes = tools.level !== 'read_only';
  const { permissions } = policy;
  const writableFolder = writes && (permissions['chat_folder.write'] === 'ALLOW' || tools.projectDirs.some((dir) => dir.writable));
  const chatHistory = permissions['records.query_current_chat'] === 'ALLOW' || permissions['records.query_all_chats'] === 'ALLOW';
  return {
    fileRead: tools.fileRead,
    fileWrite: tools.fileWrite && writes,
    deleteFiles: writableFolder,
    saveAttachment: writableFolder && chatHistory,
    localCommands: tools.localTools && writes,
    chatHistory,
    send: jobPrincipalMayLineSend(policy.principal),
    sendFiles: jobPrincipalLineSendAbility(policy.principal) === 'own_chat_files' && tools.projectDirs.length > 0,
  };
}

/** A free-mode member job: principal `user` with the free-mode member id. Its chat folder child `附件` is blocked. */
const isFreeModeJob = (policy: Pick<JobPolicy, 'principal'>): boolean =>
  policy.principal.kind === 'user' && policy.principal.senderMid === FREE_MODE_MEMBER_ID;

const fail = (code: string, message: string): AgentJobPlan => ({ ok: false, code, message });

/**
 * Workspace selection, from the durable job row only:
 *  - UI job and primary-admin 1:1       -> the configured workspace (top layer), full tools
 *  - primary admin in a group/room      -> that group's folder, full tools
 *  - whitelisted user (group/room, 1:1) -> the chat's own folder (groups\ or chats\), tools per permission,
 *                                          plus one read-only mount per linked group folder
 * Anything unresolvable fails closed before a CLI starts.
 */
export class AgentJobEnvironmentService implements AgentJobEnvironment {
  constructor(private readonly dependencies: AgentJobEnvironmentDependencies) {}

  async finish(jobId: string): Promise<void> {
    try { await this.dependencies.chatRules?.end(jobId); } catch { /* best effort */ }
  }

  async prepare(jobId: string, topLayer?: string): Promise<AgentJobPlan> {
    const resolved: { policy: JobPolicy | null } = { policy: null };
    // Best effort: CLAUDE.md of the Agent workspace root holds the "no local file memory" rule (the spec names the workspace CLAUDE.md).
    // The result decides nothing: the bridge puts the same rule into the system prompt of every Claude run. A link or a read-only file stays as it is.
    try { ensureNoLocalFileMemoryRule(await realpath(await this.dependencies.workspace.current())); } catch { /* best effort */ }
    const prepared = await this.prepareWorkspace(jobId, topLayer, resolved);
    const plan: AgentJobPlan = prepared.ok
      ? { ...prepared, requester: extensionsEligible(resolved.policy) ? 'admin' : 'member',
        // Only a group, room, community or thread job has the 「本輪發話者」 block.
        ...(resolved.policy && (resolved.policy.chatType === 'group' || resolved.policy.chatType === 'room' || resolved.policy.chatType === 'community' || resolved.policy.chatType === 'thread')
          ? { speaker: speakerCapabilities(resolved.policy, prepared.tools) } : {}) }
      : prepared;
    if (!plan.ok || !this.dependencies.resolveExtensions) return plan;
    const scope = extensionScope(resolved.policy);
    if (!scope) return plan;
    // Extras are an addition: if they cannot be read the job still runs with exactly the tools it had before.
    let extensions: AgentRunExtensions | null = null;
    try { extensions = await this.dependencies.resolveExtensions(scope); } catch { extensions = null; }
    return extensions ? { ...plan, extensions } : plan;
  }

  /**
   * The chat's /folder project folders for this job. Admin: all of them. Whitelisted user (free-mode members included): only with
   * project_folder.read ALLOW. A folder is writable only when it was bound READ_WRITE, the principal has project_folder.write and
   * the execution level is not read_only. Operator jobs have no chat and mount nothing; anything unresolvable mounts nothing.
   */
  private async projectDirs(policy: JobPolicy, level: AgentExecutionLevel): Promise<AgentToolPolicy['projectDirs']> {
    const { principal, accountId, chatType, chatId } = policy;
    if (!this.dependencies.resolveProjectFolders || (principal.kind !== 'admin' && principal.kind !== 'user')
      || accountId === null || chatType === null || chatId === null || policy.permissions['project_folder.read'] !== 'ALLOW') return [];
    let mounts: Awaited<ReturnType<NonNullable<AgentJobEnvironmentDependencies['resolveProjectFolders']>>>;
    try { mounts = await this.dependencies.resolveProjectFolders({ accountId, chatType, chatId }); } catch { return []; }
    const mayWrite = policy.permissions['project_folder.write'] === 'ALLOW' && level !== 'read_only';
    return mounts.map((mount) => ({ path: mount.path, writable: mount.mode === 'READ_WRITE' && mayWrite }));
  }

  /**
   * The project folders as the provider gets them. A UNC folder that a mapped drive covers becomes the drive-letter path (Claude CLI
   * ignores a UNC `--add-dir`) and keeps the UNC path as `aliasPath`. One drive lookup per call; no mapping keeps the UNC path.
   */
  private async providerDirs(dirs: AgentToolPolicy['projectDirs']): Promise<AgentToolPolicy['projectDirs']> {
    if (!this.dependencies.mapNetworkDrives || !dirs.some((dir) => dir.path.startsWith('\\\\'))) return dirs;
    let mapped: Map<string, string>;
    try { mapped = await this.dependencies.mapNetworkDrives(dirs.map((dir) => dir.path)); } catch { return dirs; }
    return dirs.map((dir) => {
      const drivePath = mapped.get(dir.path);
      return drivePath ? { ...dir, path: drivePath, aliasPath: dir.path } : dir;
    });
  }

  /**
   * The project folders of a job's chat that the job may read, with the same rule `prepare` uses to mount them (the principal, the
   * project_folder.read permission and the re-validated binding). Empty when nothing is mounted or the job cannot be resolved.
   */
  async readableProjectFolders(jobId: string): Promise<string[]> {
    try {
      const policy = await this.dependencies.resolvePolicy(jobId);
      if (!policy || policy.principal.kind === 'unresolved') return [];
      const level = await this.dependencies.getExecutionLevel?.() ?? 'workspace_write';
      return (await this.projectDirs(policy, level)).map((dir) => dir.path);
    } catch { return []; }
  }

  /**
   * The folders of the job that it may write now, for delete_files: the writable project folders (the same rule `prepare` uses to
   * mount them) and the folder of the job's own chat when chat_folder.write is ALLOW and the level allows writes. Read again for
   * every call. Empty for an operator, a task, an unresolved job, or when nothing can be resolved.
   */
  async writableFolders(jobId: string): Promise<WritableFolder[]> {
    try {
      const policy = await this.dependencies.resolvePolicy(jobId);
      if (!policy || (policy.principal.kind !== 'admin' && policy.principal.kind !== 'user')
        || policy.accountId === null || policy.chatType === null || policy.chatId === null) return [];
      const level = await this.dependencies.getExecutionLevel?.() ?? 'workspace_write';
      const folders: WritableFolder[] = (await this.projectDirs(policy, level)).filter((dir) => dir.writable).map((dir) => ({ path: dir.path, chatFolder: false }));
      if (policy.permissions['chat_folder.write'] === 'ALLOW' && level !== 'read_only') {
        try {
          const path = (await this.dependencies.folders.resolve(policy.accountId, policy.chatType, policy.chatId, 'system:agent-job')).path;
          // A free-mode job may not change the chat attachments: 附件 is not part of its writable folders.
          folders.push({ path, chatFolder: true, ...(isFreeModeJob(policy) ? { blockedPaths: [join(path, CHAT_ATTACHMENTS_DIRECTORY)] } : {}) });
        }
        catch { /* The chat folder is unavailable: only the project folders stay. */ }
      }
      return folders;
    } catch { return []; }
  }

  /**
   * The CURRENT permissions, level and folders of a member (principal `user`) job, for the app's own answers to permission requests.
   * Read again for every request. Null for any other principal or when the state cannot be resolved (the caller denies).
   */
  async memberToolState(jobId: string): Promise<MemberToolState | null> {
    try {
      const policy = await this.dependencies.resolvePolicy(jobId);
      if (!policy || policy.principal.kind !== 'user' || policy.accountId === null) return null;
      const level = await this.dependencies.getExecutionLevel?.() ?? 'workspace_write';
      const tools = deriveToolPolicy(policy, level);
      const folders: MemberToolState['folders'] = (await this.projectDirs(policy, level)).map((dir) => ({ path: dir.path, writable: dir.writable }));
      if (policy.permissions['chat_folder.read'] === 'ALLOW') {
        for (const linked of policy.linkedChats) {
          folders.push({ path: (await this.dependencies.folders.resolve(policy.accountId, linked.chatType, linked.chatId, 'system:agent-job')).path, writable: false });
        }
      }
      // The enabled extra servers bound to this chat, read again for every request. A failed read gives an empty list (no extension tool).
      let extensionServers: string[] = [];
      const { accountId, chatType, chatId } = policy;
      if (this.dependencies.resolveChatExtensionServers && chatType !== null && chatId !== null) {
        try { extensionServers = await this.dependencies.resolveChatExtensionServers({ accountId, chatType, chatId }); } catch { extensionServers = []; }
      }
      return { permissions: policy.permissions, level, webTools: tools.webTools, folders, extensionServers,
        ...(isFreeModeJob(policy) ? { chatAttachmentsBlocked: true } : {}) };
    } catch { return null; }
  }

  /**
   * The system attachment root as one more mount, for operator and admin jobs only (never a member, free mode or task job). The path
   * is the real path and must be an existing directory; any failure leaves the mount out and the job continues. The provider adapters
   * make it writable unless the level is read_only.
   */
  private async withAttachmentRoot(policy: JobPolicy, tools: AgentToolPolicy): Promise<AgentToolPolicy> {
    if (!this.dependencies.attachmentRoot || (policy.principal.kind !== 'operator' && policy.principal.kind !== 'admin')) return tools;
    try {
      const configured = await this.dependencies.attachmentRoot();
      if (!configured) return tools;
      const real = await realpath(configured);
      if (!(await stat(real)).isDirectory()) return tools;
      return { ...tools, attachmentRootDir: real };
    } catch { return tools; }
  }

  private async prepareWorkspace(jobId: string, topLayer: string | undefined, resolved: { policy: JobPolicy | null }): Promise<AgentJobPlan> {
    let policy: JobPolicy | null;
    try { policy = await this.dependencies.resolvePolicy(jobId); }
    catch { return fail('JOB_POLICY_UNRESOLVED', 'The Agent job permissions could not be resolved.'); }
    resolved.policy = policy;
    if (!policy || policy.principal.kind === 'unresolved') return fail('JOB_POLICY_UNRESOLVED', 'The Agent job permissions could not be resolved.');
    let level: AgentExecutionLevel = 'workspace_write';
    try { level = await this.dependencies.getExecutionLevel?.() ?? level; }
    catch { return fail('EXECUTION_POLICY_UNAVAILABLE', 'The Agent execution policy could not be loaded.'); }
    const tools = deriveToolPolicy(policy, level);
    try {
      if (policy.principal.kind === 'operator') {
        return { ok: true, workspacePath: topLayer ?? await realpath(await this.dependencies.workspace.current()), tools: await this.withAttachmentRoot(policy, tools) };
      }
      if (policy.principal.kind === 'task') {
        // One folder per task, named by the task id, inside the workspace. The folder is the stable working directory of the task session.
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(policy.principal.taskId)) throw new Error('Invalid task id');
        const taskDirectory = join(await realpath(topLayer ?? await this.dependencies.workspace.current()), 'tasks', policy.principal.taskId);
        await mkdir(taskDirectory, { recursive: true });
        return { ok: true, workspacePath: await realpath(taskDirectory), tools };
      }
      if (policy.principal.kind === 'admin' && policy.chatType === 'direct') {
        return { ok: true, workspacePath: topLayer ?? await realpath(await this.dependencies.workspace.current()),
          tools: withProjectDirs(await this.withAttachmentRoot(policy, tools), await this.providerDirs(await this.projectDirs(policy, level))) };
      }
      if (policy.accountId === null || policy.chatType === null || policy.chatId === null) {
        return fail('JOB_POLICY_UNRESOLVED', 'The Agent job permissions could not be resolved.');
      }
      const own = await this.dependencies.folders.resolve(policy.accountId, policy.chatType, policy.chatId, 'system:agent-job');
      // Per-chat rules: sync the rule files, keep their bytes. Only the Primary Admin's direct job (above) may change them.
      await this.dependencies.chatRules?.begin(jobId, own.path, { protect: true, ...(policy.accountId ? { accountId: policy.accountId } : {}) });
      // A free-mode job gets no unrestricted local commands (Bash could reach 附件): localTools is off, file tools stay per permission.
      const protectedTools: AgentToolPolicy = { ...tools, chatRulesProtected: true, ...(isFreeModeJob(policy) ? { chatAttachmentsBlocked: true, localTools: false } : {}) };
      // The admin/operator layer is the whole system: below the top layer it still mounts the workspace root.
      // Whitelisted users never get it.
      if (policy.principal.kind === 'admin') {
        return { ok: true, workspacePath: own.path, tools: withProjectDirs(await this.withAttachmentRoot(policy, { ...protectedTools, workspaceRootDir: await realpath(await this.dependencies.workspace.current()) }),
          await this.providerDirs(await this.projectDirs(policy, level))) };
      }
      // Linked group folders are read-only mounts: given only with chat_folder.read ALLOW.
      const mayReadChatFolder = policy.permissions['chat_folder.read'] === 'ALLOW';
      const linkedReadDirs: string[] = [];
      if (mayReadChatFolder) {
        for (const linked of policy.linkedChats) {
          linkedReadDirs.push((await this.dependencies.folders.resolve(policy.accountId, linked.chatType, linked.chatId, 'system:agent-job')).path);
        }
      }
      const projectDirs = await this.providerDirs(await this.projectDirs(policy, level));
      const withLinked = linkedReadDirs.length > 0 ? { ...protectedTools, fileRead: true, linkedReadDirs } : protectedTools;
      const memberTools = withProjectDirs(withLinked, projectDirs);
      // File read tools that exist only for project folders must not read the chat folder itself.
      return { ok: true, workspacePath: own.path,
        tools: !mayReadChatFolder && memberTools.fileRead ? { ...memberTools, ownFolderUnreadable: true } : memberTools };
    } catch (error) {
      const code = (error as { code?: unknown }).code === 'CHAT_FOLDER_UNAVAILABLE' ? 'CHAT_FOLDER_UNAVAILABLE' : 'WORKSPACE_UNAVAILABLE';
      return fail(code, code === 'CHAT_FOLDER_UNAVAILABLE'
        ? 'The chat folder is unavailable or escapes the workspace.' : 'The Agent workspace is unavailable.');
    }
  }
}
