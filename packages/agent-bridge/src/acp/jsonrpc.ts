import type { AcpErrorCode } from './protocol.js';

/** Typed error of the ACP client. `code` is the value for `error_code`; it can carry a `:<jsonrpc code>` suffix. */
export class AcpError extends Error {
  readonly code: string;
  readonly baseCode: AcpErrorCode;
  readonly rpcCode?: number | undefined;
  constructor(baseCode: AcpErrorCode, message: string, rpcCode?: number) {
    super(message);
    this.name = 'AcpError';
    this.baseCode = baseCode;
    this.rpcCode = rpcCode;
    this.code = baseCode === 'ACP_PROTOCOL_ERROR' && rpcCode !== undefined ? `${baseCode}:${rpcCode}` : baseCode;
  }
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INTERNAL_ERROR = -32603;
export const ACP_AUTH_REQUIRED_RPC_CODE = -32000;

/** Error that an incoming-request handler can throw to send a specific JSON-RPC error. */
export class JsonRpcHandlerError extends Error {
  constructor(readonly rpcCode: number, message: string) {
    super(message);
  }
}

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export interface JsonRpcHandlers {
  /** Incoming request from the agent. The return value is the result. A throw becomes an error response. */
  onRequest: (method: string, params: unknown) => Promise<unknown>;
  onNotification: (method: string, params: unknown) => void;
  /** Maps a JSON-RPC error object of a response to the error that the caller gets. */
  mapError: (method: string, error: JsonRpcErrorObject) => Error;
}

/** JSON-RPC 2.0 over newline-delimited text. `write` receives one complete line without the line break. */
export class JsonRpcConnection {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private buffer = '';

  constructor(private readonly write: (line: string) => void, private readonly handlers: JsonRpcHandlers) {}

  get pendingCount(): number {
    return this.pending.size;
  }

  request<T = unknown>(method: string, params: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject });
      try {
        this.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params: unknown): void {
    this.write(JSON.stringify({ jsonrpc: '2.0', method, params }));
  }

  /** Feed raw stdout text. Complete lines are parsed. A partial line stays in the buffer. */
  feed(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      if (line.trim() !== '') this.handleLine(line);
      index = this.buffer.indexOf('\n');
    }
  }

  rejectAll(error: Error): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) entry.reject(error);
  }

  private handleLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
      message = parsed as Record<string, unknown>;
    } catch {
      return; // not JSON: ignore the line
    }
    const hasId = message.id !== undefined && message.id !== null;
    if (typeof message.method === 'string') {
      if (hasId) void this.handleIncomingRequest(message.id as number | string, message.method, message.params);
      else this.handlers.onNotification(message.method, message.params);
      return;
    }
    if (!hasId) return;
    const id = message.id as number;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    const error = message.error as JsonRpcErrorObject | undefined;
    if (error && typeof error === 'object') entry.reject(this.handlers.mapError(entry.method, error));
    else entry.resolve(message.result);
  }

  private async handleIncomingRequest(id: number | string, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.handlers.onRequest(method, params);
      this.safeWrite({ jsonrpc: '2.0', id, result: result ?? null });
    } catch (error) {
      const rpcCode = error instanceof JsonRpcHandlerError ? error.rpcCode : JSONRPC_INTERNAL_ERROR;
      const text = error instanceof JsonRpcHandlerError ? error.message : 'Internal error';
      this.safeWrite({ jsonrpc: '2.0', id, error: { code: rpcCode, message: text } });
    }
  }

  private safeWrite(message: unknown): void {
    try {
      this.write(JSON.stringify(message));
    } catch {
      // The child is gone. The exit handler reports it.
    }
  }
}
