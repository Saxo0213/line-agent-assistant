import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DirectTurnGate, TURN_MAX_WAIT_MS, TURN_MEDIA_QUIET_MS, TURN_QUIET_MAX_MS, TURN_QUIET_MIN_MS, TURN_RECHECK_MAX_MS, TURN_RECHECK_MIN_MS, type TurnVerdict } from './direct-turn-gate.js';

/** The text quiet window with `random() = 0.5`. */
const TURN_QUIET_MS = (TURN_QUIET_MIN_MS + TURN_QUIET_MAX_MS) / 2;

/** The recheck delay with `random() = 0.5`. */
const RECHECK_MID_MS = (TURN_RECHECK_MIN_MS + TURN_RECHECK_MAX_MS) / 2;

const key = { accountId: 'a', chatType: 'direct' as const, chatId: 'c' };

function setup(verdicts: TurnVerdict[]) {
  const queue = [...verdicts];
  const events: string[] = [];
  const turns: Array<readonly string[]> = [];
  const releases: Array<{ foldQueued: boolean }> = [];
  const judge = vi.fn(async () => queue.shift() ?? 'unavailable');
  const gate = new DirectTurnGate({
    judge,
    hold: () => { events.push('hold'); },
    release: (_key, options) => { events.push('release'); releases.push(options); },
    onTurn: (_key, messages) => { turns.push(messages.map((message) => message.messageId)); },
  }, { random: () => 0.5 });
  return { gate, judge, events, turns, releases };
}

describe('DirectTurnGate', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('holds on more_coming, joins the next message and starts one job when the turn is complete', async () => {
    const { gate, judge, events, turns, releases } = setup(['more_coming', 'complete']);
    gate.submit(key, { messageId: 'm1', kind: 'audio', hasJob: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(['hold']);
    gate.submit(key, { messageId: 'm2', kind: 'text', hasJob: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(judge).toHaveBeenCalledTimes(2);
    expect(events).toEqual(['hold', 'release']);
    expect(turns).toEqual([['m1', 'm2']]);
    expect(releases).toEqual([{ foldQueued: true, turnMessageIds: ['m1'] }]);
    expect(gate.isHeld(key)).toBe(false);
  });

  it('starts at once when the first answer is complete', async () => {
    const { gate, events } = setup(['complete']);
    gate.submit(key, { messageId: 'm1', kind: 'text', hasJob: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(['hold', 'release']);
  });

  it('asks again with all messages when a message comes while the question is open', async () => {
    const { gate, judge, turns } = setup(['more_coming', 'complete']);
    gate.submit(key, { messageId: 'm1', kind: 'text', hasJob: true });
    gate.submit(key, { messageId: 'm2', kind: 'text', hasJob: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(judge).toHaveBeenCalledTimes(2);
    expect(turns).toEqual([['m1', 'm2']]);
  });

  it('uses the fixed windows when Jev is unavailable: 3 to 5 s for text, 45 s for a file', async () => {
    const text = setup(['unavailable']);
    text.gate.submit(key, { messageId: 'm1', kind: 'text', hasJob: true });
    await vi.advanceTimersByTimeAsync(TURN_QUIET_MS - 1);
    expect(text.events).toEqual(['hold']);
    await vi.advanceTimersByTimeAsync(1);
    expect(text.events).toEqual(['hold', 'release']);

    const media = setup(['unavailable']);
    media.gate.submit(key, { messageId: 'f1', kind: 'file', hasJob: false });
    await vi.advanceTimersByTimeAsync(TURN_QUIET_MS);
    expect(media.events).toEqual(['hold']);
    await vi.advanceTimersByTimeAsync(TURN_MEDIA_QUIET_MS - TURN_QUIET_MS);
    expect(media.events).toEqual(['hold', 'release']);
  });

  it('restarts the quiet window with each new message', async () => {
    const { gate, events } = setup(['unavailable', 'unavailable']);
    gate.submit(key, { messageId: 'm1', kind: 'text', hasJob: true });
    await vi.advanceTimersByTimeAsync(TURN_QUIET_MS - 1_000);
    gate.submit(key, { messageId: 'm2', kind: 'text', hasJob: true });
    await vi.advanceTimersByTimeAsync(TURN_QUIET_MS - 1);
    expect(events).toEqual(['hold']);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual(['hold', 'release']);
  });

  it('starts after 60 s from the first message at the latest', async () => {
    const { gate, events } = setup(Array.from({ length: 20 }, () => 'more_coming' as const));
    gate.submit(key, { messageId: 'm1', kind: 'text', hasJob: true });
    await vi.advanceTimersByTimeAsync(30_000);
    gate.submit(key, { messageId: 'm2', kind: 'text', hasJob: true });
    await vi.advanceTimersByTimeAsync(TURN_MAX_WAIT_MS - 30_000 - 1);
    expect(events).toEqual(['hold']);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual(['hold', 'release']);
  });

  it('asks again after a random delay of 8 to 15 s and starts when the recheck is complete', async () => {
    const { gate, judge, events, turns, releases } = setup(['more_coming', 'complete']);
    gate.submit(key, { messageId: 'm1', kind: 'text', hasJob: true });
    await vi.advanceTimersByTimeAsync(RECHECK_MID_MS - 1);
    expect(judge).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['hold']);
    await vi.advanceTimersByTimeAsync(1);
    expect(judge).toHaveBeenCalledTimes(2);
    expect(judge).toHaveBeenLastCalledWith(key, { silenceSeconds: Math.round(RECHECK_MID_MS / 1000), recheck: true });
    expect(events).toEqual(['hold', 'release']);
    expect(turns).toEqual([['m1']]);
    expect(releases).toEqual([{ foldQueued: true }]);
  });

  it('schedules the next recheck when a recheck is more_coming again', async () => {
    const { gate, judge, events } = setup(['more_coming', 'more_coming', 'complete']);
    gate.submit(key, { messageId: 'm1', kind: 'text', hasJob: true });
    await vi.advanceTimersByTimeAsync(RECHECK_MID_MS);
    expect(judge).toHaveBeenCalledTimes(2);
    expect(events).toEqual(['hold']);
    await vi.advanceTimersByTimeAsync(RECHECK_MID_MS - 1);
    expect(events).toEqual(['hold']);
    await vi.advanceTimersByTimeAsync(1);
    expect(judge).toHaveBeenCalledTimes(3);
    expect(events).toEqual(['hold', 'release']);
  });

  it('starts at once when Jev is unavailable at a recheck', async () => {
    const { gate, events } = setup(['more_coming', 'unavailable']);
    gate.submit(key, { messageId: 'm1', kind: 'text', hasJob: true });
    await vi.advanceTimersByTimeAsync(RECHECK_MID_MS);
    expect(events).toEqual(['hold', 'release']);
  });

  it('cancels the pending recheck when a new message comes', async () => {
    const { gate, judge } = setup(['more_coming', 'more_coming', 'complete']);
    gate.submit(key, { messageId: 'm1', kind: 'text', hasJob: true });
    await vi.advanceTimersByTimeAsync(RECHECK_MID_MS - 1000);
    gate.submit(key, { messageId: 'm2', kind: 'text', hasJob: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(judge).toHaveBeenCalledTimes(2);
    expect(judge).toHaveBeenLastCalledWith(key, { silenceSeconds: 0, recheck: false });
    await vi.advanceTimersByTimeAsync(RECHECK_MID_MS);
    expect(judge).toHaveBeenCalledTimes(3);
  });

  it('releases at once with the mark stalled when a recheck is stalled', async () => {
    const { gate, events, releases } = setup(['more_coming', 'stalled']);
    gate.submit(key, { messageId: 'm1', kind: 'text', hasJob: true });
    await vi.advanceTimersByTimeAsync(RECHECK_MID_MS);
    expect(events).toEqual(['hold', 'release']);
    expect(releases).toEqual([{ foldQueued: true, stalled: true }]);
  });

  it('treats stalled at the first question as more_coming', async () => {
    const { gate, judge, events } = setup(['stalled', 'complete']);
    gate.submit(key, { messageId: 'm1', kind: 'text', hasJob: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(['hold']);
    await vi.advanceTimersByTimeAsync(RECHECK_MID_MS);
    expect(judge).toHaveBeenCalledTimes(2);
    expect(events).toEqual(['hold', 'release']);
  });

  it('releases with the mark stalled at the 60 s maximum after more_coming', async () => {
    const { gate, events, releases } = setup(Array.from({ length: 20 }, () => 'more_coming' as const));
    gate.submit(key, { messageId: 'm1', kind: 'text', hasJob: true });
    await vi.advanceTimersByTimeAsync(TURN_MAX_WAIT_MS);
    expect(events).toEqual(['hold', 'release']);
    expect(releases).toEqual([{ foldQueued: true, stalled: true }]);
  });

  it('releases without the mark at the maximum when no verdict is known', async () => {
    const { gate, releases } = setup(['unavailable']);
    gate.submit(key, { messageId: 'f1', kind: 'file', hasJob: false });
    await vi.advanceTimersByTimeAsync(TURN_MAX_WAIT_MS);
    expect(releases).toEqual([{ foldQueued: true, turnMessageIds: ['f1'] }]);
  });

  it('writes one log line per verdict without text or ids', async () => {
    const lines: string[] = [];
    const queue: Array<TurnVerdict | { verdict: TurnVerdict; probability: number | null }> = ['more_coming', { verdict: 'stalled', probability: 0.8 }];
    const gate = new DirectTurnGate({ judge: async () => queue.shift() ?? 'unavailable', hold: () => undefined, release: () => undefined,
      log: (line) => { lines.push(line); } }, { random: () => 0.5 });
    gate.submit(key, { messageId: 'm1', kind: 'text', hasJob: true });
    await vi.advanceTimersByTimeAsync(RECHECK_MID_MS);
    expect(lines).toEqual([
      '[turn-gate] verdict=more_coming p=-  silence=0 recheck=false held=0 action=wait',
      '[turn-gate] verdict=stalled p=0.80  silence=12 recheck=true held=12 action=release_stalled',
    ]);
  });

  it('ends the hold at once on flush (a slash command)', async () => {
    const { gate, events } = setup(['more_coming']);
    gate.submit(key, { messageId: 'm1', kind: 'text', hasJob: true });
    await vi.advanceTimersByTimeAsync(0);
    gate.flush(key);
    expect(events).toEqual(['hold', 'release']);
  });
});
