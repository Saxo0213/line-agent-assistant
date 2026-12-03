import { describe, expect, it, vi } from 'vitest';
import type { PendingTodo, TodoJudgeContext } from '@line-agent/database';
import { JevTodoJudge } from './jev-todo-judge.js';
import { TodoJudgeService } from './todo-judge-service.js';

const at = new Date('2026-12-01T02:30:00.000Z');
const context: TodoJudgeContext = {
  candidate: { senderId: 'u-alice', senderName: 'Alice', text: 'please check', occurredAt: at },
  quoted: { senderId: 'u-admin', senderName: 'Boss', text: 'who can check?', occurredAt: at },
  before: [{ senderId: 'u-bob', senderName: null, text: 'x'.repeat(400), occurredAt: at }],
};

const answerOf = (choice: string, probabilities: Record<string, number>) =>
  ({ answers: { is_todo: { choice, confidence: probabilities[choice], probabilities } }, usage: { input_tokens: 10 } });
const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });

function judgeWith(fetchImpl: typeof fetch, settings: { enabled: boolean; apiKey: string | null; dailyLimit: number | null } = { enabled: true, apiKey: 'key', dailyLimit: null }) {
  const usage = { snapshot: vi.fn(async () => ({ dayCalls: 0 }) as never), recordCall: vi.fn(async () => undefined), recordFailure: vi.fn(async () => undefined) };
  return { usage, judge: new JevTodoJudge({ settings: { read: async () => settings }, usage, fetch: fetchImpl }) };
}

describe('Jev todo judge', () => {
  it('decides true and false from the probability of todo and stores the percent', async () => {
    const yes = judgeWith(async () => reply(answerOf('todo', { todo: 0.82, not_todo: 0.18 })));
    expect(await yes.judge.judge(context)).toEqual({ kind: 'decided', todo: true, probability: 0.82, reason: 'Jev 82%' });
    expect(yes.usage.recordCall).toHaveBeenCalledWith(10);
    const no = judgeWith(async () => reply(answerOf('not_todo', { todo: 0.2, not_todo: 0.8 })));
    expect(await no.judge.judge(context)).toMatchObject({ kind: 'decided', todo: false, reason: 'Jev 20%' });
  });

  it('sends the is_todo question with the context in the state', async () => {
    const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => reply(answerOf('todo', { todo: 0.9, not_todo: 0.1 })));
    await judgeWith(fetchImpl as unknown as typeof fetch).judge.judge(context);
    const [, init] = fetchImpl.mock.calls[0]!;
    const body = JSON.parse(String(init?.body)) as { model: string; state: Record<string, any>; questions: Record<string, any> };
    expect(body.model).toBe('jev-latest');
    expect(body.questions.is_todo.type).toBe('choice');
    expect(Object.keys(body.questions.is_todo.criteria)).toEqual(['todo', 'not_todo']);
    expect(body.state.message).toEqual({ time: '2026-12-01 10:30 (Asia/Taipei)', sender: 'Alice', text: 'please check' });
    expect(body.state.replies_to.sender).toBe('Boss');
    expect(body.state.recent_messages[0].text).toBe(`${'x'.repeat(300)}...`);
  });

  it('is unavailable without a configuration and on a bad answer', async () => {
    const off = judgeWith(async () => reply({}), { enabled: false, apiKey: null, dailyLimit: null });
    expect(await off.judge.judge(context)).toEqual({ kind: 'unavailable', code: 'jev_not_configured' });
    const bad = judgeWith(async () => reply({ answers: {} }));
    expect(await bad.judge.judge(context)).toEqual({ kind: 'unavailable', code: 'jev_bad_response' });
    const failed = judgeWith(async () => reply({}, 500));
    expect(await failed.judge.judge(context)).toEqual({ kind: 'unavailable', code: 'jev_http_500' });
  });

  it('falls back to the CLI judge when Jev is unavailable, and uses the Jev decision when it exists', async () => {
    const run = async (jevResult: Awaited<ReturnType<JevTodoJudge['judge']>>) => {
      const pending: PendingTodo = { todoId: 't1', accountId: 'agent', chatType: 'group', chatId: 'g', sourceMessageId: 'm' };
      const settled: Array<[string, boolean, string | null]> = [];
      const cli = vi.fn(async () => '{"todo": false, "reason": "banter"}');
      const service = new TodoJudgeService({ jev: { judge: async () => jevResult }, judge: cli,
        store: { nextPending: async (exclude = []) => exclude.length ? null : pending, judgeContext: async () => context,
          settleJudged: async (id, isTodo, reason) => { settled.push([id, isTodo, reason]); return true; } } });
      service.kick();
      await service.whenIdle();
      return { settled, cli };
    };
    const decided = await run({ kind: 'decided', todo: true, probability: 0.9, reason: 'Jev 90%' });
    expect(decided.settled).toEqual([['t1', true, 'Jev 90%']]);
    expect(decided.cli).not.toHaveBeenCalled();
    const unavailable = await run({ kind: 'unavailable', code: 'jev_daily_limit' });
    expect(unavailable.settled).toEqual([['t1', false, 'banter']]);
    expect(unavailable.cli).toHaveBeenCalledTimes(1);
  });
});
