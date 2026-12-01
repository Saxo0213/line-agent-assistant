import { describe, expect, it, vi } from 'vitest';
import type { PendingTodo, TodoJudgeContext } from '@line-agent/database';
import { composeTodoJudgePrompt, parseTodoVerdict, TODO_JUDGE_FAILED_REASON, TodoJudgeService } from './todo-judge-service.js';

const at = new Date('2026-12-01T02:30:00.000Z');
const context = (text = 'please check'): TodoJudgeContext => ({
  candidate: { senderId: 'u-alice', senderName: 'Alice', text, occurredAt: at },
  quoted: { senderId: 'u-admin', senderName: 'Boss', text: 'who can check?', occurredAt: at },
  before: [{ senderId: 'u-bob', senderName: null, text: 'x'.repeat(400), occurredAt: at }],
});

function setup(answer: (call: number) => Promise<string>) {
  const pending: PendingTodo[] = ['t1', 't2'].map((id) => ({ todoId: id, accountId: 'agent', chatType: 'group', chatId: 'g', sourceMessageId: id }));
  const settled: Array<[string, boolean, string | null]> = [];
  let calls = 0;
  const judge = vi.fn(async () => answer(++calls));
  const service = new TodoJudgeService({
    store: {
      nextPending: async (exclude = []) => pending.find((todo) => !settled.some(([id]) => id === todo.todoId) && !exclude.includes(todo.todoId)) ?? null,
      judgeContext: async () => context(),
      settleJudged: async (id, isTodo, reason) => { settled.push([id, isTodo, reason]); return true; },
    },
    judge, timeoutMs: 50, onSettled: vi.fn() });
  return { service, settled, judge };
}

describe('todo judge', () => {
  it('parses a strict verdict only', () => {
    expect(parseTodoVerdict('{"todo": true, "reason": "asks"}')).toEqual({ todo: true, reason: 'asks' });
    expect(parseTodoVerdict('text {"todo": false} text')).toEqual({ todo: false, reason: '' });
    expect(parseTodoVerdict('{"todo": "yes"}')).toBeNull();
    expect(parseTodoVerdict('no json')).toBeNull();
  });

  it('puts the messages in one data block and cuts each text to 300 characters', () => {
    const prompt = composeTodoJudgePrompt(context());
    expect(prompt.startsWith('<data>')).toBe(true);
    expect(prompt).toContain('[Alice] 10:30 please check');
    expect(prompt).toContain('[被回覆的主要管理者訊息]');
    expect(prompt).toContain('[Boss] 10:30 who can check?');
    expect(prompt).toContain(`${'x'.repeat(300)}…`);
    expect(prompt).not.toContain('x'.repeat(301));
  });

  it('decides the pending todos one at a time and fails open on a bad answer', async () => {
    const { service, settled, judge } = setup(async (call) => call === 1 ? '{"todo": false, "reason": "banter"}' : 'not json');
    service.kick();
    await service.whenIdle();
    expect(judge).toHaveBeenCalledTimes(2);
    expect(settled).toEqual([['t1', false, 'banter'], ['t2', true, TODO_JUDGE_FAILED_REASON]]);
  });

  it('fails open on a timeout and when no judge exists', async () => {
    const slow = setup(() => new Promise<string>(() => undefined));
    slow.service.kick();
    await slow.service.whenIdle();
    expect(slow.settled.map(([, isTodo, reason]) => [isTodo, reason])).toEqual([[true, TODO_JUDGE_FAILED_REASON], [true, TODO_JUDGE_FAILED_REASON]]);
    const settled: Array<[string, boolean, string | null]> = [];
    const none = new TodoJudgeService({ store: { nextPending: async (exclude = []) => exclude.length ? null : { todoId: 'x', accountId: 'a', chatType: 'group', chatId: 'g', sourceMessageId: 'm' },
      judgeContext: async () => context(), settleJudged: async (id, isTodo, reason) => { settled.push([id, isTodo, reason]); return true; } } });
    none.kick();
    await none.whenIdle();
    expect(settled).toEqual([['x', true, TODO_JUDGE_FAILED_REASON]]);
  });
});
