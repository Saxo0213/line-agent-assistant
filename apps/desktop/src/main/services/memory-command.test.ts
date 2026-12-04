import { describe, expect, it } from 'vitest';
import { MEMORY_COMMAND_EMPTY, MEMORY_COMMAND_USAGE, MEMORY_LIST_LIMIT, executeMemoryCommand, parseMemoryCommand, type MemoryCommandStore } from './memory-command.js';

const ID = '3f2b8c1e-5a4d-4e6f-9b7a-1c2d3e4f5a6b';

/** A store that keeps memories per principal; archive hides only a memory of the same principal. */
function fakeStore(initial: Record<string, Array<{ id: string; text: string }>>): MemoryCommandStore & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async list(principalId, limit, offset) { calls.push(`list:${principalId}:${limit}:${offset}`); return (initial[principalId] ?? []).slice(offset, offset + limit); },
    async count(principalId) { return (initial[principalId] ?? []).length; },
    async archive(principalId, id) {
      calls.push(`archive:${principalId}:${id}`);
      const rows = initial[principalId] ?? [];
      const index = rows.findIndex((row) => row.id === id);
      if (index < 0) return false;
      rows.splice(index, 1);
      return true;
    },
  };
}

describe('/記憶', () => {
  it('parses the list, the archive and the usage forms', () => {
    expect(parseMemoryCommand('/記憶')).toEqual({ type: 'memory_list' });
    expect(parseMemoryCommand(`/記憶 封存 ${ID.toUpperCase()}`)).toEqual({ type: 'memory_archive', id: ID });
    expect(parseMemoryCommand('/記憶 封存')).toEqual({ type: 'memory_usage' });
    expect(parseMemoryCommand('/記憶 封存 abc')).toEqual({ type: 'memory_usage' });
    expect(parseMemoryCommand('/記憶 2')).toEqual({ type: 'memory_list', page: 2 });
    expect(parseMemoryCommand('/記憶 0')).toEqual({ type: 'memory_usage' });
    expect(parseMemoryCommand('/記憶 1.5')).toEqual({ type: 'memory_usage' });
    expect(parseMemoryCommand('/記憶體')).toBeNull();
    expect(parseMemoryCommand('記憶')).toBeNull();
  });

  it('lists the memories of the principal as `[id] text`, newest first, at most 20, with the text on one line', async () => {
    const rows = Array.from({ length: 25 }, (_, n) => ({ id: `id-${n}`, text: n === 0 ? '第一行\n第二行' : `記憶 ${n}` }));
    const store = fakeStore({ 'acct:alice': rows, 'acct:bob': [{ id: 'bob-secret', text: 'bob 的事' }] });
    const reply = await executeMemoryCommand(store, 'acct:alice', { type: 'memory_list' });
    expect(store.calls).toEqual([`list:acct:alice:${MEMORY_LIST_LIMIT}:0`]);
    expect(reply.split('\n')[0]).toBe('記憶（第 1 頁／共 2 頁，最新在前）');
    expect(reply).toContain('[id-0] 第一行 第二行');
    expect(reply).toContain('[id-19] 記憶 19');
    expect(reply).not.toContain('id-20');
    expect(reply).not.toContain('bob');
  });

  it('shows another page with `/記憶 <頁碼>` and refuses a page after the last one', async () => {
    const rows = Array.from({ length: 25 }, (_, n) => ({ id: `id-${n}`, text: `記憶 ${n}` }));
    const store = fakeStore({ 'acct:alice': rows });
    const second = await executeMemoryCommand(store, 'acct:alice', { type: 'memory_list', page: 2 });
    expect(store.calls).toEqual([`list:acct:alice:${MEMORY_LIST_LIMIT}:20`]);
    expect(second.split('\n')[0]).toBe('記憶（第 2 頁／共 2 頁，最新在前）');
    expect(second).toContain('[id-20] 記憶 20');
    expect(second).toContain('[id-24] 記憶 24');
    expect(second).not.toContain('id-19');
    expect(await executeMemoryCommand(store, 'acct:alice', { type: 'memory_list', page: 3 })).toBe('沒有第 3 頁，記憶共 2 頁');
  });

  it('says so when the person has no memory', async () => {
    expect(await executeMemoryCommand(fakeStore({}), 'acct:alice', { type: 'memory_list' })).toBe(MEMORY_COMMAND_EMPTY);
  });

  it('archives a memory of the principal only', async () => {
    const store = fakeStore({ 'acct:alice': [{ id: ID, text: 'alice 的事' }], 'acct:bob': [{ id: 'bob-1', text: 'bob 的事' }] });
    // Bob names the id of Alice: nothing is archived.
    expect(await executeMemoryCommand(store, 'acct:bob', { type: 'memory_archive', id: ID })).toContain('找不到這筆記憶');
    expect(await executeMemoryCommand(store, 'acct:alice', { type: 'memory_archive', id: ID })).toBe(`已封存記憶 [${ID}]`);
    expect(await executeMemoryCommand(store, 'acct:alice', { type: 'memory_list' })).toBe(MEMORY_COMMAND_EMPTY);
    expect(store.calls.filter((call) => call.startsWith('archive:acct:bob'))).toHaveLength(1);
  });

  it('answers a malformed command with the usage and touches nothing', async () => {
    const store = fakeStore({});
    expect(await executeMemoryCommand(store, 'acct:alice', { type: 'memory_usage' })).toBe(MEMORY_COMMAND_USAGE);
    expect(store.calls).toEqual([]);
  });
});
