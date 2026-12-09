import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { buildChildEnvironment } from '../child-environment.js';
import { redactSensitive } from '../redact.js';
import {
  ACP_AUTH_REQUIRED_RPC_CODE,
  AcpError,
  JsonRpcConnection,
  JsonRpcHandlerError,
  JSONRPC_METHOD_NOT_FOUND,
  type JsonRpcErrorObject,
} from './jsonrpc.js';
import {
  ACP_PROTOCOL_VERSION,
  type AcpAgentInfo,
  type AcpContentBlock,
  type AcpHttpMcpServer,
  type AcpInitializeResult,
  type AcpPermissionDecision,
  type AcpPermissionOption,
  type AcpPermissionRequest,
  type AcpSessionUpdate,
  type AcpStopReason,
} from './protocol.js';

const STDERR_LIMIT = 8192;
const CANCEL_KILL_MS = 5000;
const CLOSE_WAIT_MS = 3000;

export interface AcpStartOptions {
  command: string;
  args: string[];
  cwd: string;
  /** Extra variables for the child. They are added to the filtered parent environment. */
  env?: Record<string, string>;
  /** Source of the parent environment. Default: process.env. */
  parentEnv?: NodeJS.ProcessEnv;
  /** Called once when the child process has exited, for any reason (also an exit during idle time and after close). */
  onExit?: (error: AcpError) => void;
}

export interface AcpOpenSessionOptions {
  cwd: string;
  mcpServers: AcpHttpMcpServer[];
  resumeSessionId?: string;
  /** Agent-specific `_meta` of session/new and session/load (AGY: `antigravity.systemPrompt.append`). */
  meta?: Record<string, unknown>;
}

export interface AcpPromptOptions {
  text: string;
  images?: Array<{ data: string; mimeType: string }>;
  /** Turn timeout in ms. On timeout the client cancels the turn and throws ACP_TURN_TIMEOUT. */
  timeoutMs?: number;
  /** Called for each `agent_message_chunk` text, in order. The text is also joined into the result. */
  onText?: (text: string) => void;
  onUpdate?: (update: AcpSessionUpdate) => void;
  onPermission?: (request: AcpPermissionRequest) => Promise<AcpPermissionDecision>;
}

export interface AcpPromptResult {
  stopReason: AcpStopReason | string;
  text: string;
}

interface ActivePrompt {
  text: string;
  onText?: ((text: string) => void) | undefined;
  onUpdate?: ((update: AcpSessionUpdate) => void) | undefined;
  onPermission?: ((request: AcpPermissionRequest) => Promise<AcpPermissionDecision>) | undefined;
  timedOut: boolean;
  cancelled: boolean;
  killTimer?: NodeJS.Timeout;
  cancelPermissions: Set<() => void>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

export class AcpClient {
  private child?: ChildProcessWithoutNullStreams;
  private connection?: JsonRpcConnection;
  private stderrTail = '';
  private exited = false;
  private exitError?: AcpError;
  private sessionId?: string;
  private agentInfo?: AcpAgentInfo;
  private active?: ActivePrompt | undefined;
  private readonly secrets = new Set<string>();
  private readonly exitWaiters: Array<() => void> = [];
  private exitCallback?: ((error: AcpError) => void) | undefined;
  private treeKilled = false;

  /** True after the child process has exited. */
  get hasExited(): boolean {
    return this.exited;
  }

  get currentSessionId(): string | undefined {
    return this.sessionId;
  }

  /** Last bytes of the child stderr. Secrets and token-like strings are removed. */
  getStderr(): string {
    return this.sanitize(this.stderrTail);
  }

  async start(options: AcpStartOptions): Promise<void> {
    if (this.child) throw new AcpError('ACP_SPAWN_FAILED', 'The ACP client is already started');
    const base = buildChildEnvironment(options.parentEnv ?? process.env).env;
    const env: NodeJS.ProcessEnv = { ...base, ...(options.env ?? {}) };
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(options.command, options.args, {
        cwd: options.cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      throw new AcpError('ACP_SPAWN_FAILED', this.sanitize(error instanceof Error ? error.message : String(error)));
    }
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', (error) => reject(new AcpError('ACP_SPAWN_FAILED', this.sanitize(error.message))));
    });
    this.child = child;
    this.exitCallback = options.onExit;
    const connection = new JsonRpcConnection((line) => this.writeLine(line), {
      onRequest: (method, params) => this.onAgentRequest(method, params),
      onNotification: (method, params) => this.onAgentNotification(method, params),
      mapError: (method, error) => this.mapRpcError(method, error),
    });
    this.connection = connection;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => connection.feed(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_LIMIT);
    });
    child.stdin.on('error', () => undefined);
    child.on('error', () => undefined);
    child.once('close', (code, signal) => this.onExit(code, signal));
  }

  async initialize(): Promise<AcpAgentInfo> {
    const result = await this.conn().request<AcpInitializeResult>('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'linejs', title: 'LINEJS', version: '1' },
    });
    const body = asRecord(result);
    if (body.protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw new AcpError('ACP_PROTOCOL_ERROR', `Agent protocol version ${String(body.protocolVersion)} is not supported`);
    }
    const info = asRecord(body.agentInfo);
    const capabilities = asRecord(body.agentCapabilities);
    const prompt = asRecord(capabilities.promptCapabilities);
    const agent: AcpAgentInfo = {
      name: typeof info.name === 'string' ? info.name : undefined,
      title: typeof info.title === 'string' ? info.title : undefined,
      version: typeof info.version === 'string' ? info.version : undefined,
      loadSession: capabilities.loadSession === true,
      imageSupported: prompt.image === true,
      authMethods: Array.isArray(body.authMethods) ? (body.authMethods as AcpAgentInfo['authMethods']) : [],
    };
    this.agentInfo = agent;
    return agent;
  }

  async openSession(options: AcpOpenSessionOptions): Promise<{ sessionId: string; loaded: boolean }> {
    for (const server of options.mcpServers) {
      for (const header of server.headers) this.addSecret(header.value);
    }
    const params = { cwd: options.cwd, mcpServers: options.mcpServers, ...(options.meta ? { _meta: options.meta } : {}) };
    if (options.resumeSessionId && this.agentInfo?.loadSession === true) {
      try {
        await this.conn().request('session/load', { sessionId: options.resumeSessionId, ...params });
        this.sessionId = options.resumeSessionId;
        return { sessionId: options.resumeSessionId, loaded: true };
      } catch (error) {
        if (error instanceof AcpError && (error.baseCode === 'ACP_AUTH_REQUIRED' || error.baseCode === 'ACP_PROCESS_EXITED')) throw error;
      }
    }
    const created = asRecord(await this.conn().request('session/new', params));
    if (typeof created.sessionId !== 'string' || created.sessionId === '') {
      throw new AcpError('ACP_PROTOCOL_ERROR', 'session/new returned no sessionId');
    }
    this.sessionId = created.sessionId;
    return { sessionId: created.sessionId, loaded: false };
  }

  async prompt(options: AcpPromptOptions): Promise<AcpPromptResult> {
    const sessionId = this.sessionId;
    if (!sessionId) throw new AcpError('ACP_PROTOCOL_ERROR', 'No open session');
    if (this.active) throw new AcpError('ACP_PROTOCOL_ERROR', 'A prompt is already running');
    const blocks: AcpContentBlock[] = [{ type: 'text', text: options.text }];
    if (options.images && options.images.length > 0 && this.agentInfo?.imageSupported === true) {
      for (const image of options.images) blocks.push({ type: 'image', data: image.data, mimeType: image.mimeType });
    }
    const active: ActivePrompt = {
      text: '',
      onText: options.onText,
      onUpdate: options.onUpdate,
      onPermission: options.onPermission,
      timedOut: false,
      cancelled: false,
      cancelPermissions: new Set(),
    };
    this.active = active;
    let timer: NodeJS.Timeout | undefined;
    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        active.timedOut = true;
        this.cancel();
      }, options.timeoutMs);
    }
    try {
      const result = asRecord(await this.conn().request('session/prompt', { sessionId, prompt: blocks }));
      const stopReason = typeof result.stopReason === 'string' ? result.stopReason : 'end_turn';
      if (active.timedOut) throw new AcpError('ACP_TURN_TIMEOUT', 'The turn timed out');
      if (active.cancelled || stopReason === 'cancelled') throw new AcpError('ACP_CANCELLED', 'The turn was cancelled');
      return { stopReason, text: active.text };
    } catch (error) {
      if (active.timedOut) throw new AcpError('ACP_TURN_TIMEOUT', 'The turn timed out');
      if (active.cancelled && error instanceof AcpError && error.baseCode === 'ACP_PROCESS_EXITED') {
        throw new AcpError('ACP_CANCELLED', 'The turn was cancelled');
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      if (active.killTimer) clearTimeout(active.killTimer);
      this.active = undefined;
    }
  }

  /** Send session/cancel. The child is killed when the prompt does not end within 5 seconds. */
  cancel(): void {
    const active = this.active;
    if (!active || this.exited) return;
    if (!active.cancelled) {
      active.cancelled = true;
      for (const cancelPermission of [...active.cancelPermissions]) cancelPermission();
      if (this.sessionId) {
        try {
          this.conn().notify('session/cancel', { sessionId: this.sessionId });
        } catch {
          // The child is gone. The exit handler reports it.
        }
      }
      active.killTimer = setTimeout(() => this.killChild(), CANCEL_KILL_MS);
    }
  }

  async close(): Promise<void> {
    const child = this.child;
    if (!child) return;
    const closed = new AcpError('ACP_PROCESS_EXITED', 'The ACP client was closed');
    this.exitError ??= closed;
    this.connection?.rejectAll(closed);
    if (this.exited) return;
    const done = new Promise<void>((resolve) => {
      this.exitWaiters.push(resolve);
      setTimeout(resolve, CLOSE_WAIT_MS).unref();
    });
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    this.killChild();
    await done;
  }

  // ---- internals ----

  private conn(): JsonRpcConnection {
    if (!this.connection) throw new AcpError('ACP_SPAWN_FAILED', 'The ACP client is not started');
    if (this.exited) throw this.exitError ?? new AcpError('ACP_PROCESS_EXITED', 'The agent process exited');
    return this.connection;
  }

  private writeLine(line: string): void {
    const child = this.child;
    if (!child || this.exited || !child.stdin.writable) {
      throw this.exitError ?? new AcpError('ACP_PROCESS_EXITED', 'The agent process is not running');
    }
    child.stdin.write(`${line}\n`);
  }

  private killChild(): void {
    const child = this.child;
    if (!child) return;
    if (process.platform === 'win32' && child.pid !== undefined && !this.exited) {
      this.killTree(child);
      return;
    }
    try {
      child.kill();
    } catch {
      // ignore
    }
  }

  /** Kill the process tree of the child that this client started (win32 only). It runs once. */
  private killTree(child: ChildProcessWithoutNullStreams): void {
    if (process.platform !== 'win32' || child.pid === undefined || this.treeKilled) return;
    this.treeKilled = true;
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => undefined);
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.exited = true;
    const detail = signal ? `signal ${signal}` : `code ${String(code)}`;
    const error = this.exitError ?? new AcpError('ACP_PROCESS_EXITED', `The agent process exited (${detail})`);
    this.exitError = error;
    this.connection?.rejectAll(error);
    for (const waiter of this.exitWaiters.splice(0)) waiter();
    const callback = this.exitCallback;
    this.exitCallback = undefined;
    try {
      callback?.(error);
    } catch {
      // A failing callback must not break the exit handling.
    }
  }

  private addSecret(value: string): void {
    if (value.length >= 4) {
      this.secrets.add(value);
      const bearer = /^Bearer\s+(.+)$/i.exec(value);
      const token = bearer?.[1];
      if (token !== undefined && token.length >= 4) this.secrets.add(token);
    }
  }

  private sanitize(text: string): string {
    let out = text;
    for (const secret of this.secrets) out = out.split(secret).join('[redacted]');
    return redactSensitive(out);
  }

  private mapRpcError(method: string, error: JsonRpcErrorObject): AcpError {
    const code = typeof error.code === 'number' ? error.code : undefined;
    const message = this.sanitize(typeof error.message === 'string' ? error.message : 'ACP error');
    const dataText = (() => {
      try {
        return JSON.stringify(error.data ?? '');
      } catch {
        return '';
      }
    })();
    if (code === ACP_AUTH_REQUIRED_RPC_CODE || /auth_required/i.test(message) || /auth_required/i.test(dataText)) {
      return new AcpError('ACP_AUTH_REQUIRED', message, code);
    }
    return new AcpError('ACP_PROTOCOL_ERROR', `${method}: ${message}`, code);
  }

  private onAgentNotification(method: string, params: unknown): void {
    if (method !== 'session/update') return;
    const active = this.active;
    if (!active) return; // history replay of session/load is not part of a turn
    const body = asRecord(params);
    if (this.sessionId && body.sessionId !== this.sessionId) return;
    const update = asRecord(body.update) as AcpSessionUpdate;
    if (typeof update.sessionUpdate !== 'string') return;
    if (update.sessionUpdate === 'agent_message_chunk') {
      const content = asRecord(update.content);
      if (content.type === 'text' && typeof content.text === 'string') {
        active.text += content.text;
        try {
          active.onText?.(content.text);
        } catch {
          // A failing callback must not break the protocol loop.
        }
      }
      return;
    }
    try {
      active.onUpdate?.(update);
    } catch {
      // A failing callback must not break the protocol loop.
    }
  }

  private async onAgentRequest(method: string, params: unknown): Promise<unknown> {
    if (method !== 'session/request_permission') {
      throw new JsonRpcHandlerError(JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
    const body = asRecord(params);
    const toolCall = asRecord(body.toolCall);
    const options = Array.isArray(body.options) ? (body.options as AcpPermissionOption[]) : [];
    const active = this.active;
    const cancelled = { outcome: { outcome: 'cancelled' } };
    if (!active || active.cancelled || !active.onPermission) return cancelled;
    const request: AcpPermissionRequest = {
      toolCallId: typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : '',
      title: typeof toolCall.title === 'string' ? toolCall.title : '',
      kind: typeof toolCall.kind === 'string' ? toolCall.kind : 'other',
      options,
      name: typeof toolCall.name === 'string' ? toolCall.name : undefined,
      rawInput: toolCall.rawInput,
    };
    let release: () => void = () => undefined;
    const cancelSignal = new Promise<AcpPermissionDecision>((resolve) => {
      release = () => resolve('cancelled');
      active.cancelPermissions.add(release);
    });
    try {
      const decision = await Promise.race([active.onPermission(request), cancelSignal]);
      if (decision === 'cancelled' || active.cancelled) return cancelled;
      if (!options.some((option) => option.optionId === decision)) return cancelled;
      return { outcome: { outcome: 'selected', optionId: decision } };
    } catch {
      return cancelled;
    } finally {
      active.cancelPermissions.delete(release);
    }
  }
}
