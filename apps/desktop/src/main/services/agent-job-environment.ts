import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentRunExtensions, AgentToolPolicy } from '@line-agent/contracts';
import { deriveToolPolicy, type JobPolicy } from '@line-agent/database';
import type { AgentExecutionLevel } from '@line-agent/contracts';
import type { MemberToolState } from './agent-member-permission.js';
import type { ChatFolderService } from './chat-folders.js';
import type { ChatRulesService } from './chat-rules-service.js';

/** Who asked. `admin` is the Primary Admin (an operator job counts as admin); every other asker is a member. */
export type JobRequester = 'admin' | 'member';
/** The 發問者 line of a LINE job prompt. */
export const REQUESTER_LINES: Record<JobRequester, string> = { admin: '發問者：主要管理者', member: '發問者：成員' };

export type AgentJobPlan =
  | { ok: true; workspacePath: string; tools: AgentToolPolicy; extensions?: AgentRunExtensions;
    /** Who asked, from the durable job policy: the Primary Admin (and the operator) or a member. */
    requester?: 'admin' | 'member' }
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
  resolveExtensions?(): Promise<AgentRunExtensions | null>;
  folders: Pick<ChatFolderService, 'resolve'>;
  /** The chat's /folder bindings, re-validated now (missing or relocated folders already left out and audited). */
  resolveProjectFolders?(key: { accountId: string; chatType: string; chatId: string }): Promise<Array<{ path: string; mode: 'READ' | 'READ_WRITE' }>>;
  workspace: { current(): Promise<string> };
  /** Per-chat Agent rules: synced at the start of a chat-folder job, protected until its end. */
  chatRules?: Pick<ChatRulesService, 'begin' | 'end'>;
}

/**
 * Who may use the user's extra MCP servers and built-in tool additions: the desktop operator (Agent room and schedules) and the
 * Primary Admin. The principal comes from the durable job row; group/room members and free-mode jobs resolve to `user`.
 */
export const extensionsEligible = (policy: Pick<JobPolicy, 'principal'> | null): boolean =>
  policy?.principal.kind === 'operator' || policy?.principal.kind === 'task' || policy?.principal.kind === 'admin';

/** Adds the project folders: reading them needs the file read tools, writing a writable one needs the file write tools. */
function withProjectDirs(tools: AgentToolPolicy, projectDirs: AgentToolPolicy['projectDirs']): AgentToolPolicy {
  return projectDirs.length === 0 ? tools
    : { ...tools, fileRead: true, fileWrite: tools.fileWrite || projectDirs.some((dir) => dir.writable), projectDirs,
      ...(!tools.fileWrite && projectDirs.some((dir) => dir.writable) ? { ownFolderReadOnly: true } : {}) };
}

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
    const prepared = await this.prepareWorkspace(jobId, topLayer, resolved);
    const plan: AgentJobPlan = prepared.ok ? { ...prepared, requester: extensionsEligible(resolved.policy) ? 'admin' : 'member' } : prepared;
    if (!plan.ok || !this.dependencies.resolveExtensions || !extensionsEligible(resolved.policy)) return plan;
    // Extras are an addition: if they cannot be read the job still runs with exactly the tools it had before.
    let extensions: AgentRunExtensions | null = null;
    try { extensions = await this.dependencies.resolveExtensions(); } catch { extensions = null; }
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
      return { permissions: policy.permissions, level, webTools: tools.webTools, folders };
    } catch { return null; }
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
        return { ok: true, workspacePath: topLayer ?? await realpath(await this.dependencies.workspace.current()), tools };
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
          tools: withProjectDirs(tools, await this.projectDirs(policy, level)) };
      }
      if (policy.accountId === null || policy.chatType === null || policy.chatId === null) {
        return fail('JOB_POLICY_UNRESOLVED', 'The Agent job permissions could not be resolved.');
      }
      const own = await this.dependencies.folders.resolve(policy.accountId, policy.chatType, policy.chatId, 'system:agent-job');
      // Per-chat rules: sync the rule files, keep their bytes. Only the Primary Admin's direct job (above) may change them.
      await this.dependencies.chatRules?.begin(jobId, own.path, { protect: true, ...(policy.accountId ? { accountId: policy.accountId } : {}) });
      const protectedTools: AgentToolPolicy = { ...tools, chatRulesProtected: true };
      // The admin/operator layer is the whole system: below the top layer it still mounts the workspace root.
      // Whitelisted users never get it.
      if (policy.principal.kind === 'admin') {
        return { ok: true, workspacePath: own.path, tools: withProjectDirs({ ...protectedTools, workspaceRootDir: await realpath(await this.dependencies.workspace.current()) },
          await this.projectDirs(policy, level)) };
      }
      // Linked group folders are read-only mounts: given only with chat_folder.read ALLOW.
      const mayReadChatFolder = policy.permissions['chat_folder.read'] === 'ALLOW';
      const linkedReadDirs: string[] = [];
      if (mayReadChatFolder) {
        for (const linked of policy.linkedChats) {
          linkedReadDirs.push((await this.dependencies.folders.resolve(policy.accountId, linked.chatType, linked.chatId, 'system:agent-job')).path);
        }
      }
      const projectDirs = await this.projectDirs(policy, level);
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
