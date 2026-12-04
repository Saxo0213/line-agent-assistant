import { describe, expect, it } from 'vitest';
import { createRestartGate, RESTART_GATE_SLOW_MS } from './restart-gate.js';

function harness(failures: Record<string, number>) {
  const calls: string[] = [];
  const delays: number[] = [];
  const scheduled: Array<() => void> = [];
  let opened = 0;
  const step = (name: string) => ({ name, run: async () => {
    calls.push(name);
    if ((failures[name] ?? 0) > 0) { failures[name] = failures[name]! - 1; throw new Error('database down'); }
  } });
  const gate = createRestartGate({
    steps: [step('pending_turns'), step('settle'), step('recover')],
    onOpen: () => { opened += 1; },
    isClosing: () => false,
    schedule: (run, delayMs) => { delays.push(delayMs); scheduled.push(run); },
    log: () => undefined,
    random: () => 0 });
  return { gate, calls, delays, scheduled, opened: () => opened };
}

describe('restart gate', () => {
  it('runs the steps in order and opens once after the last one', async () => {
    const h = harness({});
    await h.gate.run();
    await h.gate.run();
    expect(h.calls).toEqual(['pending_turns', 'settle', 'recover']);
    expect(h.gate.isOpen()).toBe(true);
    expect(h.opened()).toBe(1);
  });

  it('a failed step keeps the gate closed, is retried from that step on, and the gate opens only after success', async () => {
    const h = harness({ settle: 2 });
    await h.gate.run();
    expect(h.gate.isOpen()).toBe(false);
    expect(h.opened()).toBe(0);
    expect(h.delays).toEqual([3_000]);
    h.scheduled.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(h.gate.isOpen()).toBe(false);
    h.scheduled.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 5));
    // The finished step `pending_turns` does not run again.
    expect(h.calls).toEqual(['pending_turns', 'settle', 'settle', 'settle', 'recover']);
    expect(h.gate.isOpen()).toBe(true);
    expect(h.opened()).toBe(1);
  });

  it('a failed afterOpen step (the scan of the queued jobs) is retried alone until it works; the gate does not open again', async () => {
    const calls: string[] = [];
    const delays: number[] = [];
    const scheduled: Array<() => void> = [];
    let opened = 0;
    let scanFailures = 2;
    const gate = createRestartGate({
      steps: [{ name: 'settle', run: async () => { calls.push('settle'); } }],
      onOpen: () => { opened += 1; },
      afterOpen: [{ name: 'queued_jobs', run: async () => {
        calls.push('scan');
        if (scanFailures > 0) { scanFailures -= 1; throw new Error('database down'); }
      } }],
      isClosing: () => false,
      schedule: (run, delayMs) => { delays.push(delayMs); scheduled.push(run); },
      log: () => undefined,
      random: () => 0 });
    await gate.run();
    // The gate is open although the scan failed.
    expect(gate.isOpen()).toBe(true);
    expect(delays).toEqual([3_000]);
    scheduled.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 5));
    scheduled.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(calls).toEqual(['settle', 'scan', 'scan', 'scan']);
    expect(opened).toBe(1);
    // After the success nothing is scheduled and a new call changes nothing.
    await gate.run();
    expect(scheduled).toHaveLength(0);
    expect(calls).toHaveLength(4);
  });

  it('a failed afterOpen step is not retried after the shutdown started', async () => {
    let closing = false;
    const scheduled: Array<() => void> = [];
    const gate = createRestartGate({
      steps: [],
      onOpen: () => undefined,
      afterOpen: [{ name: 'queued_jobs', run: async () => { closing = true; throw new Error('database down'); } }],
      isClosing: () => closing,
      schedule: (run) => { scheduled.push(run); },
      log: () => undefined });
    await gate.run();
    expect(scheduled).toHaveLength(0);
  });

  it('retries slowly after 5 fast failures', async () => {
    const h = harness({ recover: 7 });
    await h.gate.run();
    for (let index = 0; index < 6; index += 1) {
      h.scheduled.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(h.delays.slice(0, 5).every((delay) => delay === 3_000)).toBe(true);
    expect(h.delays[5]).toBe(RESTART_GATE_SLOW_MS);
    expect(h.gate.isOpen()).toBe(false);
  });
});
