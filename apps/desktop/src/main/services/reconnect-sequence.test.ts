import { describe, expect, it } from 'vitest';
import { createReconnectSequence, RECONNECT_DELAYS_MS } from './reconnect-sequence.js';

describe('reconnect sequence', () => {
  it('gives the delays 3, 5, 10, 10 and 10 s, then refuses and stops', () => {
    expect(RECONNECT_DELAYS_MS).toEqual([3_000, 5_000, 10_000, 10_000, 10_000]);
    const sequence = createReconnectSequence();
    expect([1, 2, 3, 4, 5].map(() => sequence.nextTry('a'))).toEqual([3_000, 5_000, 10_000, 10_000, 10_000]);
    expect(sequence.exhausted('a')).toBe(true);
    expect(sequence.stopped('a')).toBe(false);
    expect(sequence.nextTry('a')).toBeNull();
    expect(sequence.stopped('a')).toBe(true);
    expect(sequence.nextTry('a')).toBeNull();
  });

  it('starts again at 3 s after a success, keeps accounts apart, and a reset clears the stop state', () => {
    const sequence = createReconnectSequence();
    sequence.nextTry('a'); sequence.nextTry('a'); sequence.nextTry('b');
    sequence.success('a');
    expect(sequence.nextTry('a')).toBe(3_000);
    expect(sequence.nextTry('b')).toBe(5_000);
    for (let index = 0; index < 5; index += 1) sequence.nextTry('a');
    expect(sequence.stopped('a')).toBe(true);
    sequence.success('a');                       // a success does not end a stop state
    expect(sequence.stopped('a')).toBe(true);
    sequence.reset('a');
    expect(sequence.stopped('a')).toBe(false);
    expect(sequence.nextTry('a')).toBe(3_000);
  });

  it('allows at most 10 tries per account in a rolling hour: a flapping worker that survives 2 min each time stops at the 11th try', () => {
    let clock = 0;
    const sequence = createReconnectSequence(undefined, { now: () => clock });
    const results: Array<number | null> = [];
    for (let index = 1; index <= 11; index += 1) {
      results.push(sequence.nextTry('a'));
      clock += 3 * 60_000;                  // the worker stayed stable for more than 2 min: success
      sequence.success('a');
    }
    expect(results.slice(0, 10)).toEqual(Array(10).fill(3_000));
    expect(results[10]).toBeNull();
    expect(sequence.stopped('a')).toBe(true);
    // Another account is not affected, and a user reset clears the ceiling.
    expect(sequence.nextTry('b')).toBe(3_000);
    sequence.reset('a');
    expect(sequence.nextTry('a')).toBe(3_000);
  });

  it('frees the hourly ceiling when the tries are older than one hour', () => {
    let clock = 0;
    const sequence = createReconnectSequence(undefined, { now: () => clock });
    for (let index = 0; index < 10; index += 1) { sequence.nextTry('a'); sequence.success('a'); clock += 1_000; }
    expect(sequence.exhausted('a')).toBe(true);
    clock += 60 * 60_000;
    expect(sequence.exhausted('a')).toBe(false);
    expect(sequence.nextTry('a')).toBe(3_000);
  });

  it('keeps automatic login attempt ids per account and forgets them only when the account is cleared', () => {
    const sequence = createReconnectSequence();
    sequence.markAutomaticAttempt('a', 'x');
    // Many ids of another account never evict the id of account a.
    for (let index = 0; index < 200; index += 1) sequence.markAutomaticAttempt('b', `b-${index}`);
    expect(sequence.isAutomaticAttempt('a', 'x')).toBe(true);
    expect(sequence.isAutomaticAttempt('b', 'x')).toBe(false);
    expect(sequence.isAutomaticAttempt('a', 'y')).toBe(false);
    sequence.clearAutomaticAttempts('a');
    expect(sequence.isAutomaticAttempt('a', 'x')).toBe(false);
  });
});
