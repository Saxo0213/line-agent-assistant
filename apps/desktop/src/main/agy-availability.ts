/** Default time that a limited AGY stays out of the router when the failure names no reset time. */
export const AGY_LIMIT_COOLDOWN_MS = 30 * 60 * 1000;

/**
 * Availability of AGY for the failover router. AGY has no account source, so the quota state table (keyed by account source) holds no row
 * for it. This object keeps the state in memory:
 * - A login failure (`AUTH_REQUIRED` of a run) marks AGY as logged out until a run completes.
 * - A limit failure keeps AGY out of the router until the reset time, or for the default cooldown, or until the next successful run or
 *   successful quota read.
 */
export class AgyAvailability {
  private loggedOut = false;
  private limitedUntil = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** The status that the provider auth listener reports for AGY. */
  noteAuth(status: 'not_installed' | 'logged_out' | 'authenticated' | 'error'): void {
    if (status === 'logged_out') this.loggedOut = true;
    else if (status === 'authenticated') this.noteSuccess();
  }

  /** A limit failure of an AGY run. `resetAtMs` is the reset time when the failure names one. */
  noteLimit(resetAtMs?: number | null): void {
    const fallback = this.now() + AGY_LIMIT_COOLDOWN_MS;
    this.limitedUntil = resetAtMs !== undefined && resetAtMs !== null && Number.isFinite(resetAtMs) && resetAtMs > this.now() ? resetAtMs : fallback;
  }

  /** A completed run or a successful quota read. */
  noteSuccess(): void {
    this.loggedOut = false;
    this.limitedUntil = 0;
  }

  isLoggedOut(): boolean { return this.loggedOut; }

  isLimited(): boolean { return this.now() < this.limitedUntil; }
}
