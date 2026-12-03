import { describe, expect, it, vi } from 'vitest';
import type { Todo, TodoSettableStatus } from '@line-agent/contracts';
import { parseTodoCommand, parseTodoNumbers, TodoCommandService } from './todo-command.js';

const key = { accountId: 'a', chatType: 'direct' as const, chatId: 'admin' };
const todo = (id: string, createdAt: string, text: string, status: Todo['status'] = 'open'): Todo => ({
  todoId: id, accountId: 'a', chatType: 'group', chatId: 'g', chatTitle: '專案群', sourceMessageId: id, senderId: 'u', senderName: 'Alice',
  source: 'mention', scheduleId: null, jobId: null, text, status, judgeReason: null, createdAt, updatedAt: createdAt, closedAt: null, pinnedAt: null });

describe('todo command parse', () => {
  it('parses numbers separated by spaces and commas, and ranges', () => {
    expect(parseTodoNumbers('1 3')).toEqual([1, 3]);
    expect(parseTodoNumbers('1,2，3、4-6')).toEqual([1, 2, 3, 4, 5, 6]);
    expect(parseTodoNumbers('2-4 3')).toEqual([2, 3, 4]);
    for (const bad of ['', 'a', '0', '5-3', '1-', '1.5']) expect(parseTodoNumbers(bad), bad).toBeNull();
    expect(parseTodoCommand('/待辦')).toEqual({ type: 'todo_list' });
    expect(parseTodoCommand('/TODO 完成 1 3')).toEqual({ type: 'todo_set', status: 'done', numbers: [1, 3] });
    expect(parseTodoCommand('/todo Ignore 2-3')).toEqual({ type: 'todo_set', status: 'dismissed', numbers: [2, 3] });
    expect(parseTodoCommand('/待辦 忽略')).toEqual({ type: 'todo_usage' });
    expect(parseTodoCommand('/待辦 x 1')).toEqual({ type: 'todo_usage' });
    expect(parseTodoCommand('/todolist')).toBeNull();
  });
});

describe('todo command flow', () => {
  it('lists open todos oldest first, then completes the chosen numbers', async () => {
    const rows = new Map<string, Todo>([
      ['t2', todo('t2', '2026-12-02T02:30:00.000Z', 'second')],
      ['t1', todo('t1', '2026-12-01T01:05:00.000Z', 'first')],
      ['t3', todo('t3', '2026-12-02T03:00:00.000Z', 'third')],
    ]);
    const updates: Array<[string, TodoSettableStatus]> = [];
    const onChanged = vi.fn();
    const service = new TodoCommandService({ onChanged, now: () => 1_000, store: {
      list: async () => [...rows.values()].filter((row) => row.status === 'open').reverse(),
      get: async (id) => rows.get(id) ?? null,
      update: async (id, status) => { updates.push([id, status]); rows.set(id, { ...rows.get(id)!, status }); return rows.get(id)!; } } });
    expect(await service.execute(key, { type: 'todo_set', status: 'done', numbers: [1] })).toBe('清單已過期，請先輸入 /待辦');
    expect(await service.execute(key, { type: 'todo_list' })).toBe([
      '待辦（未完成 3 件）',
      '1. 專案群｜Alice｜12/1 09:05｜first',
      '2. 專案群｜Alice｜12/2 10:30｜second',
      '3. 專案群｜Alice｜12/2 11:00｜third',
      '輸入 /待辦 完成 1 3 或 /待辦 忽略 2-4',
    ].join('\n'));
    expect(await service.execute(key, { type: 'todo_set', status: 'done', numbers: [1, 3, 9] })).toBe('已完成 2 件：1、3\n找不到編號：9');
    expect(updates).toEqual([['t1', 'done'], ['t3', 'done']]);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(await service.execute(key, { type: 'todo_set', status: 'dismissed', numbers: [1, 2] })).toBe('已忽略 1 件：2\n已處理過：1');
  });
});
