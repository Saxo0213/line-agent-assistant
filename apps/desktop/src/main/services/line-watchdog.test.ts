import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLineWatchdog, WATCHDOG_AUTH_WAIT_MS, WATCHDOG_POLL_STALL_MS,
  type WatchdogActionKind, type WatchdogBinding, type WatchdogTrigger } from './line-watchdog.js';
import { createReconnectSequence, RECONNECT_DELAYS_MS, RECONNECT_RESULT_WAIT_MS, RECONNECT_STABLE_MS } from './reconnect-sequence.js';

const [D1, D2, D3, D4, D5] = RECONNECT_DELAYS_MS as [number, number, number, number, number];

const binding = (instance: string): WatchdogBinding => ({ accountId: 'acct', workerInstanceId: instance, controlEpoch: 1 });

/**
 * The watchdog has no login dependency: it can only ask the gateway for a restart. The restart restore of the new worker sends
 * the one login attempt of that worker (see connected-facade.test.ts), so a running worker never gets a second loginToken.
 */
function harness() {
  const control = { current: binding('w1') as WatchdogBinding | null, ready: false, status: 'connected' as string | null,
    qr: false, closing: false, restartAccepted: true };
  const log: Array<{ kind: WatchdogActionKind; trigger: WatchdogTrigger; instance: string }> = [];
  const restarts: string[] = [];
  const limits: string[] = [];
  const sequence = createReconnectSequence();
  const watchdog = createLineWatchdog<WatchdogBinding>({
    now: () => Date.now(), setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    isClosing: () => control.closing,
    currentBinding: async () => control.current,
    isAuthenticatedReady: () => control.ready,
    connectionStatus: async () => control.status,
    qrLoginInProgress: () => control.qr,
    serialize: (work) => work(),
    sequence,
    restart: (b) => { restarts.push(b.workerInstanceId); return control.restartAccepted; },
    record: ({ kind, trigger, workerInstanceId }) => { log.push({ kind, trigger, instance: workerInstanceId }); },
    onLimit: async (accountId) => { limits.push(accountId); },
  });
  const event = (instance: string, loginAttemptId?: string) => ({ type: 'login', accountId: 'acct', workerInstanceId: instance,
    ...(loginAttemptId ? { loginAttemptId } : {}) });
  /** A login that is not automatic: startup login, QR login or manual start. */
  const login = (instance = 'w1') => watchdog.noteWorkerEvent(instance, event(instance));
  const userLogin = (instance = 'w1') => watchdog.noteWorkerEvent(instance, event(instance, 'user-attempt'));
  const autoLogin = (instance = 'w1', id = 'auto-1') => { sequence.markAutomaticAttempt('acct', id); watchdog.noteWorkerEvent(instance, event(instance, id)); };
  const loginFailure = (instance: string, id: string) => watchdog.noteWorkerEvent(instance, { type: 'loginFailure', accountId: 'acct',
    workerInstanceId: instance, loginAttemptId: id });
  const denied = (operation: string, instance = 'w1') => watchdog.noteWorkerEvent(instance, { type: 'error', accountId: 'acct',
    workerInstanceId: instance, diagnostic: { operation, upstreamStatus: 403 } });
  const note = (type: string, extra: { state?: string; message?: string | null } = {}, instance = 'w1') =>
    watchdog.noteWorkerEvent(instance, { type, accountId: 'acct', workerInstanceId: instance, ...extra });
  const unknownSend = (instance = 'w1') => watchdog.noteSendOutcome({ accountId: 'acct', workerInstanceId: instance, outcome: 'unknown' });
  const definiteSend = (instance = 'w1') => watchdog.noteSendOutcome({ accountId: 'acct', workerInstanceId: instance, outcome: 'definite' });
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const poke = async () => { unknownSend(); unknownSend(); await advance(0); };
  return { control, log, restarts, limits, watchdog, sequence, login, userLogin, autoLogin, loginFailure, denied, note, unknownSend, definiteSend, poke, advance };
}

describe('line watchdog', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('restarts the worker when the binding is not authenticated 90 s after the bind (no login command to a running worker)', async () => {
    const h = harness();
    h.watchdog.noteBound(binding('w1'));
    await h.advance(WATCHDOG_AUTH_WAIT_MS - 1);
    expect(h.restarts).toEqual([]);
    await h.advance(1);
    expect(h.restarts).toEqual(['w1']);
    expect(h.log).toEqual([{ kind: 'restart', trigger: 'unauthenticated', instance: 'w1' }]);
    // One restart for the old instance only: no second action until the next bind.
    await h.advance(RECONNECT_RESULT_WAIT_MS * 3);
    expect(h.restarts).toEqual(['w1']);
    h.watchdog.dispose();
  });

  it('does nothing at 90 s when the account is already authenticated', async () => {
    const h = harness();
    h.watchdog.noteBound(binding('w1'));
    h.control.ready = true;
    await h.advance(WATCHDOG_AUTH_WAIT_MS + 1);
    expect(h.restarts).toEqual([]);
    h.watchdog.dispose();
  });

  it('restarts after two consecutive unknown send outcomes, and a definite send result resets the count', async () => {
    const h = harness();
    h.watchdog.noteBound(binding('w1')); h.login();
    h.unknownSend(); h.definiteSend(); h.unknownSend(); await h.advance(0);
    expect(h.restarts).toEqual([]);
    h.unknownSend(); await h.advance(0);
    expect(h.restarts).toEqual(['w1']);
    expect(h.log).toEqual([{ kind: 'restart', trigger: 'send_unknown', instance: 'w1' }]);
    h.watchdog.dispose();
  });

  it('acts on two consecutive 401 or 403 answers from two different operations, and a poll success between them resets', async () => {
    const h = harness();
    h.watchdog.noteBound(binding('w1')); h.login();
    h.denied('reactMessage'); h.denied('reactMessage'); await h.advance(0);
    expect(h.restarts).toEqual([]);
    h.note('syncConfirmed'); h.denied('sendText'); h.note('syncConfirmed'); h.denied('getProfile'); await h.advance(0);
    expect(h.restarts).toEqual([]);
    h.denied('sendText'); await h.advance(0);
    expect(h.restarts).toEqual(['w1']);
    expect(h.log[0]).toEqual({ kind: 'restart', trigger: 'http_denied', instance: 'w1' });
    h.watchdog.dispose();
  });

  it('counts a failed send with upstream 401 as operation send: poll 403 then failed send 401 acts', async () => {
    const h = harness();
    h.watchdog.noteBound(binding('w1')); h.login();
    h.denied('poll');
    // The gateway reports the definite outcome first, then routes the event.
    h.definiteSend();
    h.watchdog.noteWorkerEvent('w1', { type: 'sendResult', accountId: 'acct', workerInstanceId: 'w1', status: 'failed', upstreamStatus: 401 });
    await h.advance(0);
    expect(h.restarts).toEqual(['w1']);
    expect(h.log[0]).toEqual({ kind: 'restart', trigger: 'http_denied', instance: 'w1' });
    h.watchdog.dispose();
  });

  it('acts when the receive poll has no success for 5 min; a completed poll or a received batch re-arms the timer', async () => {
    const h = harness();
    h.watchdog.noteBound(binding('w1')); h.login();
    await h.advance(WATCHDOG_POLL_STALL_MS - 1_000);
    h.note('syncConfirmed');
    await h.advance(WATCHDOG_POLL_STALL_MS - 1_000);
    h.note('batch');
    await h.advance(WATCHDOG_POLL_STALL_MS - 1_000);
    expect(h.restarts).toEqual([]);
    await h.advance(1_000);
    expect(h.restarts).toEqual(['w1']);
    expect(h.log[0]).toEqual({ kind: 'restart', trigger: 'poll_stalled', instance: 'w1' });
    h.watchdog.dispose();
  });

  it('skips a worker that suspended itself, records the suspension as the cause, and acts again after it is ready', async () => {
    const h = harness();
    h.watchdog.noteBound(binding('w1')); h.login();
    h.note('status', { state: 'degraded', message: 'LINE_CONNECTION_SUSPENDED' });
    h.note('status', { state: 'degraded', message: 'LINE_CONNECTION_SUSPENDED' });
    expect(h.log).toEqual([{ kind: 'suspended', trigger: 'suspended', instance: 'w1' }]);
    await h.poke();
    await h.advance(WATCHDOG_AUTH_WAIT_MS + WATCHDOG_POLL_STALL_MS * 2);
    expect(h.restarts).toEqual([]);
    h.note('status', { state: 'ready', message: null });
    await h.poke();
    expect(h.restarts).toEqual(['w1']);
    h.watchdog.dispose();
  });

  it('a restart restore without a login event in time gives the next restart; an automatic login event resets the sequence', async () => {
    const h = harness();
    h.sequence.nextTry('acct');
    h.watchdog.noteBound(binding('w2')); h.control.current = binding('w2');
    h.watchdog.noteReconnect(binding('w2'));
    await h.advance(RECONNECT_RESULT_WAIT_MS);
    expect(h.restarts).toEqual(['w2']);
    expect(h.log).toEqual([{ kind: 'restart', trigger: 'restart_restore', instance: 'w2' }]);
    h.watchdog.noteBound(binding('w3')); h.control.current = binding('w3');
    h.watchdog.noteReconnect(binding('w3'));
    await h.advance(RECONNECT_RESULT_WAIT_MS / 2);
    h.autoLogin('w3');
    await h.advance(RECONNECT_RESULT_WAIT_MS);
    expect(h.restarts).toEqual(['w2']);
    // The login alone is not a success: the worker must stay stable. Then the sequence is reset (next try: first delay).
    await h.advance(RECONNECT_STABLE_MS - RECONNECT_RESULT_WAIT_MS - 1);
    expect(h.sequence.nextTry('acct')).toBe(D2);
    await h.advance(RECONNECT_STABLE_MS);
    expect(h.sequence.nextTry('acct')).toBe(D1);
    h.watchdog.dispose();
  });

  it('a worker that crashes 10 s after each automatic login never resets the sequence: it stops after 5 tries with the limit notice', async () => {
    const h = harness();
    const delays: Array<number | null> = [];
    for (let index = 1; index <= 6; index += 1) {
      const instance = `w${index}`;
      h.watchdog.noteBound(binding(instance)); h.control.current = binding(instance);
      delays.push(h.sequence.nextTry('acct'));                 // the gateway restart policy takes the try of this restart
      if (delays.at(-1) === null) { h.watchdog.noteLimit('acct'); break; }
      h.watchdog.noteReconnect(binding(instance));
      await h.advance(1_000);
      h.autoLogin(instance, `auto-${index}`);
      await h.advance(10_000);                                 // the worker crashes here: the next bind clears the stable wait
    }
    expect(delays).toEqual([D1, D2, D3, D4, D5, null]);
    expect(h.limits).toEqual(['acct']);
    expect(h.sequence.stopped('acct')).toBe(true);
    await h.advance(RECONNECT_STABLE_MS * 3);
    expect(h.sequence.stopped('acct')).toBe(true);
    h.watchdog.dispose();
  });

  it('a slow healthy login (60 s after the bind) is not a failed try', async () => {
    const h = harness();
    h.sequence.nextTry('acct');
    h.watchdog.noteBound(binding('w2')); h.control.current = binding('w2');
    h.watchdog.noteReconnect(binding('w2'));
    await h.advance(60_000);
    h.autoLogin('w2');
    await h.advance(RECONNECT_RESULT_WAIT_MS * 2);
    expect(h.restarts).toEqual([]);
    h.watchdog.dispose();
  });

  it('a crash at 115 s after the login is not a success: the stable wait ends on the worker exit, and the next bind keeps the incident', async () => {
    const h = harness();
    expect(h.sequence.nextTry('acct')).toBe(D1);
    h.watchdog.noteBound(binding('w2')); h.control.current = binding('w2');
    h.watchdog.noteReconnect(binding('w2'));
    h.autoLogin('w2', 'auto-w2');
    await h.advance(115_000);
    h.watchdog.noteExit(binding('w2'));                     // the worker process exits at 115 s
    await h.advance(10_000);                                // 10 s later the replacement binds (the 120 s mark passed meanwhile)
    h.watchdog.noteBound(binding('w3')); h.control.current = binding('w3');
    expect(h.sequence.nextTry('acct')).toBe(D2);            // same incident: the second try, not the first
    h.watchdog.dispose();
  });

  it('keeps the automatic attempt id after the first login event and drops it at the next bind', async () => {
    const h = harness();
    h.watchdog.noteBound(binding('w2')); h.control.current = binding('w2');
    h.autoLogin('w2', 'auto-keep');
    expect(h.sequence.isAutomaticAttempt('acct', 'auto-keep')).toBe(true);
    h.watchdog.noteBound(binding('w3'));
    expect(h.sequence.isAutomaticAttempt('acct', 'auto-keep')).toBe(false);
    h.watchdog.dispose();
  });

  it('a loginFailure event of an automatic attempt fails the try at once', async () => {
    const h = harness();
    h.sequence.nextTry('acct');
    h.watchdog.noteBound(binding('w2')); h.control.current = binding('w2');
    h.sequence.markAutomaticAttempt('acct', 'attempt-f');
    h.watchdog.noteReconnect(binding('w2'));
    await h.advance(5_000);
    h.loginFailure('w2', 'attempt-f');
    await h.advance(0);
    expect(h.restarts).toEqual(['w2']);
    h.watchdog.dispose();
  });

  it('stops when the 5th try (a restart restore) gets no login event in time, without a further restart', async () => {
    const h = harness();
    for (let index = 0; index < 5; index += 1) h.sequence.nextTry('acct');
    h.watchdog.noteBound(binding('w2')); h.control.current = binding('w2');
    h.watchdog.noteReconnect(binding('w2'));
    await h.advance(RECONNECT_RESULT_WAIT_MS);
    expect(h.limits).toEqual(['acct']);
    expect(h.restarts).toEqual([]);
    expect(h.sequence.stopped('acct')).toBe(true);
    h.watchdog.dispose();
  });

  it('shares one sequence with the gateway restart policy: tries taken by restarts count for the watchdog restarts', async () => {
    const h = harness();
    h.watchdog.noteBound(binding('w1')); h.login();
    expect(h.sequence.nextTry('acct')).toBe(D1);      // a crash restart
    expect(h.sequence.nextTry('acct')).toBe(D2);      // a watchdog restart
    expect(h.sequence.nextTry('acct')).toBe(D3);
    expect(h.sequence.nextTry('acct')).toBe(D4);
    expect(h.sequence.nextTry('acct')).toBe(D5);
    expect(h.sequence.nextTry('acct')).toBeNull();
    // The gateway refused the 6th restart: it reports the limit, the watchdog runs the limit handling once and stays quiet.
    h.watchdog.noteLimit('acct');
    await h.poke();
    expect(h.restarts).toEqual([]);
    expect(h.limits).toEqual(['acct']);
    h.watchdog.dispose();
  });

  it('stays stopped after the limit: only a login that is not automatic starts it again and clears the sequence', async () => {
    const h = harness();
    h.watchdog.noteBound(binding('w1')); h.login();
    h.watchdog.noteLimit('acct'); h.watchdog.noteLimit('acct');
    expect(h.limits).toEqual(['acct']);
    await h.poke(); await h.advance(60 * 60_000);
    expect(h.restarts).toEqual([]);
    // The login of an automatic attempt does not end the stop state.
    h.autoLogin('w1', 'restore-1');
    await h.poke();
    expect(h.restarts).toEqual([]);
    expect(h.sequence.stopped('acct')).toBe(true);
    // A user login (QR login, manual start) does.
    h.userLogin();
    expect(h.sequence.stopped('acct')).toBe(false);
    await h.poke();
    expect(h.restarts).toEqual(['w1']);
    h.watchdog.dispose();
  });

  it('never acts for reauth_required, during a QR login, at shutdown, or for a binding that is no longer current', async () => {
    const h = harness();
    h.watchdog.noteBound(binding('w1')); h.login();
    h.control.status = 'reauth_required'; await h.poke();
    h.control.status = 'connected'; h.control.qr = true; await h.poke();
    h.control.qr = false; h.control.closing = true; await h.poke();
    h.control.closing = false; h.control.current = binding('w2'); await h.poke();
    h.control.current = null; await h.poke();
    await h.advance(WATCHDOG_AUTH_WAIT_MS + WATCHDOG_POLL_STALL_MS);
    expect(h.restarts).toEqual([]);
    expect(h.limits).toEqual([]);
    h.watchdog.dispose();
  });

  it('ignores events of an old worker instance and stops every timer on dispose', async () => {
    const h = harness();
    h.watchdog.noteBound(binding('w1')); h.login();
    h.watchdog.noteBound(binding('w2')); h.control.current = binding('w2');
    h.unknownSend('w1'); h.unknownSend('w1'); await h.advance(0);
    expect(h.restarts).toEqual([]);
    h.watchdog.dispose();
    await h.advance(WATCHDOG_AUTH_WAIT_MS + WATCHDOG_POLL_STALL_MS);
    expect(h.restarts).toEqual([]);
  });
});
