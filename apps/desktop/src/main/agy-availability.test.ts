import { describe, expect, it } from 'vitest';
import { AGY_LIMIT_COOLDOWN_MS, AgyAvailability } from './agy-availability.js';

describe('AgyAvailability', () => {
  it('keeps AGY out after a limit failure until the reset time, then lets it back', () => {
    let now = 1_000_000;
    const state = new AgyAvailability(() => now);
    expect(state.isLimited()).toBe(false);
    state.noteLimit(now + 60_000);
    expect(state.isLimited()).toBe(true);
    now += 60_001;
    expect(state.isLimited()).toBe(false);
  });
  it('uses the default cooldown without a reset time, and a successful run or quota read ends it', () => {
    let now = 5_000;
    const state = new AgyAvailability(() => now);
    state.noteLimit(null);
    now += AGY_LIMIT_COOLDOWN_MS - 1;
    expect(state.isLimited()).toBe(true);
    state.noteSuccess();
    expect(state.isLimited()).toBe(false);
  });
  it('follows a login failure and clears it with an authenticated status', () => {
    const state = new AgyAvailability();
    state.noteAuth('logged_out');
    expect(state.isLoggedOut()).toBe(true);
    state.noteAuth('authenticated');
    expect(state.isLoggedOut()).toBe(false);
  });
});
