import { describe, expect, it } from 'vitest';
import type { DistillTarget } from '@line-agent/database';
import { residentKey } from '../agent-resident.js';
import { distillTargetOfResident, handleResidentReaped, type ReapedResident, type ResidentReapDeps } from './resident-reap.js';

const chatKey = (chatId: string, generation = 3) => residentKey(['line', 'direct', chatId], generation, 'system');

function harness(overrides: Partial<ResidentReapDeps> = {}) {
  const calls: string[] = [];
  const distills: DistillTarget[] = [];
  const cleared: Array<{ generation: number; session: string }> = [];
  const deps: ResidentReapDeps = {
    slimReason: () => undefined,
    clearExternalSession: async (_identity, generation, session) => { cleared.push({ generation, session }); calls.push('clear'); return true; },
    checkpointExecuted: () => { calls.push('checkpoint'); },
    distill: async (target) => { distills.push(target); calls.push('distill'); },
    audit: (detail) => { calls.push(`audit:${detail}`); },
    now: () => 1_000,
    ...overrides };
  return { deps, calls, distills, cleared };
}
const reaped = (key: string, extra: Partial<ReapedResident> = {}): ReapedResident => ({ key, turnsCompleted: 4, capturedSessionId: 'provider-session', ...extra });

describe('resident reap (idle and capacity reap)', () => {
  it('distills the Turns of a direct chat at the generation of the reaped process', async () => {
    const h = harness();
    await handleResidentReaped(reaped(chatKey('mid-a')), h.deps);
    expect(h.distills).toEqual([{ kind: 'chat', chatId: 'mid-a', provider: 'claude', generation: 3 }]);
    expect(h.calls).toEqual(['distill']);
  });

  it('an AGY resident distills and cuts the session at its own provider', async () => {
    const providers: string[] = [];
    const h = harness({ slimReason: () => 'turns', clearExternalSession: async (_identity, _generation, _session, provider) => { providers.push(provider); return true; } });
    await handleResidentReaped(reaped(residentKey(['line', 'direct', 'mid-a'], 3, 'agy', 'agy')), h.deps);
    expect(h.distills).toEqual([{ kind: 'chat', chatId: 'mid-a', provider: 'agy', generation: 3 }]);
    expect(providers).toEqual(['agy']);
  });

  it('distills the jobs of the Agent room for the room process, and nothing for a group chat or an unknown key', async () => {
    const room = harness();
    await handleResidentReaped(reaped(residentKey(['ui'], 2, 'system')), room.deps);
    expect(room.distills).toEqual([{ kind: 'room', provider: 'claude', generation: 2 }]);
    const group = harness();
    await handleResidentReaped(reaped(residentKey(['line', 'group', 'g1'], 1, 'system')), group.deps);
    await handleResidentReaped(reaped('not a resident key'), group.deps);
    expect(group.calls).toEqual([]);
    expect(distillTargetOfResident(['line', 'room', 'r1'], 1)).toBeNull();
  });

  it('Auto-Slim forgets the stored provider session id and audits it; the distill still runs', async () => {
    const h = harness({ slimReason: () => 'turns' });
    await handleResidentReaped(reaped(chatKey('mid-a')), h.deps);
    expect(h.cleared).toEqual([{ generation: 3, session: 'provider-session' }]);
    expect(h.calls).toEqual(['clear', 'audit:auto_slim:turns:cleared', 'distill']);
  });

  it('the checkpoint cuts the chain once (also with Auto-Slim), starts its cooldown, and the distill runs after the cut', async () => {
    const both = harness({ slimReason: () => 'bytes' });
    await handleResidentReaped(reaped(chatKey('mid-a'), { checkpointRequested: 500 }), both.deps);
    expect(both.cleared).toHaveLength(1);
    expect(both.calls).toEqual(['clear', 'audit:auto_slim:bytes:cleared', 'audit:checkpoint:cleared', 'checkpoint', 'distill']);
    const only = harness();
    await handleResidentReaped(reaped(chatKey('mid-a'), { checkpointRequested: 500 }), only.deps);
    expect(only.calls).toEqual(['clear', 'audit:checkpoint:cleared', 'checkpoint', 'distill']);
  });

  it('a reap without a captured provider session cuts nothing but still distills', async () => {
    const h = harness({ slimReason: () => 'turns' });
    await handleResidentReaped(reaped(chatKey('mid-a'), { capturedSessionId: undefined, checkpointRequested: 1 }), h.deps);
    expect(h.cleared).toEqual([]);
    expect(h.calls).toEqual(['checkpoint', 'distill']);
  });

  it('a cut that kept the id (the session changed) is audited as kept', async () => {
    const h = harness({ clearExternalSession: async () => false });
    await handleResidentReaped(reaped(chatKey('mid-a'), { checkpointRequested: 1 }), h.deps);
    expect(h.calls).toContain('audit:checkpoint:kept');
  });
});
