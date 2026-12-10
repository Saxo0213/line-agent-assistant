import { AgentPermissionError, AgentScheduleError, McpDomainError } from '@line-agent/database';
import type { IpcRequest, IpcResult } from '@line-agent/contracts';
import { diagnosticFailure } from '@line-agent/contracts';
import { AgentApprovalBrokerError } from '../../services/agent-approval-broker.js';
import { ChatFolderError } from '../../services/chat-folders.js';
import { ProjectFolderUiError } from '../../services/project-folder-service.js';
import { ChatResourceUnsupportedError, ChatResourceNoHomeChatError } from '../../services/chat-resources.js';
import { InvalidWorkspaceError } from '../../services/workspace-authority.js';
import { LocalMcpConfigError } from '../../services/mcp-local-clients.js';
import type { OperationalAudit } from '../../services/operational-audit.js';

/** The values that the outermost catch block of the IPC dispatch function reads. The caller reads them at the catch site. */
export interface DispatchErrorContext {
  requestId: string;
  requestType: IpcRequest['type'];
  signal: AbortSignal | undefined;
  audit: OperationalAudit | undefined;
  failure: (requestId: string, code: string, message: string, retryable?: boolean) => IpcResult;
}

/** Map an error that the IPC dispatch function caught to an IPC failure result. An unknown error goes to the audit log. */
export function mapDispatchError(error: unknown, context: DispatchErrorContext): IpcResult {
  const { requestId, requestType, signal, audit, failure } = context;
  if (error instanceof AgentPermissionError) return failure(requestId, error.code, error.message);
  if (error instanceof AgentApprovalBrokerError) {
    return failure(requestId, error.code, error.code === 'APPROVAL_NOT_PENDING' ? '這項核可已結束或不存在。' : '這個命令太長，無法記住，只能允許一次或拒絕。');
  }
  if (error instanceof ChatFolderError) return failure(requestId, error.code, error.message);
  if (error instanceof ProjectFolderUiError) return failure(requestId, error.code, error.message);
  if (error instanceof ChatResourceUnsupportedError || error instanceof ChatResourceNoHomeChatError) return failure(requestId, error.code, error.message);
  if (error instanceof AgentScheduleError) {
    return failure(requestId, error.code, error.code === 'SCHEDULE_NOT_FOUND' ? '找不到這個排程。'
      : error.code === 'SCHEDULE_LIMIT' ? '啟用中的排程最多 50 個。'
      : error.code === 'SCHEDULE_RESIDENT_LIMIT' ? '啟用中的常駐排程最多 5 個。'
      : error.code === 'SCHEDULE_INVALID_TARGET' ? '找不到指定的聊天室，或這個聊天室不能使用。'
      : error.code === 'SCHEDULE_INVALID' ? error.message : '這個排程沒有未來的觸發時間。');
  }
  if (error instanceof InvalidWorkspaceError) return failure(requestId, error.code, error.message);
  if (error instanceof McpDomainError) return failure(requestId, error.code, error.message);
  if (error instanceof LocalMcpConfigError) return failure(requestId, error.code, error.message);
  if (signal?.aborted && (error === signal.reason || (error instanceof Error && error.name === 'AbortError')))
    return failure(requestId, 'CANCELLED', 'Chat resource request cancelled');
  audit?.failure({ ...diagnosticFailure('ipc', 'execute', error), ipcAction: requestType }, { requestId, initiator: 'user' });
  return failure(requestId, 'SERVICE_ERROR', 'The operation failed. See System Errors for diagnostic details.', true);
}
