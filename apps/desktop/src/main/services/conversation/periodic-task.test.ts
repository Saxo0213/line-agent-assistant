import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPeriodicTask } from './periodic-task.js';

const HOUR = 3_600_000;

describe('periodic task (skill tidy every day)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function harness(intervalMs: number, run: () => Promise<unknown>) {
    const logs: string[] = [];
    const state = { closing: false };
    const task = createPeriodicTask({ name: 'test task', intervalMs, run, isClosing: () => state.closing, log: (line) => { logs.push(line); } });
    return { task, logs, state };
  }

  it('runs nothing before start, runs once at start, then once for each interval', async () => {
    let runs = 0;
    const h = harness(HOUR, async () => { runs += 1; });
    await vi.advanceTimersByTimeAsync(10 * HOUR);
    expect(runs).toBe(0);
    h.task.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toBe(1);
    await vi.advanceTimersByTimeAsync(HOUR - 1);
    expect(runs).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(runs).toBe(2);
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(runs).toBe(5);
    h.task.stop();
  });

  it('the daily skill tidy runs at start and then every 24 hours with the time of the run', async () => {
    const times: number[] = [];
    const h = harness(24 * HOUR, async () => { times.push(Date.now()); });
    h.task.start();
    await vi.advanceTimersByTimeAsync(23 * HOUR);
    expect(times).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(times).toHaveLength(2);
    expect(times[1]! - times[0]!).toBe(24 * HOUR);
    h.task.stop();
  });

  it('runs one at a time: a tick skips while the run before it is not finished', async () => {
    let runs = 0;
    let release!: () => void;
    const h = harness(HOUR, () => { runs += 1; return new Promise<void>((resolve) => { release = resolve; }); });
    h.task.start();
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(runs).toBe(1);
    release();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(runs).toBe(2);
    release();
    h.task.stop();
  });

  it('logs a failure and tries again at the next tick', async () => {
    let runs = 0;
    const h = harness(HOUR, async () => { runs += 1; if (runs === 1) throw new Error('database down'); });
    h.task.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.logs).toEqual(['[conv] test task failed Error']);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(runs).toBe(2);
    expect(h.logs).toHaveLength(1);
    h.task.stop();
  });

  it('the promise of stop resolves when the run in progress ends, and at once when no run is in progress', async () => {
    let release: () => void = () => undefined;
    const h = harness(HOUR, () => new Promise<void>((resolve) => { release = resolve; }));
    await h.task.stop();
    h.task.start();
    await vi.advanceTimersByTimeAsync(0);
    let stopped = false;
    const stopping = h.task.stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(stopped).toBe(true);
  });

  it('stop ends the interval, and nothing runs while the app closes', async () => {
    let runs = 0;
    const h = harness(HOUR, async () => { runs += 1; });
    h.task.start();
    await vi.advanceTimersByTimeAsync(0);
    h.state.closing = true;
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(runs).toBe(1);
    h.state.closing = false;
    h.task.stop();
    await vi.advanceTimersByTimeAsync(5 * HOUR);
    expect(runs).toBe(1);
  });
});
