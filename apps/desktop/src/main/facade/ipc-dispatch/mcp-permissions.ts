import { realpath } from 'node:fs/promises';
import type { AgentPermissionRepository, FriendWhitelistRepository, MessageRepository } from '@line-agent/database';
import { AGENT_PERMISSIONS } from '@line-agent/contracts';
import type { IpcEvent, IpcRequest, IpcResult } from '@line-agent/contracts';
import type { McpService } from '../../services/mcp-service.js';
import type { McpHttpServer } from '../../services/mcp-http-server.js';
import type { McpLocalClients, LocalClientKind } from '../../services/mcp-local-clients.js';
import type { ChatFolderService } from '../../services/chat-folders.js';
import type { WorkspaceAuthority } from '../../services/workspace-authority.js';
import type { AgentApprovalBroker } from '../../services/agent-approval-broker.js';

const MCP_PERMISSIONS_REQUEST_TYPE_LIST = [
  'mcpGetStatus', 'mcpLocalClientStatus', 'mcpLocalClientConnect', 'mcpLocalClientDisconnect', 'mcpCallInternalTool',
  'getAgentPermissions', 'revokeAgentWhitelistUser', 'getAgentPermissionDefaults', 'setAgentPermissionDefault',
  'getAgentExecutionPolicy', 'setAgentExecutionPolicy', 'decideAgentApproval', 'listPendingAgentApprovals',
  'listAgentToolAllowlist', 'removeAgentToolAllowlistEntry', 'clearAgentToolAllowlist',
  'setAgentPermission', 'setAgentGroupAdmin',
] as const;

/** The request types that the MCP and permissions handler serves. */
export const MCP_PERMISSIONS_REQUEST_TYPES: ReadonlySet<string> = new Set<string>(MCP_PERMISSIONS_REQUEST_TYPE_LIST);

export type McpPermissionsRequest = Extract<IpcRequest, { type: typeof MCP_PERMISSIONS_REQUEST_TYPE_LIST[number] }>;

export function isMcpPermissionsRequest(request: IpcRequest): request is McpPermissionsRequest {
  return MCP_PERMISSIONS_REQUEST_TYPES.has(request.type);
}

/** The values that the MCP and permissions handler reads. */
export interface McpPermissionsDispatchDeps {
  /** A getter: the service is set after the facade is built. */
  mcpService: () => Pick<McpService, 'getStatus' | 'callInternalTool'>;
  /** A getter: the server is set after the facade is built. */
  mcpHttpServer: () => Pick<McpHttpServer, 'status'>;
  /** A getter: the service is set after the facade is built. */
  mcpLocalClients: () => Pick<McpLocalClients, 'status' | 'connect' | 'disconnect'>;
  permissionRepository: Pick<AgentPermissionRepository, 'getState' | 'getGlobalDefaults' | 'setGlobalDefault' | 'getExecutionPolicy' | 'setExecutionPolicy'
    | 'listToolAllowlist' | 'removeToolAllowlistEntry' | 'clearToolAllowlist' | 'setPermission' | 'setGroupAdmin'>;
  workspace: Pick<WorkspaceAuthority, 'current'>;
  chatFolders: Pick<ChatFolderService, 'inspect'>;
  friendWhitelist: Pick<FriendWhitelistRepository, 'revokeAll'>;
  approvalBroker: Pick<AgentApprovalBroker, 'decide' | 'listPending'>;
  messages: Pick<MessageRepository, 'listConversationMembers'>;
  publishExecutionPolicyChanged: () => void;
  /** The facade options object. The member is called as a method of this object, as before. */
  options: { publish?: (event: IpcEvent) => void };
  failure: (requestId: string, code: string, message: string) => IpcResult;
}

/** Serve one MCP or permissions request. An error goes to the caller, which maps it. */
export async function handleMcpPermissionsRequest(request: McpPermissionsRequest, deps: McpPermissionsDispatchDeps): Promise<IpcResult> {
  const { mcpService, mcpHttpServer, mcpLocalClients, permissionRepository, workspace, chatFolders, friendWhitelist, approvalBroker, messages,
    publishExecutionPolicyChanged, options, failure } = deps;
  const requestId = request.requestId;
  if (request.type === 'mcpGetStatus') {
    return { type: request.type, requestId, ok: true, status: await mcpService().getStatus(mcpHttpServer().status()) };
  }
  if (request.type === 'mcpLocalClientStatus') {
    return { type: request.type, requestId, ok: true, clients: await mcpLocalClients().status() };
  }
  if (request.type === 'mcpLocalClientConnect') {
    const status = await mcpLocalClients().connect(request.client as LocalClientKind);
    return { type: request.type, requestId, ok: true, status };
  }
  if (request.type === 'mcpLocalClientDisconnect') {
    await mcpLocalClients().disconnect(request.client as LocalClientKind);
    return { type: request.type, requestId, ok: true };
  }
  if (request.type === 'mcpCallInternalTool') {
    const result = await mcpService().callInternalTool(request.tool, {
      sourceType: 'ui',
      requestId: request.requestId,
    });
    return { type: request.type, requestId, ok: true, result };
  }
  if (request.type === 'getAgentPermissions') {
    const state = await permissionRepository.getState(request.accountId);
    let workspaceRoot: string | null = null;
    try { workspaceRoot = await realpath(await workspace.current()); } catch { workspaceRoot = null; }
    const folders = [];
    for (const folder of state.folders) {
      const usage = await chatFolders.inspect(folder);
      folders.push({ folderId: folder.folderId, chatType: folder.chatType, chatId: folder.chatId, title: folder.title,
        fileCount: usage.fileCount, bytes: usage.bytes });
    }
    return { type: request.type, requestId, ok: true, view: {
      catalog: AGENT_PERMISSIONS.map((entry) => ({ ...entry })),
      defaults: state.defaults,
      subjects: state.subjects,
      rules: state.rules, links: state.links, folders, eligibleChats: state.eligibleChats, workspaceRoot,
      groupAdmins: state.groupAdmins } };
  }
  if (request.type === 'revokeAgentWhitelistUser') {
    const state = await permissionRepository.getState(request.accountId);
    if (!state.subjects.some((subject) => subject.mid === request.targetMid)) {
      return failure(requestId, 'INVALID_CHAT', '此使用者已沒有有效的 Agent 白名單資格。');
    }
    const revoked = await friendWhitelist.revokeAll(request.accountId, request.targetMid, 'operator');
    return { type: request.type, requestId, ok: true, revoked };
  }
  if (request.type === 'getAgentPermissionDefaults') {
    return { type: request.type, requestId, ok: true, defaults: await permissionRepository.getGlobalDefaults() };
  }
  if (request.type === 'setAgentPermissionDefault') {
    const { requestId: _requestId, type: _type, ...input } = request;
    const version = await permissionRepository.setGlobalDefault(input, 'operator');
    return { type: request.type, requestId, ok: true, version };
  }
  if (request.type === 'getAgentExecutionPolicy') {
    return { type: request.type, requestId, ok: true, policy: await permissionRepository.getExecutionPolicy() };
  }
  if (request.type === 'setAgentExecutionPolicy') {
    const { requestId: _requestId, type: _type, ...input } = request;
    const version = await permissionRepository.setExecutionPolicy(input, 'operator');
    publishExecutionPolicyChanged();
    return { type: request.type, requestId, ok: true, version };
  }
  if (request.type === 'decideAgentApproval') {
    // Main derives what is remembered from the pending record; the renderer only names the approval and decision.
    await approvalBroker.decide(request.approvalId, request.decision);
    return { type: request.type, requestId, ok: true };
  }
  if (request.type === 'listPendingAgentApprovals') {
    return { type: request.type, requestId, ok: true, approvals: approvalBroker.listPending() };
  }
  if (request.type === 'listAgentToolAllowlist') {
    return { type: request.type, requestId, ok: true, entries: await permissionRepository.listToolAllowlist() };
  }
  if (request.type === 'removeAgentToolAllowlistEntry') {
    await permissionRepository.removeToolAllowlistEntry(request.id, 'operator');
    return { type: request.type, requestId, ok: true };
  }
  if (request.type === 'clearAgentToolAllowlist') {
    await permissionRepository.clearToolAllowlist('operator');
    return { type: request.type, requestId, ok: true };
  }
  if (request.type === 'setAgentPermission') {
    // Local operator UI only: this IPC surface is never reachable from LINE or an MCP principal.
    const { requestId: _requestId, type: _type, ...input } = request;
    return { type: request.type, requestId, ok: true, version: await permissionRepository.setPermission(input, 'operator') };
  }
  if (request.type === 'setAgentGroupAdmin') {
    // Local operator UI only. The write needs an active whitelist grant of the member in this chat (checked in the repository).
    const { requestId: _requestId, type: _type, ...input } = request;
    if (input.enabled) {
      // Naming a group admin needs a current member of this group. Turning it off never needs the check, so a stale row can be removed.
      const members = await messages.listConversationMembers({ accountId: input.accountId, chatType: input.chatType, chatId: input.chatId });
      if (!members.some((member) => member.mid === input.mid)) return failure(requestId, 'GROUP_ADMIN_NOT_MEMBER', '這個使用者不是此群組的成員。');
    }
    const version = await permissionRepository.setGroupAdmin(input, 'operator');
    options.publish?.({ type: 'agentPermissionsChanged' });
    return { type: request.type, requestId, ok: true, version };
  }
  // The guard makes this line unreachable.
  throw new Error('Unreachable: unknown MCP or permissions request type');
}
