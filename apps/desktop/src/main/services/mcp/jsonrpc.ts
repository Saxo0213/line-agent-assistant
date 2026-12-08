import { McpDomainError } from '@line-agent/database';
import type { DiagnosticIdentity, SafeDiagnostic } from '@line-agent/contracts';

const SUPPORTED_MCP_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
export function negotiateMcpProtocol(requested: unknown): string {
  return typeof requested === 'string' && (SUPPORTED_MCP_PROTOCOLS as readonly string[]).includes(requested)
    ? requested
    : SUPPORTED_MCP_PROTOCOLS[0];
}

export type JsonRpcId = string | number | null;
export type JsonRpcHttpResponse = { httpStatus: number; body: Record<string, unknown> };

export type JsonRpcEnvelope =
  | { ok: true; id: JsonRpcId; method: string; params: unknown }
  | { ok: false; response: JsonRpcHttpResponse };

/** Checks the JSON-RPC 2.0 envelope. Failure responses are the HTTP 400 answers of the endpoints. */
export function parseJsonRpcEnvelope(rawPayload: unknown): JsonRpcEnvelope {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    return {
      ok: false,
      response: {
        httpStatus: 400,
        body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' } },
      },
    };
  }
  const rpc = rawPayload as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  const id: JsonRpcId = typeof rpc.id === 'string' || typeof rpc.id === 'number' || rpc.id === null ? rpc.id : null;
  if (rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
    return {
      ok: false,
      response: {
        httpStatus: 400,
        body: { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 envelope.' } },
      },
    };
  }
  return { ok: true, id, method: rpc.method, params: rpc.params };
}

export function mapErrorToJsonRpc(
  id: JsonRpcId,
  error: unknown,
  onDiagnostic: ((diagnostic: SafeDiagnostic, identity?: DiagnosticIdentity) => void) | undefined,
  identity?: DiagnosticIdentity,
): JsonRpcHttpResponse {
  if (error instanceof McpDomainError) {
    if (error.code === 'AUTH_INVALID' || error.code === 'REVOKED' || error.code === 'EXPIRED') {
      return {
        httpStatus: 401,
        body: {
          jsonrpc: '2.0',
          id,
          error: { code: -32001, message: error.message, data: { code: error.code } },
        },
      };
    }
    if (error.code === 'SCOPE_DENIED' || error.code === 'PERMISSION_DENIED' || error.code === 'APPROVAL_REQUIRED') {
      return {
        httpStatus: 403,
        body: {
          jsonrpc: '2.0',
          id,
          error: { code: -32003, message: error.message, data: { code: error.code } },
        },
      };
    }
    if (error.code === 'CONTROL_CHANGED') {
      return {
        httpStatus: 409,
        body: {
          jsonrpc: '2.0',
          id,
          error: { code: -32009, message: 'Account control changed during the request; the client may retry.', data: { code: error.code } },
        },
      };
    }
    if (error.code === 'RATE_LIMITED') {
      return {
        httpStatus: 429,
        body: {
          jsonrpc: '2.0',
          id,
          error: { code: -32005, message: error.message, data: { code: error.code } },
        },
      };
    }
    if (error.code === 'INVALID_INPUT' || error.code === 'MCP_INVALID_ACCOUNT_SCOPE') {
      return {
        httpStatus: 400,
        body: {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: error.message, data: { code: error.code } },
        },
      };
    }
  }
  try { onDiagnostic?.({ operation: 'mcp', stage: 'execute', category: 'unknown', recovery: 'retry', outcome: 'failed' }, identity); }
  catch { /* Diagnostics cannot affect the response or disclose the exception. */ }
  return {
    httpStatus: 500,
    body: {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: 'Internal MCP server error.',
      },
    },
  };
}
