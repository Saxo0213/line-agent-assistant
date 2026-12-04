import { describe, expect, it, vi } from 'vitest';
import { JevMidTurnJudge, decideMidTurnAction, type JevMidTurnInput, type JevMidTurnResult, type JevMidTurnVerdict } from './jev-mid-turn-judge.js';

const input: JevMidTurnInput = {
  turnMessages: [{ kind: 'text', text: 'check Bob' }],
  planItems: [{ text: 'look up Bob', status: 'running' }],
  sentSegments: ['x'.repeat(400)],
  newMessages: [{ kind: 'sticker', text: '' }, { kind: 'text', text: 'also Ivy' }],
};
const answerOf = (choice: string, probabilities?: Record<string, number>) =>
  ({ answers: { mid_turn_relation: { choice, ...(probabilities ? { confidence: probabilities[choice], probabilities } : {}) } }, usage: { input_tokens: 7 } });
const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });

function judgeWith(fetchImpl: typeof fetch, settings: { enabled: boolean; apiKey: string | null; dailyLimit: number | null } = { enabled: true, apiKey: 'key', dailyLimit: null }) {
  const usage = { snapshot: vi.fn(async () => ({ dayCalls: 0 }) as never), recordCall: vi.fn(async () => undefined), recordFailure: vi.fn(async () => undefined) };
  return { usage, judge: new JevMidTurnJudge({ settings: { read: async () => settings }, usage, fetch: fetchImpl }) };
}

describe('Jev mid-turn judge', () => {
  it('sends the mid_turn_relation question with the four lists', async () => {
    const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => reply(answerOf('supplement')));
    const { judge, usage } = judgeWith(fetchImpl as unknown as typeof fetch);
    await judge.judge(input);
    const body = JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body)) as { model: string; state: Record<string, any>; questions: Record<string, any> };
    expect(body.model).toBe('jev-latest');
    expect(body.questions.mid_turn_relation.type).toBe('choice');
    expect(Object.keys(body.questions.mid_turn_relation.criteria)).toEqual(['supplement', 'redirect', 'stop', 'new_topic', 'ack']);
    expect(body.state.turn_messages).toEqual([{ text: 'check Bob' }]);
    expect(body.state.plan_items).toEqual([{ text: 'look up Bob', status: 'running' }]);
    expect(body.state.sent_segments).toEqual([`${'x'.repeat(300)}...`]);
    expect(body.state.new_messages).toEqual([{ type: 'sticker', text: '' }, { text: 'also Ivy' }]);
    expect(usage.recordCall).toHaveBeenCalledWith(7);
  });

  it.each(['supplement', 'redirect', 'stop', 'new_topic', 'ack'] as JevMidTurnVerdict[])('returns the verdict %s', async (verdict) => {
    const { judge } = judgeWith(async () => reply(answerOf(verdict, { [verdict]: 0.9 })));
    expect(await judge.judge(input)).toEqual({ kind: 'verdict', verdict, probability: 0.9 });
  });

  it('takes the option with the highest probability', async () => {
    const { judge } = judgeWith(async () => reply(answerOf('ack', { ack: 0.3, stop: 0.6 })));
    expect(await judge.judge(input)).toEqual({ kind: 'verdict', verdict: 'stop', probability: 0.6 });
  });

  it('is unavailable without a configuration, on a limit, on a bad shape and on an http error', async () => {
    expect(await judgeWith(async () => reply({}), { enabled: false, apiKey: null, dailyLimit: null }).judge.judge(input)).toEqual({ kind: 'unavailable', code: 'jev_not_configured' });
    const limited = judgeWith(async () => reply({}), { enabled: true, apiKey: 'key', dailyLimit: 0 });
    expect(await limited.judge.judge(input)).toEqual({ kind: 'unavailable', code: 'jev_daily_limit' });
    expect(await judgeWith(async () => reply({ answers: {} })).judge.judge(input)).toEqual({ kind: 'unavailable', code: 'jev_bad_response' });
    expect(await judgeWith(async () => reply(answerOf('maybe'))).judge.judge(input)).toEqual({ kind: 'unavailable', code: 'jev_bad_response' });
    expect(await judgeWith(async () => reply({}, 500)).judge.judge(input)).toEqual({ kind: 'unavailable', code: 'jev_http_500' });
    expect(await judgeWith(async () => { throw new Error('down'); }).judge.judge(input)).toEqual({ kind: 'unavailable', code: 'jev_network' });
  });

  it('drops a late answer when the signal is aborted', async () => {
    const before = new AbortController();
    before.abort();
    const fetchImpl = vi.fn(async () => reply(answerOf('stop', { stop: 0.9 })));
    expect(await judgeWith(fetchImpl as unknown as typeof fetch).judge.judge({ ...input, signal: before.signal })).toEqual({ kind: 'unavailable', code: 'jev_aborted' });
    expect(fetchImpl).not.toHaveBeenCalled();

    const during = new AbortController();
    const slow = async (): Promise<Response> => { during.abort(); return reply(answerOf('stop', { stop: 0.9 })); };
    expect(await judgeWith(slow as unknown as typeof fetch).judge.judge({ ...input, signal: during.signal })).toEqual({ kind: 'unavailable', code: 'jev_aborted' });
  });

  it('cancels the request when the signal aborts', async () => {
    const controller = new AbortController();
    const hanging = (_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
    const pending = judgeWith(hanging as unknown as typeof fetch).judge.judge({ ...input, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    expect(await pending).toEqual({ kind: 'unavailable', code: 'jev_aborted' });
  });
});

describe('decideMidTurnAction', () => {
  const verdict = (v: JevMidTurnVerdict, probability: number | null): JevMidTurnResult => ({ kind: 'verdict', verdict: v, probability });

  it('maps each verdict', () => {
    expect(decideMidTurnAction(verdict('supplement', 0.1))).toBe('INSERT');
    expect(decideMidTurnAction(verdict('supplement', null))).toBe('INSERT');
    expect(decideMidTurnAction(verdict('new_topic', 0.99))).toBe('QUEUE');
    expect(decideMidTurnAction(verdict('ack', 0.2))).toBe('IGNORE');
    expect(decideMidTurnAction({ kind: 'unavailable', code: 'jev_timeout' })).toBe('QUEUE');
  });

  it('applies the thresholds at the edges', () => {
    expect(decideMidTurnAction(verdict('redirect', 0.6))).toBe('REPLAN');
    expect(decideMidTurnAction(verdict('redirect', 0.59))).toBe('QUEUE');
    expect(decideMidTurnAction(verdict('redirect', null))).toBe('QUEUE');
    expect(decideMidTurnAction(verdict('stop', 0.7))).toBe('CANCEL');
    expect(decideMidTurnAction(verdict('stop', 0.69))).toBe('QUEUE');
    expect(decideMidTurnAction(verdict('stop', null))).toBe('QUEUE');
  });
});
