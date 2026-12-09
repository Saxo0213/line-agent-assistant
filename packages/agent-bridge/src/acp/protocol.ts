/** Types of the ACP (Agent Client Protocol) messages that the client uses. Protocol version 1. */

export const ACP_PROTOCOL_VERSION = 1;

export type AcpErrorCode =
  | 'ACP_SPAWN_FAILED'
  | 'ACP_PROTOCOL_ERROR'
  | 'ACP_AUTH_REQUIRED'
  | 'ACP_TURN_TIMEOUT'
  | 'ACP_PROCESS_EXITED'
  | 'ACP_CANCELLED';

export type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';

export type AcpToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'switch_mode' | 'other';

export type AcpPermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: AcpPermissionOptionKind;
}

export interface AcpHttpMcpServer {
  type: 'http';
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface AcpAuthMethod {
  id?: string;
  name?: string;
  description?: string;
  [key: string]: unknown;
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentInfo?: { name?: string; title?: string; version?: string };
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
    mcpCapabilities?: { http?: boolean; sse?: boolean };
  };
  authMethods?: AcpAuthMethod[];
}

/** The `update` object of a `session/update` notification. */
export interface AcpSessionUpdate {
  sessionUpdate: string;
  content?: { type?: string; text?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface AcpPermissionRequest {
  toolCallId: string;
  title: string;
  kind: AcpToolKind | string;
  options: AcpPermissionOption[];
  /** Tool name of the agent (`toolCall.name`), when the agent sends it. AGY sends `call_mcp_tool` for an MCP call. */
  name?: string | undefined;
  /** Raw tool input (`toolCall.rawInput`), when the agent sends it. AGY puts `ServerName` and `ToolName` here for an MCP call. */
  rawInput?: unknown;
}

export type AcpPermissionDecision = string | 'cancelled';

export interface AcpAgentInfo {
  name?: string | undefined;
  title?: string | undefined;
  version?: string | undefined;
  loadSession: boolean;
  imageSupported: boolean;
  authMethods: AcpAuthMethod[];
}
