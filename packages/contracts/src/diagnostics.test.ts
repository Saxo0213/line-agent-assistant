import { describe, expect, it } from 'vitest';
import { diagnosticFailure, parseSafeDiagnostic, safeErrorCode, safeErrorFingerprint, sha256Hex } from './diagnostics.js';
import { IPC_ACTION_CODES } from './ipc-actions.js';
import { IpcRequestSchema } from './ipc.js';

it('allows only fixed IPC action discriminants and preserves legacy diagnostics', () => {
  expect(IPC_ACTION_CODES).toEqual(IpcRequestSchema.options.map((option) => option.shape.type.value));
  const legacy = diagnosticFailure('ipc', 'execute');
  expect(parseSafeDiagnostic(legacy)).toEqual(legacy);
  for (const ipcAction of IPC_ACTION_CODES) expect(parseSafeDiagnostic({ ...legacy, ipcAction })?.ipcAction).toBe(ipcAction);
  for (const ipcAction of ['private-sentinel', 'x'.repeat(129), null, 7]) {
    expect(parseSafeDiagnostic({ ...legacy, ipcAction })).toBeUndefined();
  }
});

describe('safe operational diagnostics', () => {
  it('keeps fixed categories while dropping arbitrary error text, payload and cause', () => {
    const sentinel = 'private-token-qr-pin-path-sql-message-note-album-provider-sentinel';
    const error = Object.assign(new Error(sentinel, { cause: { token: sentinel } }), { code: 'ETIMEDOUT' });
    const result = diagnosticFailure('history', 'read', error);
    expect(result).toMatchObject({ operation: 'history', stage: 'read', category: 'timeout', recovery: 'retry' });
    expect(parseSafeDiagnostic({ ...result, message: sentinel, stack: sentinel, cause: error, payload: sentinel })).toEqual(result);
    expect(JSON.stringify(result)).not.toContain(sentinel);
    expect(parseSafeDiagnostic({ ...result, reason: sentinel })).toBeUndefined();
  });

  it('never recommends blind retry after an uncertain external effect', () => {
    expect(diagnosticFailure('delivery', 'execute', new Error('private'), 'unknown'))
      .toMatchObject({ outcome: 'unknown', recovery: 'inspect_outcome' });
    expect(diagnosticFailure('history', 'read', { name: 'AbortError' })).toMatchObject({ category: 'cancelled', recovery: 'none' });
  });

  it('keeps only bounded upstream LINE failure facts for operational records', () => {
    const result = parseSafeDiagnostic({ operation: 'album_list', stage: 'response', category: 'invalid_response',
      recovery: 'retry', reason: 'response_code_invalid', failureKind: 'linejs_internal', upstreamCode: 102001, upstreamStatus: 503 });
    expect(result).toMatchObject({ reason: 'response_code_invalid', failureKind: 'linejs_internal', upstreamCode: 102001, upstreamStatus: 503 });
    expect(parseSafeDiagnostic({ ...result, upstreamCode: 1_000_000_001 })).toBeUndefined();
    expect(parseSafeDiagnostic({ ...result, upstreamStatus: 799 })).toBeUndefined();
    expect(parseSafeDiagnostic({ ...result, upstreamCode: 'non_numeric' })).toMatchObject({ upstreamCode: 'non_numeric' });
  });

  it('keeps only a safe error code as detail and never the message', () => {
    expect(safeErrorCode({ code: '53200', message: 'private' })).toBe('53200');
    expect(safeErrorCode({ code: 'ECONNRESET' })).toBe('ECONNRESET');
    expect(safeErrorCode({ code: -4077 })).toBe('-4077');
    for (const code of ['econnreset', 'C:\\private', 'A', 'X'.repeat(65), 1.5, Number.MAX_SAFE_INTEGER + 2, null]) {
      expect(safeErrorCode({ code })).toBeUndefined();
    }
    expect(safeErrorCode('53200')).toBeUndefined();
    const result = diagnosticFailure('external_monitor', 'execute', Object.assign(new Error('private-sentinel'), { code: '53200' }));
    expect(result.detail).toBe('code:53200');
    expect(parseSafeDiagnostic(result)).toEqual(result);
    expect(JSON.stringify(result)).not.toContain('private-sentinel');
    expect(() => safeErrorCode(Object.defineProperty({}, 'code', { get() { throw new Error('private'); } }))).not.toThrow();
  });

  it('uses a safe error name as detail only when there is no safe code', () => {
    const named = diagnosticFailure('ipc', 'execute', new TypeError('private-sentinel'));
    expect(named.detail).toMatch(/^name:TypeError:fp:[0-9a-f]{12}:at:diagnostics\.test\.ts:\d+:\d+$/);
    expect(parseSafeDiagnostic(named)).toEqual(named);
    expect(JSON.stringify(named)).not.toContain('private-sentinel');
    const coded = Object.assign(new TypeError('private'), { code: 'ECONNRESET' });
    expect(diagnosticFailure('ipc', 'execute', coded).detail).toBe('code:ECONNRESET');
    for (const name of ['a b', 'Bad<Name>', '1Error', '', 'X'.repeat(65), 7]) {
      expect(diagnosticFailure('ipc', 'execute', { name }).detail).toBeUndefined();
    }
  });

  it('gives a codeless error a stable fingerprint and a source frame without message, directory or user name', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const error = new Error('boom');
    const first = diagnosticFailure('ipc', 'execute', error).detail;
    expect(first).toBe(`name:Error:fp:${sha256Hex('boom').slice(0, 12)}:at:diagnostics.test.ts:${/diagnostics\.test\.ts:(\d+:\d+)/.exec(error.stack!)![1]}`);
    expect(diagnosticFailure('ipc', 'execute', new Error('boom')).detail).toMatch(/^name:Error:fp:/);
    expect(safeErrorFingerprint(new Error('other'))!.fp).not.toBe(safeErrorFingerprint(new Error('boom'))!.fp);
    const bundled = Object.assign(new Error('x'), { stack: 'Error: x\n    at node:internal/foo:1:1\n    at f (C:\\Users\\Someone\\node_modules\\dep\\a.js:2:3)\n    at g (file:///D:/LINEJS/apps/desktop/dist/main.js:1234:56)' });
    expect(safeErrorFingerprint(bundled)!.at).toBe('main.js:1234:56');
    expect(JSON.stringify(diagnosticFailure('ipc', 'execute', bundled))).not.toMatch(/Someone|LINEJS|D:/);
    expect(safeErrorFingerprint({ message: '' })).toBeUndefined();
  });

  it('skips a multi-line message header and its fake frames', () => {
    const error = new Error('first\n    at leak (C:\\Users\\Someone\\secret.ts:9:9)\nlast');
    const detail = diagnosticFailure('ipc', 'execute', error).detail!;
    expect(detail).toMatch(/:at:diagnostics\.test\.ts:\d+:\d+$/);
    expect(detail).not.toContain('secret');
  });

  it('keeps the fingerprint stable when only a path, id or number differs', () => {
    const make = (path: string, id: string, n: number) => new Error(`failed ${n} times for u${id} in ${path}`);
    const a = safeErrorFingerprint(make('C:\\Users\\A\\x.txt', '0123456789abcdef0123456789abcdef', 3))!.fp;
    expect(safeErrorFingerprint(make('/home/b/y/z.log', 'fedcba9876543210fedcba9876543210', 77))!.fp).toBe(a);
    expect(safeErrorFingerprint(new Error('another failure'))!.fp).not.toBe(a);
  });

  it('keeps the detail within 160 characters and uses the cause when it is an Error', () => {
    const long = Object.assign(new Error('x', { cause: undefined }), { name: 'N'.repeat(64),
      stack: `${'N'.repeat(64)}: x\n    at f (file:///D:/${'d'.repeat(80)}.js:1234567:7654321)` });
    const detail = diagnosticFailure('ipc', 'execute', long).detail!;
    expect(detail.length).toBeLessThanOrEqual(160);
    expect(parseSafeDiagnostic(diagnosticFailure('ipc', 'execute', long))).toBeDefined();
    const inner = new Error('inner failure');
    const outer = new Error('outer', { cause: inner });
    expect(safeErrorFingerprint(outer)).toEqual(safeErrorFingerprint(inner));
  });

  it('contains hostile diagnostic and exception getters', () => {
    const hostile = Object.defineProperty({}, 'name', { get() { throw new Error('private'); } });
    expect(() => diagnosticFailure('ipc', 'read', hostile)).not.toThrow();
    expect(parseSafeDiagnostic(Object.defineProperty({}, 'operation', { get() { throw new Error('private'); } }))).toBeUndefined();
  });
});
