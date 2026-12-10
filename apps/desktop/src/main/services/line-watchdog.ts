/**
 * LINE account self-check (docs/architecture/line-account-session-lifecycle.md).
 *
 * The watchdog watches the worker binding of each account. It never decides that a credential is bad.
 * Triggers (per account):
 * - `unauthenticated`: the binding is not authenticated and ready 90 s after the bind (a loginFailure event fails the try at once).
 * - `send_unknown`: two consecutive sends end with an unknown outcome.
 * - `http_denied`: two consecutive HTTP 401 or 403 answers from two different operations, with no success between them.
 * - `poll_stalled`: the receive poll has no successful completion for 5 min. A quiet chat is not a trigger.
 *   A received batch counts as progress, so a batch that waits for its ack does not run into this trigger.
 * - `restart_restore`: the reconnect of an automatic worker restart got no login event in time.
 *
 * A reconnect is a saved token plus a profile read. The watchdog NEVER sends a login command to a running worker: a worker
 * accepts one login attempt, and a second attempt is refused (LOGIN_ATTEMPT_REPLACED). Every watchdog try is therefore a
 * worker restart of the captured binding. The new worker gets the saved token from the restart restore (one attempt per worker).
 * All automatic restarts of one account share ONE sequence (reconnect-sequence.ts, injected): the tries come after 3 s,
 * 5 s, 10 s, 10 s and 10 s, at most 5. The gateway restart policy takes the try (delay and count) when it schedules the
 * restart, so a restart and its reconnect are one try, whoever asked for the restart (crash, send check, watchdog).
 * A try fails on a loginFailure event, a worker exit, or no login event within `RECONNECT_RESULT_WAIT_MS` (90 s). A try succeeds
 * only when the worker stays stable for `RECONNECT_STABLE_MS` (2 min) after the login event of an automatic reconnect; only then the
 * sequence resets. A crash or an incident inside those 2 min is the next try of the same incident. A failed try gives the next restart. When the 5th try failed, the watchdog stops for the account and `onLimit`
 * runs once (degraded, desktop notice, one admin message). Nothing automatic runs then.
 * The watchdog starts again after the next successful login that is NOT automatic (QR login, manual start, startup login);
 * that login also resets the sequence.
 * The watchdog never acts during shutdown, for an account in `reauth_required`, during a QR login, for a worker that
 * suspended itself (LINE_CONNECTION_SUSPENDED; the suspension is recorded as the cause), or when the binding is not the
 * current binding. Every action runs inside the lifecycle lane, so a user stop, switch or QR login always goes first.
 */

import { RECONNECT_RESULT_WAIT_MS, RECONNECT_STABLE_MS, type ReconnectSequence } from './reconnect-sequence.js';

export type WatchdogTrigger = 'unauthenticated' | 'send_unknown' | 'http_denied' | 'poll_stalled' | 'restart_restore' | 'reconnect_limit' | 'suspended';
export type WatchdogActionKind = 'restart' | 'limit' | 'suspended';

/** The unauthenticated check waits as long as a try waits for its login event (a slow healthy login is not a failure). */
export const WATCHDOG_AUTH_WAIT_MS = RECONNECT_RESULT_WAIT_MS;
export const WATCHDOG_POLL_STALL_MS = 5 * 60_000;

export interface WatchdogBinding { accountId: string; workerInstanceId: string; controlEpoch: number }
/** The part of a worker event that the watchdog reads. */
export interface WatchdogEvent {
  type: string;
  accountId: string;
  workerInstanceId: string;
  loginAttemptId?: string;
  state?: string;
  message?: string | null;
  diagnostic?: { operation?: string | undefined; upstreamStatus?: number | undefined } | undefined;
  /** Send outcome of a `sendResult` event: 'sent', 'failed' or 'unknown'. */
  status?: string | undefined;
  /** HTTP status of a failed send (`sendResult` event). */
  upstreamStatus?: number | undefined;
}

export interface LineWatchdogDeps<B extends WatchdogBinding> {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
  isClosing(): boolean;
  currentBinding(accountId: string): Promise<B | null>;
  isAuthenticatedReady(binding: B): boolean;
  /** The stored connection status. `reauth_required` blocks every action. */
  connectionStatus(accountId: string): Promise<string | null>;
  qrLoginInProgress(accountId: string): boolean;
  /** Runs the work in the lifecycle lane (the same lane as user stop, switch and QR login). */
  serialize<T>(work: () => Promise<T>): Promise<T>;
  /** The shared reconnect sequence. */
  sequence: Pick<ReconnectSequence, 'exhausted' | 'stopped' | 'stop' | 'success' | 'reset' | 'isAutomaticAttempt' | 'clearAutomaticAttempts'>;
  /** Asks the gateway to replace the worker. The gateway restart policy counts the try. False when the binding is not the current child. */
  restart(binding: B): boolean;
  record(entry: { accountId: string; workerInstanceId: string; kind: WatchdogActionKind; trigger: WatchdogTrigger }): void;
  /** Runs once when all tries failed. The caller sets `degraded` and sends the notices. */
  onLimit(accountId: string): Promise<void>;
}

interface AccountState {
  instance: string | undefined;
  authTimer: unknown;
  pollTimer: unknown;
  /** The wait for the login event of a restart restore. */
  stageTimer: unknown;
  /** The stable wait after an automatic login. At its end the try is a success. */
  stableTimer: unknown;
  acting: boolean;
  unknownSends: number;
  lastDeniedOperation: string | undefined;
  /** A restart was requested for this instance. The next bind clears it. */
  restartRequested: boolean;
  /** The worker suspended itself. */
  suspended: boolean;
  disabled: boolean;
}

export interface LineWatchdog<B extends WatchdogBinding> {
  /** A worker binding was made (start or automatic restart). */
  noteBound(binding: B): void;
  /** The reconnect of an automatic restart was requested: wait for its login event. */
  noteReconnect(binding: B): void;
  /** The worker process of this binding exited. Ends the stable wait of its login without success. */
  noteExit(binding: WatchdogBinding): void;
  noteWorkerEvent(instance: string, event: WatchdogEvent): void;
  noteSendOutcome(report: { accountId: string; workerInstanceId: string; outcome: 'unknown' | 'definite' }): void;
  /** All tries failed in another path (gateway restart policy). Stops the watchdog of the account and runs `onLimit` once. */
  noteLimit(accountId: string): void;
  dispose(): void;
}

export function createLineWatchdog<B extends WatchdogBinding>(deps: LineWatchdogDeps<B>): LineWatchdog<B> {
  const accounts = new Map<string, AccountState>();
  /** The binding of the latest bind of each account. */
  const bindings = new Map<string, B>();
  let disposed = false;
  const stateOf = (accountId: string): AccountState => {
    let state = accounts.get(accountId);
    if (!state) {
      state = { instance: undefined, authTimer: undefined, pollTimer: undefined, stageTimer: undefined, stableTimer: undefined, acting: false,
        unknownSends: 0, lastDeniedOperation: undefined, restartRequested: false, suspended: false, disabled: false };
      accounts.set(accountId, state);
    }
    return state;
  };
  const clear = (state: AccountState, which: 'authTimer' | 'pollTimer' | 'stageTimer' | 'stableTimer') => {
    if (state[which] !== undefined) deps.clearTimer(state[which]);
    state[which] = undefined;
  };
  const resetCounters = (state: AccountState) => { state.unknownSends = 0; state.lastDeniedOperation = undefined; };
  const run = (work: () => Promise<void>) => { void work().catch(() => undefined); };
  const armPoll = (binding: B, state: AccountState) => {
    clear(state, 'pollTimer');
    if (state.suspended) return;
    state.pollTimer = deps.setTimer(() => {
      state.pollTimer = undefined;
      run(() => trigger(binding, 'poll_stalled'));
    }, WATCHDOG_POLL_STALL_MS);
  };
  const stop = (binding: B, state: AccountState, cause: WatchdogTrigger) => {
    if (state.disabled) return;
    state.disabled = true;
    deps.sequence.stop(binding.accountId);
    clear(state, 'authTimer'); clear(state, 'pollTimer'); clear(state, 'stageTimer'); clear(state, 'stableTimer');
    try { deps.record({ accountId: binding.accountId, workerInstanceId: binding.workerInstanceId, kind: 'limit', trigger: cause }); } catch { /* audit only */ }
    run(() => deps.onLimit(binding.accountId));
  };
  /** True when the binding is still the current one and no guard blocks an action. Run it inside the lifecycle lane. */
  const allowed = async (binding: B, state: AccountState): Promise<boolean> => {
    if (disposed || deps.isClosing() || state.disabled || state.suspended || deps.sequence.stopped(binding.accountId)
      || state.instance !== binding.workerInstanceId) return false;
    const current = await deps.currentBinding(binding.accountId);
    if (!current || current.workerInstanceId !== binding.workerInstanceId || current.controlEpoch !== binding.controlEpoch) return false;
    if (await deps.connectionStatus(binding.accountId) === 'reauth_required') return false;
    if (deps.qrLoginInProgress(binding.accountId)) return false;
    return !disposed && !deps.isClosing() && !state.suspended && state.instance === binding.workerInstanceId;
  };
  /** One try: replace the worker. The gateway restart policy waits the delay of the try; the restart restore reconnects. */
  const trigger = async (binding: B, cause: WatchdogTrigger): Promise<void> => {
    const state = stateOf(binding.accountId);
    if (state.acting || state.restartRequested || state.instance !== binding.workerInstanceId) return;
    state.acting = true;
    try {
      await deps.serialize(async () => {
        if (!await allowed(binding, state)) return;
        if (cause === 'unauthenticated' && deps.isAuthenticatedReady(binding)) return;
        if (deps.sequence.exhausted(binding.accountId)) { stop(binding, state, cause); return; }
        if (!deps.restart(binding)) return;
        state.restartRequested = true;
        clear(state, 'authTimer'); clear(state, 'pollTimer'); clear(state, 'stageTimer'); clear(state, 'stableTimer');
        try { deps.record({ accountId: binding.accountId, workerInstanceId: binding.workerInstanceId, kind: 'restart', trigger: cause }); } catch { /* audit only */ }
      });
    } finally { state.acting = false; }
  };

  return {
    noteBound(binding) {
      if (disposed) return;
      const state = stateOf(binding.accountId);
      // A new bind means the old worker ended (crash or restart): a login stable wait of the old worker ends without success.
      clear(state, 'authTimer'); clear(state, 'pollTimer'); clear(state, 'stageTimer'); clear(state, 'stableTimer');
      // The automatic attempt ids of the account end with the previous bind. The restore of this bind marks its own id later.
      deps.sequence.clearAutomaticAttempts(binding.accountId);
      state.instance = binding.workerInstanceId;
      bindings.set(binding.accountId, binding);
      state.restartRequested = false;
      state.suspended = false;
      resetCounters(state);
      if (state.disabled) return;
      state.authTimer = deps.setTimer(() => {
        state.authTimer = undefined;
        run(() => trigger(binding, 'unauthenticated'));
      }, WATCHDOG_AUTH_WAIT_MS);
    },
    noteExit(binding) {
      if (disposed) return;
      const state = accounts.get(binding.accountId);
      // The worker of this instance ended: its stable wait ends without success (a crash at 115 s is not a success).
      if (state && state.instance === binding.workerInstanceId) { clear(state, 'stableTimer'); clear(state, 'pollTimer'); }
    },
    noteReconnect(binding) {
      if (disposed) return;
      const state = accounts.get(binding.accountId);
      if (!state || state.disabled || state.instance !== binding.workerInstanceId) return;
      // The result wait of this try replaces the unauthenticated check (both would wait the same 90 s).
      clear(state, 'authTimer'); clear(state, 'stageTimer');
      // No login event in time: the try failed, so the next try (a restart) follows.
      state.stageTimer = deps.setTimer(() => { state.stageTimer = undefined; run(() => trigger(binding, 'restart_restore')); }, RECONNECT_RESULT_WAIT_MS);
    },
    noteWorkerEvent(instance, event) {
      if (disposed) return;
      const state = accounts.get(event.accountId);
      if (!state || state.instance !== instance || event.workerInstanceId !== instance) return;
      const binding = bindings.get(event.accountId);
      if (!binding) return;
      if (event.type === 'login') {
        // A login event ends the unauthenticated wait and the wait for a try.
        // A second login event of an attempt that already started its stable wait is not a user login.
        if (state.stableTimer !== undefined) return;
        const automatic = event.loginAttemptId !== undefined && deps.sequence.isAutomaticAttempt(event.accountId, event.loginAttemptId);
        if (state.disabled && automatic) return;
        clear(state, 'authTimer'); clear(state, 'stageTimer');
        state.suspended = false;
        resetCounters(state);
        if (automatic) {
          // The try is a success only when the worker stays stable after its login (no exit, no new incident). A crash or an
          // incident before that is the next try of the same incident: the sequence is not reset.
          state.stableTimer = deps.setTimer(() => { state.stableTimer = undefined; deps.sequence.success(event.accountId); }, RECONNECT_STABLE_MS);
        } else { deps.sequence.reset(event.accountId); state.disabled = false; }
        armPoll(binding, state);
        return;
      }
      if (event.type === 'loginFailure') {
        // A failed automatic attempt is a failed try at once. The next try (a restart) follows. The id stays until the next bind.
        const automatic = event.loginAttemptId !== undefined && deps.sequence.isAutomaticAttempt(event.accountId, event.loginAttemptId);
        if (automatic && state.stageTimer !== undefined) { clear(state, 'stageTimer'); run(() => trigger(binding, 'restart_restore')); }
        return;
      }
      if (event.type === 'status') {
        if (event.state === 'degraded' && event.message === 'LINE_CONNECTION_SUSPENDED') {
          // INTENDED (spec line-account-session-lifecycle.md §2): a worker that suspended itself because LINE kept rejecting it gets
          // NO action from the watchdog. It only writes the audit (kind 'suspended'). The worker status is already `degraded`.
          // Poll and reconnect checks stay off until the worker reports ready again.
          if (!state.suspended) {
            state.suspended = true;
            clear(state, 'authTimer'); clear(state, 'pollTimer'); clear(state, 'stageTimer');
            try { deps.record({ accountId: binding.accountId, workerInstanceId: binding.workerInstanceId, kind: 'suspended', trigger: 'suspended' }); } catch { /* audit only */ }
          }
        } else if (event.state === 'ready' && state.suspended) { state.suspended = false; armPoll(binding, state); }
        return;
      }
      // A completed poll proves the receive path works. A received batch is progress too. The poll timer only runs after a login.
      if (event.type === 'syncConfirmed' || event.type === 'batch') {
        if (event.type === 'syncConfirmed') state.lastDeniedOperation = undefined;
        if (state.pollTimer !== undefined) armPoll(binding, state);
        return;
      }
      // A failed send reports its LINE HTTP status in `sendResult.upstreamStatus`. It counts as the operation 'send'.
      const sendDenied = event.type === 'sendResult' && event.status !== 'sent';
      const status = event.type === 'sendResult' ? event.upstreamStatus : event.diagnostic?.upstreamStatus;
      // A send that LINE accepted, or refused without 401/403, is a definite answer: it clears the denied operation.
      if (event.type === 'sendResult' && (event.status === 'sent' || (event.status === 'failed' && status !== 401 && status !== 403))) {
        state.lastDeniedOperation = undefined;
      }
      if ((event.type === 'error' || sendDenied) && (status === 401 || status === 403)) {
        const operation = sendDenied ? 'send' : event.diagnostic?.operation ?? 'unknown';
        const previous = state.lastDeniedOperation;
        state.lastDeniedOperation = operation;
        if (previous !== undefined && previous !== operation) run(() => trigger(binding, 'http_denied'));
      }
    },
    noteSendOutcome(report) {
      if (disposed) return;
      const state = accounts.get(report.accountId);
      if (!state || state.instance !== report.workerInstanceId) return;
      // A definite send outcome clears only the unknown counter. `noteWorkerEvent` handles lastDeniedOperation for the same
      // `sendResult` (it runs after this call), so a failed send with 401/403 can pair with the earlier denied operation.
      if (report.outcome === 'definite') { state.unknownSends = 0; return; }
      state.unknownSends += 1;
      const current = bindings.get(report.accountId);
      if (state.unknownSends >= 2 && current) run(() => trigger(current, 'send_unknown'));
    },
    noteLimit(accountId) {
      if (disposed) return;
      const state = stateOf(accountId);
      const binding = bindings.get(accountId) ?? { accountId, workerInstanceId: state.instance ?? 'none', controlEpoch: 0 } as B;
      stop(binding, state, 'reconnect_limit');
    },
    dispose() {
      disposed = true;
      for (const state of accounts.values()) { clear(state, 'authTimer'); clear(state, 'pollTimer'); clear(state, 'stageTimer'); clear(state, 'stableTimer'); }
      accounts.clear();
      bindings.clear();
    },
  };
}
