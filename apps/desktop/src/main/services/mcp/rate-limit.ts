export const RATE_LIMIT_WINDOW_MS = 60_000;

/** One fixed bucket limits all requests that call it. */
export class FixedWindowRateLimiter {
  private times: number[] = [];

  constructor(
    private readonly limitPerWindow: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  tryTake(): boolean {
    const now = this.now();
    const cutoff = now - this.windowMs;
    this.times = this.times.filter((ts) => ts > cutoff);
    if (this.times.length >= this.limitPerWindow) return false;
    this.times.push(now);
    return true;
  }

  reset(): void {
    this.times = [];
  }
}
