import type { IpcRequest, IpcResult } from '@line-agent/contracts';
import { AgentExtensionsServiceError } from '../../services/agent-extensions-service.js';
import type { AgentExtensionsService } from '../../services/agent-extensions-service.js';
import type { AgentService } from '../../services/agent-service.js';

const AGENT_CONFIG_REQUEST_TYPE_LIST = [
  'getAgentExtensions', 'saveAgentMcpServer', 'deleteAgentMcpServer', 'setAgentMcpServerEnabled', 'confirmAgentMcpServer',
  'setAgentExtensionTools', 'listAgentMcpImportCandidates', 'importAgentMcpServers',
  'listAgentMcpServerChats', 'setAgentMcpServerChats', 'loginAgentMcpServer',
] as const;

/** The actor that the audit rows of a chat binding change carry when the operator changes it in the UI. */
const OPERATOR_ACTOR = 'operator';

/** The request types that the agent config handler serves. */
export const AGENT_CONFIG_REQUEST_TYPES: ReadonlySet<string> = new Set<string>(AGENT_CONFIG_REQUEST_TYPE_LIST);

export type AgentConfigRequest = Extract<IpcRequest, { type: typeof AGENT_CONFIG_REQUEST_TYPE_LIST[number] }>;

export function isAgentConfigRequest(request: IpcRequest): request is AgentConfigRequest {
  return AGENT_CONFIG_REQUEST_TYPES.has(request.type);
}

/** The values that the agent config handler reads. */
export interface AgentConfigDispatchDeps {
  agentExtensions: Pick<AgentExtensionsService, 'state' | 'save' | 'delete' | 'setEnabled' | 'confirm' | 'setTools' | 'listImportCandidates' | 'importSelected' | 'listChats' | 'replaceChats' | 'login'>;
  /** A getter: the service is set after the facade is built. */
  agentService: () => Pick<AgentService, 'noteAgentPolicyChanged'>;
  failure: (requestId: string, code: string, message: string) => IpcResult;
}

/** Serve one agent config request. An error goes to the caller, which maps it. */
export async function handleAgentConfigRequest(request: AgentConfigRequest, deps: AgentConfigDispatchDeps): Promise<IpcResult> {
  const { agentExtensions, agentService, failure } = deps;
  const requestId = request.requestId;
  if (request.type === 'getAgentExtensions') {
    return { type: request.type, requestId, ok: true, extensions: await agentExtensions.state() };
  }
  if (request.type === 'saveAgentMcpServer' || request.type === 'deleteAgentMcpServer' || request.type === 'setAgentMcpServerEnabled' || request.type === 'confirmAgentMcpServer'
    || request.type === 'setAgentExtensionTools' || request.type === 'listAgentMcpImportCandidates' || request.type === 'importAgentMcpServers'
    || request.type === 'listAgentMcpServerChats' || request.type === 'setAgentMcpServerChats' || request.type === 'loginAgentMcpServer') {
    try {
      // The login returns when the browser flow ends (at most 5 minutes). A success enables a server that waited for confirmation, so the policy changed.
      if (request.type === 'loginAgentMcpServer') {
        const login = await agentExtensions.login(request.serverId);
        if (login.outcome === 'success') agentService().noteAgentPolicyChanged();
        return { type: request.type, requestId, ok: true, login };
      }
      if (request.type === 'listAgentMcpServerChats') return { type: request.type, requestId, ok: true, chats: await agentExtensions.listChats(request.serverId) };
      if (request.type === 'setAgentMcpServerChats') {
        const chats = await agentExtensions.replaceChats(request.serverId, request.chats, OPERATOR_ACTOR);
        agentService().noteAgentPolicyChanged();
        return { type: request.type, requestId, ok: true, chats };
      }
      if (request.type === 'saveAgentMcpServer') { const server = await agentExtensions.save(request.server); agentService().noteAgentPolicyChanged(); return { type: request.type, requestId, ok: true, server }; }
      if (request.type === 'deleteAgentMcpServer') { await agentExtensions.delete(request.serverId); agentService().noteAgentPolicyChanged(); return { type: request.type, requestId, ok: true }; }
      if (request.type === 'setAgentMcpServerEnabled') { const server = await agentExtensions.setEnabled(request.serverId, request.enabled); agentService().noteAgentPolicyChanged(); return { type: request.type, requestId, ok: true, server }; }
      if (request.type === 'confirmAgentMcpServer') { const server = await agentExtensions.confirm(request.serverId, OPERATOR_ACTOR); agentService().noteAgentPolicyChanged(); return { type: request.type, requestId, ok: true, server }; }
      if (request.type === 'setAgentExtensionTools') { const tools = await agentExtensions.setTools(request.tools); agentService().noteAgentPolicyChanged(); return { type: request.type, requestId, ok: true, tools }; }
      if (request.type === 'listAgentMcpImportCandidates') return { type: request.type, requestId, ok: true, listing: await agentExtensions.listImportCandidates() };
      const result = await agentExtensions.importSelected(request.items);
      agentService().noteAgentPolicyChanged();
      return { type: request.type, requestId, ok: true, result };
    } catch (error) {
      if (error instanceof AgentExtensionsServiceError) return failure(requestId, `AGENT_EXTENSION_${error.code}`, error.message);
      throw error;
    }
  }
  // The guard makes this line unreachable.
  throw new Error('Unreachable: unknown agent config request type');
}
