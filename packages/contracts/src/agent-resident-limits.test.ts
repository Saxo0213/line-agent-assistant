import { describe, expect, it } from 'vitest';
import { AgentResidentLimitsSchema, DEFAULT_AGENT_RESIDENT_LIMITS } from './agent-resident-limits.js';
import { IpcRequestSchema } from './ipc.js';

describe('agent resident limits', () => {
  it('accepts the defaults and the range ends', () => {
    expect(AgentResidentLimitsSchema.safeParse(DEFAULT_AGENT_RESIDENT_LIMITS).success).toBe(true);
    expect(AgentResidentLimitsSchema.safeParse({ maxResidents: 1, idleMinutes: 60 }).success).toBe(true);
  });
  it('rejects values outside 1..5 and 1..60, non-integers and extra keys', () => {
    for (const bad of [{ maxResidents: 0, idleMinutes: 10 }, { maxResidents: 6, idleMinutes: 10 }, { maxResidents: 2, idleMinutes: 0 },
      { maxResidents: 2, idleMinutes: 61 }, { maxResidents: 1.5, idleMinutes: 10 }, { maxResidents: 2, idleMinutes: 10, extra: 1 }]) {
      expect(AgentResidentLimitsSchema.safeParse(bad).success).toBe(false);
    }
    expect(IpcRequestSchema.safeParse({ type: 'setAgentResidentLimits', requestId: 'r', limits: { maxResidents: 6, idleMinutes: 10 } }).success).toBe(false);
    expect(IpcRequestSchema.safeParse({ type: 'setAgentResidentLimits', requestId: 'r', limits: { maxResidents: 3, idleMinutes: 10 } }).success).toBe(true);
  });
});
