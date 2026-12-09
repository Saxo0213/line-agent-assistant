/**
 * One shared sequence of automatic reconnects per account (docs/architecture/line-account-session-lifecycle.md).
 * A reconnect is a saved token plus a profile read. It is not a new LINE login.
 * All automatic reconnects of one account share this sequence: the reconnect of a worker restart, the watchdog reconnect,
 * the watchdog restart and the 90 s unauthenticated check. On an incident the system tries at the delays 3 s, 5 s, 10 s, 10 s
 * and 10 s after the failure: at most 5 tries. A try fails on a loginFailure event, a worker exit, or no login event within
 * `RECONNECT_RESULT_WAIT_MS`. A try succeeds only when the worker stays stable for `RECONNECT_STABLE_MS` after its login
 * (no exit, no new incident); a crash in that time is the next try of the same incident. A success resets the sequence.
 * After 5 failed tries the sequence is stopped: no automatic reconnect and no automatic restart runs for the
 * account until a user action (QR login, manual start) ends with a login that is not automatic.
 * The app startup login and user actions do not count. The state is in memory only. The facade creates one object and
 * injects it into the account lifecycle, the watchdog and the worker gateway restart policy.
 */

export const RECONNECT_DELAYS_MS: readonly number[] = [3_000, 5_000, 10_000, 10_000, 10_000];
/** How long a try waits for the login event before it counts as failed (a slow healthy login can take more than 30 s). */
export const RECONNECT_RESULT_WAIT_MS = 90_000;
/** A try succeeds only when the worker stays stable this long after its login (no exit, no new incident). */
export const RECONNECT_STABLE_MS = 120_000;

export interface ReconnectSequence {
  /** Takes the next try. Gives the delay in ms before it, or null when all tries failed (the sequence is stopped then). */
  nextTry(accountId: string): number | null;
  /** True when all 5 tries are taken, or the ceiling of 10 tries in the last hour is reached. The failure of the last try stops the sequence. */
  exhausted(accountId: string): boolean;
  /** True after the last try failed or `stop` ran. No automatic reconnect or restart may run. */
  stopped(accountId: string): boolean;
  stop(accountId: string): void;
  /** A try succeeded (automatic login event): the sequence starts again at the first delay. */
  success(accountId: string): void;
  /** A user action ended with a login that is not automatic: the sequence is clear and not stopped. */
  reset(accountId: string): void;
  /** Marks a login attempt of the account as automatic, so its login event does not count as a user login. */
  markAutomaticAttempt(accountId: string, loginAttemptId: string): void;
  isAutomaticAttempt(accountId: string, loginAttemptId: string): boolean;
  /** Forgets the ids of the account. Called at the next bind of the account, not at the first login event. */
  clearAutomaticAttempts(accountId: string): void;
}

/** Ceiling: at most this many automatic tries per account in a rolling hour. A success does not clear it (it stops a flapping worker). */
export const RECONNECT_MAX_PER_HOUR = 10;
const HOUR_MS = 60 * 60_000;

export function createReconnectSequence(delays: readonly number[] = RECONNECT_DELAYS_MS,
  options: { now?: () => number; maxPerHour?: number } = {}): ReconnectSequence {
  const now = options.now ?? (() => Date.now());
  const maxPerHour = options.maxPerHour ?? RECONNECT_MAX_PER_HOUR;
  const taken = new Map<string, number>();
  const stoppedAccounts = new Set<string>();
  /** Times of the tries of each account in the last hour. */
  const hourly = new Map<string, number[]>();
  /** Automatic login attempt ids per account. They stay until the next bind of the account (clearAutomaticAttempts). */
  const automatic = new Map<string, Set<string>>();
  const count = (accountId: string) => taken.get(accountId) ?? 0;
  const inHour = (accountId: string): number[] => {
    const since = now() - HOUR_MS;
    const kept = (hourly.get(accountId) ?? []).filter((at) => at > since);
    hourly.set(accountId, kept);
    return kept;
  };
  return {
    nextTry(accountId) {
      if (stoppedAccounts.has(accountId)) return null;
      const used = count(accountId);
      const recent = inHour(accountId);
      if (used >= delays.length || recent.length >= maxPerHour) { stoppedAccounts.add(accountId); return null; }
      taken.set(accountId, used + 1);
      recent.push(now());
      return delays[used]!;
    },
    exhausted: (accountId) => count(accountId) >= delays.length || inHour(accountId).length >= maxPerHour,
    stopped: (accountId) => stoppedAccounts.has(accountId),
    stop(accountId) { stoppedAccounts.add(accountId); },
    success(accountId) { if (!stoppedAccounts.has(accountId)) taken.delete(accountId); },
    reset(accountId) { taken.delete(accountId); stoppedAccounts.delete(accountId); hourly.delete(accountId); },
    markAutomaticAttempt(accountId, loginAttemptId) {
      const ids = automatic.get(accountId) ?? new Set<string>();
      automatic.set(accountId, ids);
      ids.add(loginAttemptId);
      // Ids of workers that died with an open attempt stay; only the oldest id of THIS account leaves, never an id of another account.
      if (ids.size > 8) ids.delete(ids.values().next().value as string);
    },
    isAutomaticAttempt: (accountId, loginAttemptId) => automatic.get(accountId)?.has(loginAttemptId) ?? false,
    clearAutomaticAttempts(accountId) { automatic.delete(accountId); },
  };
}
