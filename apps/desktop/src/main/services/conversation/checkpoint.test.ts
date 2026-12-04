import { describe, expect, it } from 'vitest';
import { CHECKPOINT_COOLDOWN_SECONDS, CHECKPOINT_MIN_TURNS } from '@line-agent/contracts';
import { residentKey } from '../agent-resident.js';
import { createCheckpointService } from './checkpoint.js';

interface Live { key: string; turnsCompleted: number; currentJobId: string | undefined }

/** The resident processes of the bridge: the one that runs `job-1` now, and two others that run other jobs. */
function harness(options: { turns?: number; runs?: string | undefined; keyOfRunning?: string } = {}) {
  let now = 1_000_000;
  const armed: Array<{ key: string; at: number }> = [];
  const running = options.keyOfRunning ?? residentKey(['line', 'direct', 'mid-a'], 2, 'system');
  const processes: Live[] = [
    { key: residentKey(['line', 'direct', 'mid-b'], 2, 'system'), turnsCompleted: 99, currentJobId: 'job-other' },
    { key: running, turnsCompleted: options.turns ?? 40, currentJobId: 'runs' in options ? options.runs : 'job-1' },
    { key: residentKey(['ui'], 0, 'system'), turnsCompleted: 99, currentJobId: undefined },
  ];
  const service = createCheckpointService({
    residentInfos: (predicate) => processes.filter((info) => predicate(info.key)),
    arm: (armKey, at) => { armed.push({ key: armKey, at }); return true; },
    now: () => now });
  return { service, armed, running, advance: (ms: number) => { now += ms; }, now: () => now };
}

describe('checkpoint_session (port of CliTalkAgent mcp_checkpoint_session)', () => {
  it('sets the flag on the live resident process that runs the job now', async () => {
    const h = harness();
    expect(await h.service.request('job-1')).toEqual({ ok: true });
    expect(h.armed).toEqual([{ key: h.running, at: h.now() }]);
  });

  it('a room job on the resident of the shared admin chat finds that resident (the runtime binding, not the chat fields of the job row)', async () => {
    // The room job has no chat in its row; it runs on the resident with the identity of the admin direct chat.
    const adminKey = residentKey(['line', 'direct', 'mid-admin'], 5, 'system');
    const h = harness({ keyOfRunning: adminKey, runs: 'room-job-1' });
    expect(await h.service.request('room-job-1')).toEqual({ ok: true });
    expect(h.armed).toEqual([{ key: adminKey, at: h.now() }]);
  });

  it('refuses when no live resident process runs the job', async () => {
    const h = harness({ runs: undefined });
    expect(await h.service.request('job-1')).toMatchObject({ ok: false, code: 'no_resident' });
    expect(await h.service.request('job-of-nobody')).toMatchObject({ ok: false, code: 'no_resident' });
    expect(h.armed).toEqual([]);
  });

  it('refuses a process with fewer than 30 Turns and accepts exactly 30', async () => {
    const few = harness({ turns: CHECKPOINT_MIN_TURNS - 1 });
    expect(await few.service.request('job-1')).toMatchObject({ ok: false, code: 'too_few_turns' });
    expect(few.armed).toEqual([]);
    expect(CHECKPOINT_MIN_TURNS).toBe(30);
    expect(await harness({ turns: CHECKPOINT_MIN_TURNS }).service.request('job-1')).toEqual({ ok: true });
  });

  it('refuses inside 3600 s after the last executed checkpoint of the resident and accepts after it', async () => {
    const h = harness();
    expect(await h.service.request('job-1')).toEqual({ ok: true });
    // The reap executed the checkpoint: the cooldown starts there, not at the request.
    h.service.executed(['line', 'direct', 'mid-a'], h.now());
    h.advance((CHECKPOINT_COOLDOWN_SECONDS - 1) * 1000);
    expect(await h.service.request('job-1')).toMatchObject({ ok: false, code: 'cooldown' });
    h.advance(1000);
    expect(await h.service.request('job-1')).toEqual({ ok: true });
    expect(CHECKPOINT_COOLDOWN_SECONDS).toBe(3600);
  });

  it('the cooldown of one chat does not block another chat', async () => {
    const h = harness();
    h.service.executed(['line', 'direct', 'mid-other'], h.now());
    expect(await h.service.request('job-1')).toEqual({ ok: true });
  });

  it('refuses when the process was reaped between the check and the flag', async () => {
    const service = createCheckpointService({
      residentInfos: () => [{ key: residentKey(['line', 'direct', 'mid-a'], 2, 'system'), turnsCompleted: 99, currentJobId: 'job-1' }],
      arm: () => false, now: () => 1 });
    expect(await service.request('job-1')).toMatchObject({ ok: false, code: 'no_resident' });
  });
});
