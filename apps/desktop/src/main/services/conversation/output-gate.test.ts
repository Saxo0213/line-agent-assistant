import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  generation: null as null | { sessionId: string; status: string; absorbedVersion: number },
  blockers: [] as unknown[],
}));
vi.mock('@line-agent/database', () => ({
  latestGeneration: vi.fn(async () => state.generation),
  outputBlockersAfter: vi.fn(async () => state.blockers),
}));

import { OutputGate, OUTPUT_GATE_TIMEOUT_MS } from './output-gate.js';

const pool = { query: vi.fn(), connect: vi.fn(async () => ({ query: vi.fn(), release: vi.fn() })) } as never;

describe('OutputGate', () => {
  beforeEach(() => { state.generation = null; state.blockers = []; });

  it('sends for a job without a generation and does not wait', async () => {
    const settle = vi.fn(async () => undefined);
    expect(await new OutputGate({ pool, settle }).check('job')).toBe('send');
    expect(settle).not.toHaveBeenCalled();
  });

  it('drops when the newest generation is not active', async () => {
    for (const status of ['replanned', 'cancelled', 'failed', 'completed']) {
      state.generation = { sessionId: 's', status, absorbedVersion: 1 };
      expect(await new OutputGate({ pool }).check('job')).toBe('drop');
    }
  });

  it('sends for an active generation without blocking messages, after it waited for settle with the 5 s limit', async () => {
    state.generation = { sessionId: 's', status: 'active', absorbedVersion: 1 };
    const settle = vi.fn(async () => undefined);
    expect(await new OutputGate({ pool, settle, now: () => 0 }).check('job')).toBe('send');
    expect(settle).toHaveBeenCalledWith('s', OUTPUT_GATE_TIMEOUT_MS);
  });

  it('decides on the state after settle: a generation replanned while it waited drops', async () => {
    state.generation = { sessionId: 's', status: 'active', absorbedVersion: 1 };
    const settle = async () => { state.generation = { sessionId: 's', status: 'replanned', absorbedVersion: 1 }; };
    expect(await new OutputGate({ pool, settle }).check('job')).toBe('drop');
  });

  it('waits again while a message blocks, and sends once it has a verdict', async () => {
    state.generation = { sessionId: 's', status: 'active', absorbedVersion: 1 };
    state.blockers = [{ version: 2 }];
    let calls = 0;
    const settle = vi.fn(async () => { calls += 1; if (calls === 2) state.blockers = []; });
    expect(await new OutputGate({ pool, settle, sleep: async () => undefined }).check('job')).toBe('send');
    expect(settle).toHaveBeenCalledTimes(2);
  });

  it('sends at the deadline when a message still blocks', async () => {
    state.generation = { sessionId: 's', status: 'active', absorbedVersion: 1 };
    state.blockers = [{ version: 2 }];
    let clock = 0;
    const settle = vi.fn(async (_sessionId: string, _timeoutMs: number) => undefined);
    const sleep = async (ms: number) => { clock += ms; };
    const gate = new OutputGate({ pool, settle, now: () => clock, sleep });
    expect(await gate.check('job')).toBe('send');
    expect(clock).toBe(OUTPUT_GATE_TIMEOUT_MS);
    // Every wait got only the time that was left.
    const waits = settle.mock.calls.map((call) => call[1]);
    expect(waits[0]).toBe(OUTPUT_GATE_TIMEOUT_MS);
    expect(waits.every((ms, index) => index === 0 || ms < OUTPUT_GATE_TIMEOUT_MS)).toBe(true);
  });
});
