import { z } from 'zod';
import { IPC_ACTION_CODES } from './ipc-actions.js';

/** Existing application-owned identities only; never URLs, paths or external RPC IDs. */
export type DiagnosticIdentity = { accountId?: string; workerInstanceId?: string; requestId?: string; jobId?: string; loginAttemptId?: string; correlationId?: string; background?: boolean };

/**
 * Bounded failure detail of one LINE send. It holds only letters, digits and the characters _ : . -.
 * It names a worker code, an upload stage, an error class and one number. It never holds a token, key, path, chat ID, MID or message text.
 */
export const SEND_DETAIL_PATTERN = /^[A-Za-z0-9_:.-]+$/;
export const SEND_DETAIL_MAX_CHARS = 120;
export const SendDetailSchema = z.string().min(1).max(SEND_DETAIL_MAX_CHARS).regex(SEND_DETAIL_PATTERN);

/** Operational evidence only. Never add caller-controlled text or error objects here. */
// The operation 'adoptDownloadAuth' is kept for stored rows. No code emits it.
export const DIAGNOSTIC_OPERATIONS = [
  'init', 'adoptDownloadAuth', 'loginQr', 'loginToken', 'setSecretState', 'poll', 'ackBatch', 'ackSquareBatch', 'history',
  'chatResourceRead', 'refreshOwnProfile', 'cancelChatResourceRead', 'sendText', 'manualSendText', 'sendMedia',
  'unsendMessage', 'reactMessage', 'checkFriendRelation', 'addFriendByMid', 'downloadAttachment',
  'cancelAttachmentDownload', 'logout', 'revokeControl', 'stop', 'ipc', 'database', 'attachment', 'agent', 'mcp',
  'external_monitor', 'chat_resource', 'startup', 'shutdown', 'snapshot', 'audit_sink', 'line_ingest',
  'delivery', 'secret_store', 'provider_auth', 'native_reader', 'renderer', 'catalog_refresh', 'unknown',
  'note_list', 'note_detail', 'album_list', 'album_photos', 'photo_download', 'download_bridge',
] as const;
export const DIAGNOSTIC_STAGES = ['admission', 'bootstrap', 'dispatch', 'execute', 'response', 'persist',
  'publish', 'read', 'write', 'spawn', 'parse', 'cancel', 'cleanup', 'shutdown', 'recover', 'authenticate',
  'queue', 'store', 'download', 'prepare', 'unknown', 'archive_contains', 'facade_checkpoint_fence', 'facade_startup_selection',
  'reader_resource_verification', 'private_directory_preparation', 'reader_request_resources', 'owner_admission_marker',
  'child_identity', 'protocol_source_ready', 'directory_callback_ack', 'first_poll_callback_ack'] as const;
export const DIAGNOSTIC_CATEGORIES = ['unavailable', 'invalid_input', 'unsupported', 'invalid_response',
  'timeout', 'cancelled', 'denied', 'stale_binding', 'authentication_required', 'persistence_failed',
  'transport_failed', 'process_start_failed', 'process_exit', 'event_publish_failed', 'queue_full',
  'outcome_unknown', 'unknown'] as const;
export const DIAGNOSTIC_RECOVERIES = ['retry', 'reconnect', 'relogin', 'check_configuration', 'reopen_app',
  'wait', 'none', 'inspect_outcome'] as const;
export const DIAGNOSTIC_REASONS = ['external_monitor_authority_stale', 'external_monitor_checkpoint_changed',
  'external_monitor_source_changed', 'external_monitor_reader_startup_failed', 'external_monitor_reader_failed',
  'external_monitor_database_failed', 'external_monitor_unknown', 'bootstrap_failure', 'list_get_transport_failure',
  'response_code_invalid', 'response_shape_invalid', 'normalization_failure', 'response_validation',
  'timeout', 'cancellation', 'unknown', 'AGENT_IDENTITY_MISMATCH', 'LOGIN_TIMEOUT', 'LOGIN_IN_PROGRESS', 'LOGIN_ATTEMPT_REPLACED', 'LOGIN_FAILED'] as const;
export const DIAGNOSTIC_FAILURE_KINDS = ['linejs_internal', 'effect_denied', 'type_error', 'range_error', 'timeout_error', 'abort_error', 'other'] as const;
/** Bounded machine slug of a login failure: stage, error class, method, code. Never free text. */
export const DIAGNOSTIC_DETAIL_PATTERN = /^[A-Za-z0-9_.:-]{1,160}$/;
export const SafeDiagnosticSchema = z.object({
  ipcAction: z.enum(IPC_ACTION_CODES).optional(),
  operation: z.enum(DIAGNOSTIC_OPERATIONS), stage: z.enum(DIAGNOSTIC_STAGES),
  category: z.enum(DIAGNOSTIC_CATEGORIES), recovery: z.enum(DIAGNOSTIC_RECOVERIES),
  reason: z.enum(DIAGNOSTIC_REASONS).optional(),
  failureKind: z.enum(DIAGNOSTIC_FAILURE_KINDS).optional(),
  provider: z.enum(['codex', 'claude', 'agy']).optional(),
  detail: z.string().regex(DIAGNOSTIC_DETAIL_PATTERN).optional(),
  outcome: z.enum(['not_started', 'failed', 'unknown', 'recovered']).optional(),
  statusCode: z.number().int().min(-1_000_000_000).max(1_000_000_000).optional(),
  upstreamStatus: z.number().int().min(100).max(599).optional(),
  upstreamCode: z.union([z.number().int().min(-1_000_000_000).max(1_000_000_000), z.enum(['missing', 'non_numeric'])]).optional(),
});
export type SafeDiagnostic = z.infer<typeof SafeDiagnosticSchema>;
export function parseSafeDiagnostic(value: unknown): SafeDiagnostic | undefined {
  try { const result = SafeDiagnosticSchema.safeParse(value); return result.success ? result.data : undefined; }
  catch { return undefined; }
}

const SAFE_ERROR_CODE_PATTERN = /^[A-Z0-9][A-Z0-9_]{1,63}$/;

/**
 * Read only the `code` field of an error. A string code must look like a SQLSTATE or a Node code.
 * A numeric code must be a safe integer. Message, stack and cause are never read.
 */
export function safeErrorCode(error: unknown): string | undefined {
  try {
    if (!error || typeof error !== 'object') return undefined;
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return SAFE_ERROR_CODE_PATTERN.test(code) ? code : undefined;
    if (typeof code === 'number' && Number.isSafeInteger(code)) return String(code);
  } catch { /* Hostile getters are not diagnostic evidence. */ }
  return undefined;
}

const SAFE_ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

const SHA256_K = /* @__PURE__ */ new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
  0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
  0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
  0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
  0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
  0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);

/**
 * SHA-256 of a text as 64 lowercase hex digits. It is plain JavaScript because this package also runs in the renderer,
 * where `node:crypto` does not exist.
 */
export function sha256Hex(text: string): string {
  const data = new TextEncoder().encode(text);
  const padded = new Uint8Array(((data.length + 9 + 63) >> 6) << 6);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor((data.length * 8) / 0x100000000));
  view.setUint32(padded.length - 4, (data.length * 8) >>> 0);
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rotr = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits));
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h[0]!, b = h[1]!, c = h[2]!, d = h[3]!, e = h[4]!, f = h[5]!, g = h[6]!, hh = h[7]!;
    for (let i = 0; i < 64; i += 1) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA256_K[i]! + w[i]!) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0; h[1] = (h[1]! + b) >>> 0; h[2] = (h[2]! + c) >>> 0; h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0; h[5] = (h[5]! + f) >>> 0; h[6] = (h[6]! + g) >>> 0; h[7] = (h[7]! + hh) >>> 0;
  }
  return Array.from(h, (word) => word.toString(16).padStart(8, '0')).join('');
}

const FINGERPRINT_MESSAGE_MAX_CHARS = 8192;
const STACK_FRAME_PATTERN = /^\s*at\s+(?:.*?\()?(.+?):(\d+):(\d+)\)?\s*$/;
const FRAME_FILE_MAX_CHARS = 40;
const STACK_MAX_CHARS = 16384;

/**
 * Replace the variable parts of a message by fixed tokens, so that two errors of one throw site give one hash and a
 * low-entropy value cannot be guessed from the hash. The order is fixed: paths, UUIDs, LINE ids, hex runs, digit runs.
 */
function normalizeMessage(message: string): string {
  return message.slice(0, FINGERPRINT_MESSAGE_MAX_CHARS)
    .replace(/\\\\[^\s'"]+/g, '<path>')
    .replace(/file:\/\/\/?[^\s'"]*/gi, '<path>')
    .replace(/[A-Za-z]:[\\/][^\s'"]*/g, '<path>')
    .replace(/(?<![\w/])\/[\w.@~-]+(?:\/[\w.@~-]*)+/g, '<path>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b[A-Za-z]?[0-9a-f]{32}\b/gi, '<id>')
    .replace(/\b[0-9a-f]{8,}\b/gi, '<id>')
    .replace(/\d+/g, '<n>');
}

/** The frame lines after the stack header `Name: message`. The header can hold many lines and fake frames, so it is skipped. */
function framesAfterHeader(stack: string, message: string): string[] {
  const start = stack.indexOf(`: ${message}`);
  if (start < 0) return [];
  return stack.slice(start + 2 + message.length, start + 2 + message.length + STACK_MAX_CHARS).split('\n');
}

/**
 * Stable fingerprint of an error that has no usable code: `fp:<12 hex of SHA-256 of the normalized message>` and, when the
 * stack has a frame of this repository, `at:<file basename>:<line>:<column>`. When `error.cause` is an Error, the cause gives
 * both values, because it holds the original throw site. The message text and the directory never leave this function.
 * A frame is skipped when it is a Node internal (`node:`), a dependency (`node_modules`) or has no file.
 * The stack is read as is. A bundle frame gives the bundle basename, line and column.
 */
export function safeErrorFingerprint(error: unknown): { fp: string; at?: string } | undefined {
  try {
    if (!error || typeof error !== 'object') return undefined;
    const cause = (error as { cause?: unknown }).cause;
    const source = cause instanceof Error && typeof cause.message === 'string' && cause.message !== '' ? cause : error;
    const message = (source as { message?: unknown }).message;
    if (typeof message !== 'string' || message === '') return undefined;
    const fp = sha256Hex(normalizeMessage(message)).slice(0, 12);
    let at: string | undefined;
    const stack = (source as { stack?: unknown }).stack;
    if (typeof stack === 'string') {
      for (const line of framesAfterHeader(stack, message)) {
        const match = STACK_FRAME_PATTERN.exec(line);
        if (!match) continue;
        const file = match[1]!;
        if (file.startsWith('node:') || file.includes('node_modules') || file.includes('<anonymous>') || file === 'native') continue;
        const base = file.split(/[\\/]/).at(-1)!.split('?')[0]!.replace(/[^A-Za-z0-9_.-]/g, '_').slice(-FRAME_FILE_MAX_CHARS);
        if (base === '') continue;
        at = `${base}:${match[2]!.slice(0, 7)}:${match[3]!.slice(0, 7)}`;
        break;
      }
    }
    return { fp, ...(at ? { at } : {}) };
  } catch { return undefined; /* Hostile getters are not diagnostic evidence. */ }
}

/**
 * Inspect only platform-controlled discriminants; exception text/cause never leaves the caller.
 * The detail is `code:<code>` when the error has a safe code. Without a safe code, the detail is
 * `name:<name>` when the error name is a safe identifier, followed by `:fp:<hash>` and `:at:<file>:<line>:<column>` when
 * `safeErrorFingerprint` finds them. Without any of these, there is no detail.
 */
export function diagnosticFailure(operation: SafeDiagnostic['operation'], stage: SafeDiagnostic['stage'], error?: unknown,
  outcome: SafeDiagnostic['outcome'] = 'failed'): SafeDiagnostic {
  let value: { name?: unknown; code?: unknown } = {};
  try {
    if (error && typeof error === 'object') {
      const candidate = error as { name?: unknown; code?: unknown };
      value = { name: candidate.name, code: candidate.code };
    }
  } catch { /* Hostile getters are not diagnostic evidence. */ }
  const category: SafeDiagnostic['category'] = value.name === 'AbortError' ? 'cancelled'
    : value.code === 'WORKER_EVENT_QUEUE_FULL' ? 'queue_full' : value.code === 'WORKER_EVENT_SINK_FAILED' ? 'event_publish_failed'
    : value.name === 'TimeoutError' || value.code === 'ETIMEDOUT' ? 'timeout'
      : value.code === 'ENOENT' ? 'unavailable' : value.code === 'EACCES' || value.code === 'EPERM' ? 'denied'
        : stage === 'persist' || stage === 'write' ? 'persistence_failed'
          : stage === 'spawn' ? 'process_start_failed' : stage === 'parse' || stage === 'response' ? 'invalid_response'
            : stage === 'publish' ? 'event_publish_failed' : 'unknown';
  const errorCode = safeErrorCode(error);
  const errorName = typeof value.name === 'string' && SAFE_ERROR_NAME_PATTERN.test(value.name) ? value.name : undefined;
  const print = errorCode ? undefined : safeErrorFingerprint(error);
  const detail = errorCode ? `code:${errorCode}`
    : [errorName ? `name:${errorName}` : '', print ? `fp:${print.fp}` : '', print?.at ? `at:${print.at}` : ''].filter(Boolean).join(':') || undefined;
  return { operation, stage, category, outcome,
    recovery: outcome === 'unknown' ? 'inspect_outcome' : category === 'cancelled' ? 'none'
      : category === 'denied' || category === 'unavailable' ? 'check_configuration' : 'retry',
    ...(detail ? { detail } : {}) };
}

/** Numeric timing of one slow live ingest batch. Counters and millisecond spans only; never message text or ids. */
export const IngestLatencySchema = z.strictObject({
  lineToMainMs: z.number().int().min(0).max(31_536_000_000),
  mainIngestMs: z.number().int().min(0).max(31_536_000_000),
  queueLength: z.number().int().min(0).max(100_000),
  messageCount: z.number().int().min(0).max(100_000),
  reemitCount: z.number().int().min(0).max(1_000_000),
});
export type IngestLatency = z.infer<typeof IngestLatencySchema>;
export function parseIngestLatency(value: unknown): IngestLatency | undefined {
  try { const result = IngestLatencySchema.safeParse(value); return result.success ? result.data : undefined; }
  catch { return undefined; }
}
