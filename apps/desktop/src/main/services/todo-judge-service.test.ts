import { describe, expect, it, vi } from 'vitest';
import type { PendingTodo, TodoJudgeContext } from '@line-agent/database';
import { composeTodoJudgePrompt, composeTodoMergePrompt, parseTodoMergeVerdict, parseTodoVerdict, TODO_JUDGE_FAILED_REASON, TodoJudgeService } from './todo-judge-service.js';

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

  it('parses a strict merge verdict only', () => {
    expect(parseTodoMergeVerdict('{"same": true, "summary": "Alice：sign\\nthe form"}')).toEqual({ same: true, summary: 'Alice：sign the form' });
    expect(parseTodoMergeVerdict('{"same": false}')).toEqual({ same: false, summary: '' });
    expect(parseTodoMergeVerdict('{"same": true, "summary": "  "}')).toBeNull();
    expect(parseTodoMergeVerdict('{"same": "yes", "summary": "x"}')).toBeNull();
    expect(parseTodoMergeVerdict('{"same": false, "summary": 3}')).toBeNull();
    expect(parseTodoMergeVerdict('no json')).toBeNull();
  });

  it('puts the group messages and the new message in one data block', () => {
    const prompt = composeTodoMergePrompt({ existing: [context('first').candidate, context('second').candidate], candidate: context('third').candidate });
    expect(prompt.startsWith('<data>')).toBe(true);
    expect(prompt).toMatch(/\[Alice\] 10:30 first\n\[Alice\] 10:30 second\n\n\[新訊息\]\n\[Alice\] 10:30 third\n<\/data>/);
  });

  it('merges only on same:true from the CLI judge and leaves the todo open otherwise', async () => {
    const run = async (answers: Array<string | Error>) => {
      const merged: Array<[string, string, string]> = [];
      const prompts: string[] = [];
      let call = 0;
      const service = new TodoJudgeService({
        store: {
          nextPending: async (exclude = []) => exclude.length ? null : { todoId: 't1', accountId: 'agent', chatType: 'group', chatId: 'g', sourceMessageId: 'm' },
          judgeContext: async () => context(),
          settleJudged: async () => true,
          mergeContext: async () => ({ existingTodoId: 'old', existing: [context('first').candidate], candidate: context('again').candidate }),
          mergeTodo: async (id, existing, summary) => { merged.push([id, existing, summary]); return true; },
        },
        judge: async ({ prompt }) => { prompts.push(prompt); const answer = answers[call++]!; if (answer instanceof Error) throw answer; return answer; },
        timeoutMs: 50 });
      service.kick();
      await service.whenIdle();
      return { merged, prompts };
    };
    const yes = await run(['{"todo": true, "reason": "asks"}', '{"same": true, "summary": "Alice：sign the form"}']);
    expect(yes.merged).toEqual([['t1', 'old', 'Alice：sign the form']]);
    expect(yes.prompts[1]).toContain('[新訊息]');
    expect((await run(['{"todo": true, "reason": "asks"}', '{"same": false, "summary": ""}'])).merged).toEqual([]);
    expect((await run(['{"todo": true, "reason": "asks"}', 'not json'])).merged).toEqual([]);
    expect((await run(['{"todo": true, "reason": "asks"}', new Error('down')])).merged).toEqual([]);
    // A skipped todo and a failed judge give no merge turn.
    expect((await run(['{"todo": false, "reason": "banter"}'])).prompts).toHaveLength(1);
    expect((await run(['bad'])).prompts).toHaveLength(1);
  });
});
