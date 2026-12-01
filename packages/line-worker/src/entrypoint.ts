import { LineWorkerCommandSchema, LineWorkerEventSchema, LOGIN_FAILURES,
  type LineWorkerCommand, type LineWorkerEvent, type WorkerErrorCode } from '@line-agent/contracts';
import { resolveLineTransport, type LinejsTransportKind } from '@line-agent/contracts';
import { createLinejsClientEngine } from './linejs-client-engine.js';
import { isChromeLtsmUnavailable } from './chrome-ltsm-error.js';
import { LineWorkerLoop, type LineTransport, type LineWorkerOptions } from './worker-loop.js';
import { createWindowsAttachmentBroker } from './windows-attachment-broker.js';
import { DIAGNOSTIC_OPERATIONS, diagnosticFailure, type SafeDiagnostic } from '@line-agent/contracts';
import { isLineServerRejection } from './line-server-error.js';
import { buildLoginFailureDetail, loginHttpStatus } from './login-failure-detail.js';
import { flushTrafficLogSync, startTrafficLog } from './traffic-log.js';

const COMMAND_TYPES: ReadonlySet<string> = new Set(LineWorkerCommandSchema.options.map((option) => option.shape.type.value));
const DIAGNOSTIC_OPERATION_SET: ReadonlySet<string> = new Set(DIAGNOSTIC_OPERATIONS);
/** Only a known command discriminator that is also a valid diagnostic operation; no other raw input value is read. */
function rejectedOperation(input: unknown): SafeDiagnostic['operation'] {
  const type = typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as { type?: unknown }).type : undefined;
  return typeof type === 'string' && COMMAND_TYPES.has(type) && DIAGNOSTIC_OPERATION_SET.has(type) ? type as SafeDiagnostic['operation'] : 'unknown';
}
function rejectedRequestId(input: unknown): string | undefined {
  const id = typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as { requestId?: unknown }).requestId : undefined;
  return typeof id === 'string' && id.length > 0 && id.length <= 128 ? id : undefined;
}

type Init = Extract<LineWorkerCommand, { type: 'init' }>;

const operationErrors: Partial<Record<LineWorkerCommand['type'], Readonly<{ code: WorkerErrorCode; message: string }>>> = {
  history: { code: 'HISTORY_READ_FAILED', message: 'LINE chat history could not be read.' },
  chatResourceRead: { code: 'CHAT_RESOURCE_READ_FAILED', message: 'LINE chat resources could not be read.' },
  refreshOwnProfile: { code: 'PROFILE_REFRESH_FAILED', message: 'The LINE profile could not be refreshed.' },
  sendText: { code: 'MESSAGE_SEND_FAILED', message: 'The LINE message could not be sent.' },
  manualSendText: { code: 'MESSAGE_SEND_FAILED', message: 'The LINE message could not be sent.' },
  sendMedia: { code: 'MESSAGE_SEND_FAILED', message: 'The LINE attachment could not be sent.' },
  unsendMessage: { code: 'MESSAGE_UNSEND_FAILED', message: 'The LINE message could not be unsent.' },
  reactMessage: { code: 'MESSAGE_REACTION_FAILED', message: 'The LINE reaction could not be applied.' },
  checkFriendRelation: { code: 'FRIEND_RELATION_CHECK_FAILED', message: 'The LINE friend relationship could not be checked.' },
  readContactRelation: { code: 'FRIEND_RELATION_CHECK_FAILED', message: 'The LINE contact relation could not be read.' },
  addFriendByMid: { code: 'FRIEND_ADD_FAILED', message: 'The LINE friend could not be added.' },
  addFriendByBasis: { code: 'FRIEND_ADD_FAILED', message: 'The LINE friend could not be added.' },
  generateOwnTicket: { code: 'WORKER_OPERATION_FAILED', message: 'The LINE add-friend ticket could not be generated.' },
  downloadAttachment: { code: 'ATTACHMENT_DOWNLOAD_OPERATION_FAILED', message: 'The LINE attachment could not be downloaded.' },
  setSecretState: { code: 'CREDENTIAL_RESTORE_FAILED', message: 'LINE credentials could not be restored.' },
  poll: { code: 'LINE_SYNC_FAILED', message: 'LINE updates could not be synchronized.' },
};

function operationError(command: LineWorkerCommand | undefined): Readonly<{ code: WorkerErrorCode; message: string }> {
  return command ? operationErrors[command.type] ?? { code: 'WORKER_OPERATION_FAILED', message: 'The LINE worker operation failed.' }
    : { code: 'INVALID_COMMAND', message: 'Worker command rejected' };
}

export interface WorkerPort {
  onMessage(handler: (value: unknown) => void): void;
  postMessage(value: LineWorkerEvent): void | Promise<void>;
}

export type WorkerHostOptions = Readonly<Pick<LineWorkerOptions, 'attachmentRoot' | 'attachmentRuntime' | 'minFreeBytes'> & {
  validateLease?: LineWorkerOptions['validateLease'];
}>;

export async function fetchWithTimeout(
  request: Request,
  timeoutMs: number,
  fetchImpl: (request: Request) => Promise<Response> = (input) => fetch(input),
): Promise<Response> {
  const controller = new AbortController();
  const abortFromRequest = () => controller.abort(request.signal.reason);
  if (request.signal.aborted) abortFromRequest();
  else request.signal.addEventListener('abort', abortFromRequest, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('LINE request timed out')), timeoutMs);
  let cleaned = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let outputController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearTimeout(timer);
    request.signal.removeEventListener('abort', abortFromRequest);
    controller.signal.removeEventListener('abort', abortBody);
  };
  const abortBody = () => {
    const reason = controller.signal.reason ?? new Error('LINE request aborted');
    try { outputController?.error(reason); } catch { /* already closed */ }
    if (reader) void reader.cancel(reason).then(() => reader?.releaseLock(), () => undefined);
    cleanup();
  };
  try {
    const response = await fetchImpl(new Request(request, { signal: controller.signal }));
    if (!response.body) { cleanup(); return response; }
    reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        outputController = streamController;
        controller.signal.addEventListener('abort', abortBody, { once: true });
        if (controller.signal.aborted) abortBody();
      },
      async pull(streamController) {
        try {
          const item = await reader!.read();
          if (item.done) { streamController.close(); cleanup(); }
          else streamController.enqueue(item.value);
        } catch (error) {
          try { streamController.error(error); } catch { /* already aborted */ }
          cleanup();
        }
      },
      async cancel(reason) {
        try { await reader?.cancel(reason); }
        finally { cleanup(); }
      },
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** The first init owns the process for its entire lifetime, including a failed bootstrap. */
export function runWorkerLoopOnPort(port: WorkerPort, factory: (init: Init) => Promise<LineTransport>,
  options: WorkerHostOptions = {}): void {
  let binding: Init | undefined;
  let reservedBinding: Init | undefined;
  let loop: LineWorkerLoop | undefined;
  let initializing = false;
  let initializationReady: Promise<void> | undefined;
  let resolveInitialization: (() => void) | undefined;
  let sendTail = Promise.resolve();
  let sendPending = 0;
  let pollPending = false;
  let reactionActive = false;
  // A LINE reaction is a state per message, so pending commands coalesce per message (insertion-ordered).
  const reactionPending = new Map<string, Extract<LineWorkerCommand, { type: 'reactMessage' }>>();
  const MAX_REACTION_PENDING = 16;
  const reactionKey = (command: Extract<LineWorkerCommand, { type: 'reactMessage' }>) =>
    `${command.chatType}\u0000${command.chatId}\u0000${command.messageId}`;
  let urgentFence = false;
  const urgentTasks = new Map<string, Promise<void>>();
  const capabilityPending = new Map<string, number>();
  const loginTasks = new Map<string, Promise<void>>();
  const MAX_SENDS_PER_WORKER = 64;
  const MAX_CAPABILITY_PENDING = 64;
  const workerIdentity = () => binding ? ({ accountId: binding.accountId, workerInstanceId: binding.workerInstanceId,
    controlEpoch: binding.controlEpoch,
    ...(binding.transportOwnerId === undefined ? {} : { transportOwnerId: binding.transportOwnerId }),
    ...(binding.transportGeneration === undefined ? {} : { transportGeneration: binding.transportGeneration }),
    ...(binding.writeGrantVersion === undefined ? {} : { writeGrantVersion: binding.writeGrantVersion }) }) : undefined;
  const capabilityKey = (command: LineWorkerCommand) => command.type === 'history'
    ? `history:${command.accountId}:${command.workerInstanceId}`
    : command.type === 'chatResourceRead' ? `chat-resource:${command.accountId}:${command.workerInstanceId}`
    : command.type === 'downloadAttachment' ? `attachment:${command.accountId}:${command.workerInstanceId}`
      : command.type === 'cancelAttachmentDownload' ? `cancel:${command.accountId}:${command.workerInstanceId}`
        : `control:${command.accountId}:${command.workerInstanceId}`;
  const emit = (event: LineWorkerEvent) => port.postMessage(LineWorkerEventSchema.parse(event));
  const execute = async (input: unknown, supplied?: LineWorkerCommand): Promise<void> => {
    let command: LineWorkerCommand | undefined;
    let commandExecutionStarted = false;
    try {
      command = supplied ?? LineWorkerCommandSchema.parse(input);
      if (!binding) {
        if (command.type !== 'init' || initializing) throw new Error('worker requires a single init');
        initializing = true;
        binding = Object.freeze({ ...command });
        try {
          const transport = await factory(binding);
          loop = new LineWorkerLoop({ transport, emit,
            validateLease: options.validateLease ?? (() => true),
            ...(options.attachmentRoot === undefined ? {} : { attachmentRoot: options.attachmentRoot }),
            ...(options.attachmentRuntime === undefined ? {} : { attachmentRuntime: options.attachmentRuntime }),
            ...(options.minFreeBytes === undefined ? {} : { minFreeBytes: options.minFreeBytes }),
          });
          await loop.handle(command);
        } finally { resolveInitialization?.(); }
        return;
      }
      if (!loop) throw new Error('worker initialization failed');
      if (command.accountId !== binding.accountId || command.workerInstanceId !== binding.workerInstanceId ||
        command.controlEpoch !== binding.controlEpoch || command.transportOwnerId !== binding.transportOwnerId ||
        command.transportGeneration !== binding.transportGeneration || command.writeGrantVersion !== binding.writeGrantVersion) {
        throw new Error('worker binding mismatch');
      }
      if (urgentFence && (command.type === 'sendText' || command.type === 'manualSendText')) {
        await emit({ type: 'sendResult', ...workerIdentity()!, requestId: command.requestId,
          operationId: command.operationId, attemptId: command.attemptId, status: 'failed', messageId: null,
          error: 'SIDE_EFFECT_DENIED' });
        return;
      }
      commandExecutionStarted = true;
      await loop.handle(command);
    } catch (error) {
      if (!binding) return; // There is no trusted account/instance to address.
      const identity = workerIdentity()!;
      if (command?.type === 'loginQr' || command?.type === 'loginToken') {
        if (loop?.authInvalidated) return;
        const details = error instanceof Error ? error : null;
        const localMessage = details?.message;
        const code = details?.name === 'TimeoutError' ? 'LOGIN_TIMEOUT'
          : localMessage === 'login in progress' || localMessage === 'secret restore in progress' ? 'LOGIN_IN_PROGRESS'
            : localMessage === 'login attempt mismatch' || localMessage === 'LINE credential operation is stale'
              ? 'LOGIN_ATTEMPT_REPLACED' : 'LOGIN_FAILED';
        const detail = code === 'LOGIN_FAILED' ? buildLoginFailureDetail(error) : undefined;
        const upstreamStatus = code === 'LOGIN_FAILED' ? loginHttpStatus(error) : undefined;
        await emit({ type: 'loginFailure', ...identity, loginAttemptId: command.loginAttemptId, code,
          message: LOGIN_FAILURES[code], ...(detail === undefined ? {} : { detail }),
          ...(upstreamStatus === undefined ? {} : { upstreamStatus }) } as Extract<LineWorkerEvent, { type: 'loginFailure' }>);
      } else if (error instanceof Error && 'code' in error && error.code === 'PROTOCOL_UNVERIFIED') {
        await emit({ type: 'status', ...identity, state: 'PROTOCOL_UNVERIFIED', message: null });
      } else if (isChromeLtsmUnavailable(error)) {
        // CHROMEOS without usable ltsm assets: a typed, path-free report with the store status; the process stays up.
        await emit({ type: 'error', ...identity, code: 'CHROME_LTSM_UNAVAILABLE', message: error.message, retryable: false,
          chromeLtsmStatus: error.status,
          diagnostic: { operation: command?.type === 'init' ? 'init' : 'unknown', stage: 'bootstrap', category: 'unavailable',
            recovery: 'check_configuration', outcome: 'failed' } });
      } else {
        const diagnostic = commandExecutionStarted ? operationError(command)
          : { code: 'INVALID_COMMAND' as const, message: 'Worker command rejected' };
        const serverRejection = isLineServerRejection(error) ? error : null;
        if (serverRejection) flushTrafficLogSync(); // The response of the rejected call must be on disk before Main reacts.
        const base = diagnosticFailure(command?.type === 'refreshCatalog' ? 'catalog_refresh' : command?.type === 'addFriendByBasis' || command?.type === 'generateOwnTicket' ? 'addFriendByMid' : command?.type === 'readContactRelation' ? 'checkFriendRelation' : command?.type ?? rejectedOperation(input), commandExecutionStarted ? 'execute'
            : command?.type === 'init' && initializing ? 'bootstrap' : 'admission', error);
        // The event code is the fixed operation code. The real error class, method and code stay in the diagnostic detail and status.
        const fallbackDetail = base.detail === undefined && !serverRejection ? buildLoginFailureDetail(error) : undefined;
        const fallbackStatus = serverRejection ? undefined : loginHttpStatus(error);
        await emit({ type: 'error', ...identity, ...diagnostic,
          ...(serverRejection ? { code: serverRejection.code, message: serverRejection.message } : {}), retryable: false,
          diagnostic: { ...base,
            ...(fallbackDetail === undefined ? {} : { detail: fallbackDetail }),
            ...(fallbackStatus === undefined ? {} : { upstreamStatus: fallbackStatus }),
            ...(serverRejection ? { category: 'denied' as const, recovery: 'none' as const, upstreamCode: serverRejection.upstreamCode } : {}) },
          ...(command ? ('requestId' in command ? { requestId: command.requestId } : {})
            : rejectedRequestId(input) !== undefined ? { requestId: rejectedRequestId(input)! } : {}) });
      }
    }
  };
  const runReaction = (command: Extract<LineWorkerCommand, { type: 'reactMessage' }>): void => {
    void execute(command, command).finally(() => {
      const oldest = reactionPending.entries().next();
      if (!oldest.done) {
        reactionPending.delete(oldest.value[0]);
        runReaction(oldest.value[1]);
      } else reactionActive = false;
    });
  };
  port.onMessage((input) => {
    const parsed = LineWorkerCommandSchema.safeParse(input);
    if (parsed.success && parsed.data.type === 'init' && !binding && !reservedBinding) {
      reservedBinding = parsed.data;
      initializationReady = new Promise<void>((resolve) => { resolveInitialization = resolve; });
    }
    const expectedBinding = binding ?? reservedBinding;
    if (parsed.success && (parsed.data.type === 'revokeControl' || parsed.data.type === 'stop' || parsed.data.type === 'cancelAttachmentDownload' || parsed.data.type === 'cancelChatResourceRead') && expectedBinding &&
      parsed.data.accountId === expectedBinding.accountId && parsed.data.workerInstanceId === expectedBinding.workerInstanceId &&
      parsed.data.controlEpoch === expectedBinding.controlEpoch &&
      parsed.data.transportOwnerId === expectedBinding.transportOwnerId &&
      parsed.data.transportGeneration === expectedBinding.transportGeneration &&
      parsed.data.writeGrantVersion === expectedBinding.writeGrantVersion) {
      if (parsed.data.type === 'revokeControl' || parsed.data.type === 'stop') urgentFence = true;
      const taskKey = parsed.data.type === 'cancelAttachmentDownload'
        ? `cancel:${parsed.data.attemptToken}` : parsed.data.type === 'cancelChatResourceRead'
          ? `cancel-chat-resource:${parsed.data.requestId}` : parsed.data.type;
      if (!urgentTasks.has(taskKey)) {
        const ready = loop ? Promise.resolve() : initializationReady ?? Promise.resolve();
        const type = taskKey;
        const task = ready.then(() => execute(input, parsed.data));
        urgentTasks.set(type, task);
        void task.finally(() => { if (urgentTasks.get(type) === task) urgentTasks.delete(type); }).catch(() => undefined);
      }
      return;
    }
    if (!parsed.success) {
      void execute(input).catch(() => undefined);
      return;
    }
    const command = parsed.data;
    if (command.type === 'sendText' || command.type === 'manualSendText') {
      if (sendPending >= MAX_SENDS_PER_WORKER) {
        void emit({ type: 'sendResult', ...workerIdentity()!,
          requestId: command.requestId,
          ...(command.operationId === undefined ? {} : { operationId: command.operationId }),
          ...(command.attemptId === undefined ? {} : { attemptId: command.attemptId }),
          status: 'failed', messageId: null, error: 'QUEUE_FULL' });
        return;
      }
      sendPending += 1;
      const ready = loop ? Promise.resolve() : initializationReady ?? Promise.resolve();
      const task = sendTail.then(() => ready).then(() => urgentFence
        ? emit({ type: 'sendResult', ...workerIdentity()!, requestId: command.requestId,
          operationId: command.operationId, attemptId: command.attemptId, status: 'failed', messageId: null,
          error: 'SIDE_EFFECT_DENIED' })
        : execute(input, command)).catch(() => undefined).finally(() => { sendPending -= 1; });
      sendTail = task.then(() => undefined);
      return;
    }
    if (command.type === 'poll') {
      if (pollPending) return;
      pollPending = true;
      const ready = loop ? Promise.resolve() : initializationReady ?? Promise.resolve();
      const loginKey = `${command.accountId}:${command.workerInstanceId}`;
      void ready.then(() => loginTasks.get(loginKey) ?? Promise.resolve())
        .then(() => execute(input, command)).catch(() => undefined).finally(() => { pollPending = false; });
      return;
    }
    if (command.type === 'reactMessage') {
      if (reactionActive) {
        const key = reactionKey(command);
        if (!reactionPending.has(key) && reactionPending.size >= MAX_REACTION_PENDING) {
          reactionPending.delete(reactionPending.keys().next().value!);
        }
        reactionPending.set(key, command); // Map.set keeps the position of an existing key.
      } else { reactionActive = true; runReaction(command); }
      return;
    }

    const key = capabilityKey(command);
    const pending = capabilityPending.get(key) ?? 0;
    if (pending >= MAX_CAPABILITY_PENDING) {
      const requestBinding = { accountId: command.accountId, workerInstanceId: command.workerInstanceId,
        controlEpoch: command.controlEpoch,
        ...(command.transportOwnerId === undefined ? {} : { transportOwnerId: command.transportOwnerId }),
        ...(command.transportGeneration === undefined ? {} : { transportGeneration: command.transportGeneration }),
        ...(command.writeGrantVersion === undefined ? {} : { writeGrantVersion: command.writeGrantVersion }) };
      if (command.type === 'checkFriendRelation') {
        void emit({ type: 'friendRelationResult', ...requestBinding, requestId: command.requestId,
          targetMid: command.targetMid, status: 'unknown', error: 'QUEUE_FULL' });
      } else if (command.type === 'readContactRelation') {
        void emit({ type: 'contactRelationResult', ...requestBinding, requestId: command.requestId,
          targetMid: command.targetMid, ok: false, error: 'QUEUE_FULL' });
      } else if (command.type === 'addFriendByMid' || command.type === 'addFriendByBasis') {
        void emit({ type: 'addFriendResult', ...requestBinding, requestId: command.requestId,
          targetMid: command.targetMid, status: 'failed', error: 'QUEUE_FULL' });
      } else if (command.type === 'generateOwnTicket') {
        void emit({ type: 'ownTicketResult', ...requestBinding, requestId: command.requestId, status: 'failed', error: 'QUEUE_FULL' });
      } else {
        void emit({ type: 'error', ...requestBinding,
          code: 'QUEUE_FULL', message: 'Worker capability is busy', retryable: true });
      }
      return;
    }
    capabilityPending.set(key, pending + 1);
    const ready = command.type === 'init' || loop ? Promise.resolve() : initializationReady ?? Promise.resolve();
    const run = () => ready.then(() => execute(input, command)).catch(() => undefined).finally(() => {
      const remaining = (capabilityPending.get(key) ?? 1) - 1;
      if (remaining === 0) capabilityPending.delete(key); else capabilityPending.set(key, remaining);
    });
    if (command.type === 'setSecretState' || command.type === 'loginQr' || command.type === 'loginToken') {
      const loginKey = `${command.accountId}:${command.workerInstanceId}`;
      const previous = loginTasks.get(loginKey) ?? Promise.resolve();
      const task = previous.then(run).catch(() => undefined);
      loginTasks.set(loginKey, task);
      void task.finally(() => { if (loginTasks.get(loginKey) === task) loginTasks.delete(loginKey); }).catch(() => undefined);
      return;
    }
    void run();
  });
}

export type TransportFactoryDeps = Readonly<{
  createClientEngine?: typeof createLinejsClientEngine;
  createChrome?: typeof import('./chrome-adapter.js').createChromeAdapter;
  /** CHROMEOS HTTP client (Node global fetch / undici by default; never Electron net). */
  chromeFetch?: (input: string, init: RequestInit) => Promise<Response>;
}>;

/**
 * Selects the transport by `init.lineTransport` (absent means DESKTOPWIN). Every linejs transport uses the linejs Client engine;
 * CHROMEOS gets its own factory and a store root from `init.chromeLtsmDir`.
 */
export function createTransportFactory(deps: TransportFactoryDeps = {}): (init: Init) => Promise<LineTransport> {
  return async (init) => {
    // Observation only. The log never changes a request, and a log failure never fails the factory.
    if (init.trafficLogDir !== undefined) {
      try {
        startTrafficLog({ directory: init.trafficLogDir, processKind: 'worker', accountId: init.accountId,
          transport: resolveLineTransport(init.lineTransport) });
      } catch { /* The traffic log is optional. */ }
    }
    if (resolveLineTransport(init.lineTransport) === 'CHROMEOS') {
      const createChrome = deps.createChrome ?? (await import('./chrome-adapter.js')).createChromeAdapter;
      return createChrome({
        accountId: init.accountId, workerInstanceId: init.workerInstanceId,
        controlEpoch: init.controlEpoch, mode: init.mode,
        validateLease: () => true,
        fetch: deps.chromeFetch ?? ((input, requestInit) => fetch(input, requestInit)),
        ...(init.chromeLtsmDir === undefined ? {} : { ltsmRoot: init.chromeLtsmDir }),
      });
    }
    return (deps.createClientEngine ?? createLinejsClientEngine)({
      accountId: init.accountId, workerInstanceId: init.workerInstanceId,
      controlEpoch: init.controlEpoch, mode: init.mode,
      // The init device selects the linejs device. DESKTOPWIN is the engine default.
      ...(resolveLineTransport(init.lineTransport) === 'DESKTOPWIN' ? {} : { device: resolveLineTransport(init.lineTransport) as LinejsTransportKind }),
      ...(init.legyEncrypted === true ? { legyEncrypted: true } : {}),
      // No custom fetch: linejs uses its own undici Agent and HTTP/2 for /PUSH (base/core/mod.js:154-163).
    });
  };
}

/** Production bootstrap: no renderer-supplied method names or physical transport state. */
export function startLineWorkerProcess(port: WorkerPort, options: Readonly<{ attachmentRoot: string }>): void {
  runWorkerLoopOnPort(port, createTransportFactory(), { attachmentRoot: options.attachmentRoot,
    attachmentRuntime: { windowsSafetyBroker: createWindowsAttachmentBroker() } });
}
