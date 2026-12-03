import { describe, expect, it, vi } from 'vitest';
import { wakeRulesMatchedTasks, type TaskRulesWakeStore } from './task-drift.js';

const source = { accountId: 'agent', chatType: 'group', chatId: 'ha', messageId: 'm1' };

/** A fake store that keeps the message ids per task, like the duplicate check of addMessageWake. */
function fakeStore(matches: Array<{ taskId: string; triggerId: string }>, seen: Record<string, string[]> = {}): TaskRulesWakeStore & { wakes: string[] } {
  const wakes: string[] = [];
  return {
    wakes,
    matchStoredMessage: vi.fn(async () => matches),
    addMessageWake: vi.fn(async (taskId: string) => {
      if (seen[taskId]?.includes(source.messageId)) return null;
      (seen[taskId] ??= []).push(source.messageId);
      wakes.push(taskId);
      return {} as never;
    }),
  } as unknown as TaskRulesWakeStore & { wakes: string[] };
}

describe('wakeRulesMatchedTasks', () => {
  it('wakes the task that the rules match when Jev says none', async () => {
    const store = fakeStore([{ taskId: 't2', triggerId: 'trig' }]);
    expect(await wakeRulesMatchedTasks(store, source, { kind: 'none' } as never, false)).toEqual(['t2']);
    expect(store.addMessageWake).toHaveBeenCalledWith('t2', source, { triggerId: 'trig', judge: { by: 'rules' }, triggerNotAfterMessage: false });
  });

  it('does not wake the same task two times for one message', async () => {
    const store = fakeStore([{ taskId: 't2', triggerId: 'trig' }]);
    // Jev already woke t2: skipped without a call.
    expect(await wakeRulesMatchedTasks(store, source, { kind: 'task', taskId: 't2', probability: 0.9 } as never, false)).toEqual([]);
    expect(store.addMessageWake).not.toHaveBeenCalled();
    // A repeat of the same message: the duplicate check of the repository returns null.
    expect(await wakeRulesMatchedTasks(store, source, { kind: 'none' } as never, false)).toEqual(['t2']);
    expect(await wakeRulesMatchedTasks(store, source, { kind: 'none' } as never, false)).toEqual([]);
    expect(store.wakes).toEqual(['t2']);
  });
});
