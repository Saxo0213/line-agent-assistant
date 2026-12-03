import type { AgentScheduleCreateInput } from '@line-agent/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentScheduleClaim } from '@line-agent/database';
import { AgentScheduleService, scheduleRequestId, type AgentScheduleStore } from './agent-schedule-service.js';

const SCHEDULE_ID = '11111111-1111-4111-8111-111111111111';
const claim = (overrides: Partial<AgentScheduleClaim> = {}): AgentScheduleClaim => ({
  runId: 'run-1', scheduleId: SCHEDULE_ID, scheduledFor: new Date('2026-10-01T01:00:00.000Z'), title: '早報', prompt: '整理昨天的訊息並傳給我', provider: 'claude',
  recurrence: { kind: 'daily', time: '09:00' }, timezone: 'Asia/Taipei', targets: [], task: { type: 'custom' }, window: { mode: 'since_last_run' },
  delivery: { mode: 'record_only' }, externalAccountScope: null, previousSubmittedFor: null, ...overrides,
});

function fakeStore(claims: AgentScheduleClaim[][] = [[claim()]]) {
  const queue = [...claims];
  const store = {
    list: vi.fn(async () => []), get: vi.fn(async () => null), listRuns: vi.fn(async () => []),
    create: vi.fn(async () => ({ scheduleId: SCHEDULE_ID }) as never), update: vi.fn(async () => ({ scheduleId: SCHEDULE_ID }) as never),
    delete: vi.fn(async () => true),
    recoverStale: vi.fn(async () => 0),
    claimDue: vi.fn(async () => { const next = queue.shift() ?? []; return { claims: next, changed: next.length > 0 }; }),
    markSubmitted: vi.fn(async () => true), markFailed: vi.fn(async () => true),
    markSent: vi.fn(async () => true), markSendFailed: vi.fn(async () => true), markSendUnknown: vi.fn(async () => true),
    markNoMessages: vi.fn(async () => true),
    previousSubmittedFor: vi.fn(async (): Promise<Date | null> => null),
  };
  return store satisfies AgentScheduleStore;
}

afterEach(() => { vi.useRealTimers(); });

describe('AgentScheduleService', () => {
  it('publishes and ticks after external updates and publishes after external deletes', async () => {
    const store = fakeStore([[]]);
    const updateExternalScoped = vi.fn(async () => ({ scheduleId: SCHEDULE_ID }) as never);
    const deleteExternalScoped = vi.fn(async () => true);
    Object.assign(store, { updateExternalScoped, deleteExternalScoped });
    const publish = vi.fn();
    const service = new AgentScheduleService({ store, submit: vi.fn(async () => ({ jobId: 'job-1' })), publish });
    await service.updateExternal(SCHEDULE_ID, { enabled: false }, ['agent']);
    expect(updateExternalScoped).toHaveBeenCalledWith(SCHEDULE_ID, { enabled: false }, ['agent'], [], expect.any(Date));
    expect(publish).toHaveBeenCalledTimes(1);
    expect(store.claimDue).toHaveBeenCalledTimes(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await service.deleteExternal(SCHEDULE_ID, ['agent']);
    expect(deleteExternalScoped).toHaveBeenCalledWith(SCHEDULE_ID, ['agent']);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(store.claimDue).toHaveBeenCalledTimes(2);
  });

  it('does not create an external schedule when cancellation occurs during target resolution', async () => {
    const store = fakeStore([[]]);
    let finish!: () => void;
    const resolver = { resolve: vi.fn(async (targets: readonly { accountId: string; chatType: 'group'; chatId: string; title: string }[]) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return [...targets];
    }), list: vi.fn(async () => []) };
    const controller = new AbortController();
    const service = new AgentScheduleService({ store, submit: vi.fn(async () => ({ jobId: 'job-1' })), targets: resolver as never });
    const input: AgentScheduleCreateInput = { title: 's', prompt: 'p', provider: 'claude', recurrence: { kind: 'daily', time: '09:00' }, timezone: 'Asia/Taipei',
      targets: [{ accountId: 'agent', chatType: 'group', chatId: 'g1', title: 'Group' }], task: { type: 'summary' }, window: { mode: 'since_last_run' },
      delivery: { mode: 'primary_admin' }, jitterMinutes: 0, enabled: true };
    const operation = service.createExternal(input, ['agent'], controller.signal);
    await vi.waitFor(() => expect(resolver.resolve).toHaveBeenCalled());
    controller.abort(new Error('disconnected'));
    finish();
    await expect(operation).rejects.toThrow('disconnected');
    expect(store.create).not.toHaveBeenCalled();
  });

  it('does not update or delete an external schedule after cancellation before mutation starts', async () => {
    const store = fakeStore([[]]);
    let finish!: () => void;
    const resolver = { resolve: vi.fn(async (targets: readonly { accountId: string; chatType: 'group'; chatId: string; title: string }[]) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return [...targets];
    }), list: vi.fn(async () => []) };
    const updateExternalScoped = vi.fn(async () => ({ scheduleId: SCHEDULE_ID }) as never);
    const deleteExternalScoped = vi.fn(async () => true);
    Object.assign(store, { updateExternalScoped, deleteExternalScoped });
    store.get.mockResolvedValueOnce({ scheduleId: SCHEDULE_ID, title: 's', prompt: '', provider: 'claude', recurrence: { kind: 'daily', time: '09:00' },
      timezone: 'Asia/Taipei', targets: [{ accountId: 'agent', chatType: 'group', chatId: 'g1', title: 'Group' }], task: { type: 'summary' },
      window: { mode: 'since_last_run' }, delivery: { mode: 'primary_admin' } } as never);
    const service = new AgentScheduleService({ store, submit: vi.fn(async () => ({ jobId: 'job-1' })), targets: resolver as never });
    const updateAbort = new AbortController();
    const operation = service.updateExternal(SCHEDULE_ID, { targets: [{ accountId: 'agent', chatType: 'group', chatId: 'g1', title: 'Group' }] }, ['agent'], updateAbort.signal);
    await vi.waitFor(() => expect(resolver.resolve).toHaveBeenCalled());
    updateAbort.abort(new Error('disconnected during update resolution'));
    finish();
    await expect(operation).rejects.toThrow('disconnected during update resolution');
    expect(updateExternalScoped).not.toHaveBeenCalled();
    const deleteAbort = new AbortController();
    deleteAbort.abort(new Error('disconnected before delete'));
    await expect(service.deleteExternal(SCHEDULE_ID, ['agent'], deleteAbort.signal)).rejects.toThrow('disconnected before delete');
    expect(deleteExternalScoped).not.toHaveBeenCalled();
  });

  it('submits each Agent claim as an isolated schedule job with the deterministic request id and a prefixed prompt', async () => {
    const store = fakeStore([[claim({ externalAccountScope: ['agent', 'admin'] })]]);
    const submit = vi.fn(async () => ({ jobId: 'job-1' }));
    const publish = vi.fn();
    const service = new AgentScheduleService({ store, submit, publish });
    await service.start();
    await service.stop();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({
      provider: 'claude',
      requestId: `schedule:${SCHEDULE_ID}:2026-10-01T01:00:00.000Z`,
      prompt: '[排程] 早報\n任務：自訂\n輸出：只存排程紀錄\n指示：整理昨天的訊息並傳給我',
      mcpAccountScope: ['agent', 'admin'],
    });
    expect(store.markSubmitted).toHaveBeenCalledWith('run-1', 'job-1');
    expect(store.markFailed).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalled();
    expect(scheduleRequestId(SCHEDULE_ID, new Date('2026-10-01T01:00:00Z'))).toBe(`schedule:${SCHEDULE_ID}:2026-10-01T01:00:00.000Z`);
  });

  it('does not double-fire when ticks run concurrently', async () => {
    const store = fakeStore([[]]);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    store.claimDue.mockImplementationOnce(async () => { await gate; return { claims: [claim()], changed: true }; });
    const submit = vi.fn(async () => ({ jobId: 'job-1' }));
    const service = new AgentScheduleService({ store, submit });
    const first = service.tick();
    const second = service.tick();
    const third = service.tick();
    expect(store.claimDue).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second, third]);
    expect(store.claimDue).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);
    await service.tick();
    expect(store.claimDue).toHaveBeenCalledTimes(2);
  });

  it('marks a claim failed when the submission throws and keeps going', async () => {
    const store = fakeStore([[claim({ runId: 'run-a' }), claim({ runId: 'run-b', scheduledFor: new Date('2026-10-01T01:00:30.000Z') })]]);
    const submit = vi.fn()
      .mockRejectedValueOnce(new Error('workspace unavailable'))
      .mockResolvedValueOnce({ jobId: 'job-2' });
    const onError = vi.fn();
    const service = new AgentScheduleService({ store, submit, onError });
    await service.tick();
    expect(store.markFailed).toHaveBeenCalledWith('run-a');
    expect(store.markSubmitted).toHaveBeenCalledWith('run-b', 'job-2');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('survives a claim error and ticks again on the 30 s timer until stopped', async () => {
    vi.useFakeTimers();
    const store = fakeStore([[]]);
    store.claimDue.mockRejectedValueOnce(new Error('db down'));
    const onError = vi.fn();
    const service = new AgentScheduleService({ store, submit: vi.fn(async () => ({ jobId: 'j' })), onError });
    await service.start();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(store.recoverStale).toHaveBeenCalledTimes(1);
    expect(store.claimDue).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(store.claimDue).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.claimDue).toHaveBeenCalledTimes(2);
    await service.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(store.claimDue).toHaveBeenCalledTimes(2);
    await service.tick();
    expect(store.claimDue).toHaveBeenCalledTimes(2);
  });

  it('stop waits for the tick in flight so nothing is submitted afterwards', async () => {
    const store = fakeStore([[claim()]]);
    let finish: () => void = () => undefined;
    const submit = vi.fn(() => new Promise<{ jobId: string }>((resolve) => { finish = () => resolve({ jobId: 'job-1' }); }));
    const service = new AgentScheduleService({ store, submit });
    const pass = service.tick();
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    let stopped = false;
    const stopping = service.stop().then(() => { stopped = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);
    finish();
    await Promise.all([pass, stopping]);
    expect(stopped).toBe(true);
    expect(store.markSubmitted).toHaveBeenCalledWith('run-1', 'job-1');
  });

  it('publishes and ticks immediately after create and update, and publishes on delete', async () => {
    const store = fakeStore([[], []]);
    const publish = vi.fn();
    const service = new AgentScheduleService({ store, submit: vi.fn(async () => ({ jobId: 'j' })), publish, now: () => new Date('2026-10-01T00:00:00Z') });
    const input: AgentScheduleCreateInput = { title: 't', prompt: 'p', provider: 'claude', recurrence: { kind: 'daily', time: '09:00' }, timezone: 'Asia/Taipei', targets: [],
      task: { type: 'custom' }, window: { mode: 'since_last_run' }, delivery: { mode: 'record_only' }, jitterMinutes: 0, enabled: true };
    await service.create(input);
    expect(store.create).toHaveBeenCalledWith(input, new Date('2026-10-01T00:00:00Z'), null);
    await vi.waitFor(() => expect(store.claimDue).toHaveBeenCalledTimes(1));
    store.get.mockResolvedValueOnce({ prompt: 'p', targets: [], task: { type: 'custom' } } as never);
    await service.update(SCHEDULE_ID, { enabled: false });
    expect(store.update).toHaveBeenCalledWith(SCHEDULE_ID, { enabled: false }, new Date('2026-10-01T00:00:00Z'));
    expect(publish).toHaveBeenCalledTimes(2);
    await service.delete(SCHEDULE_ID);
    expect(publish).toHaveBeenCalledTimes(3);
    store.delete.mockResolvedValueOnce(false);
    await service.delete(SCHEDULE_ID);
    expect(publish).toHaveBeenCalledTimes(3);
  });

  it('rebuilds the hidden run context of a schedule-sourced job from the schedule row', async () => {
    const store = fakeStore([[]]);
    const schedule = { scheduleId: SCHEDULE_ID, title: '社群', prompt: '', provider: 'claude' as const, recurrence: { kind: 'daily' as const, time: '09:00' }, timezone: 'Asia/Taipei',
      targets: [{ accountId: 'acc-2', chatType: 'community' as const, chatId: 'cm-1', title: '開放社群' }], task: { type: 'summary' as const }, window: { mode: 'since_last_run' as const },
      delivery: { mode: 'primary_admin' as const }, enabled: true, nextFireAt: null, lastFireAt: null, lastOutcome: null, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z' };
    store.get.mockResolvedValue(schedule as never);
    store.previousSubmittedFor.mockResolvedValue(new Date('2026-10-01T01:00:00.000Z'));
    const service = new AgentScheduleService({ store, submit: async () => ({ jobId: 'j' }), primaryAdminChat: async () => ({ accountId: 'acc-1', chatId: 'uadmin', title: '林曉安' }) });
    const context = await service.runContext(`schedule:${SCHEDULE_ID}:2026-10-02T01:00:00.000Z`);
    expect(context).toMatchInlineSnapshot(`
      "【排程規則】無人值守：不要提問或等待確認；資訊不足就盡力完成並註明缺少什麼。
      時間：10/1 09:00–10/2 09:00（台灣時間）；查詢用 UTC from=2026-10-01T01:00:00.000Z to=2026-10-02T01:00:00.000Z
      分頁規則：訊息查詢工具每頁最多 200 則，結果含 hasMore 與 nextCursor；hasMore 為 true 時，用相同條件加上 cursor=nextCursor 再查下一頁，直到 hasMore 為 false，逐頁整理後再合併。不要自行指定超過 200 的 limit，也不要因為單頁筆數上限而放棄或重試；只有最後一頁（hasMore=false）仍無訊息，才能寫該時段無訊息。
      來源（用 query_target_messages_by_time 逐一查到 hasMore=false，只查上述時間）：
      • 開放社群（accountId=acc-2，chatType=community，chatId=cm-1）
      任務：總結。Call \`get_summary_guide\` before you write the summary.
      輸出：用 send_to_target 傳給管理員（accountId=acc-1，chatType=direct，chatId=uadmin）。只傳結果本身（純文字、不要 Markdown、不加說明）；你的回覆貼同一份文字。傳送失敗或結果不明時不要重試，在回覆說明原因（此規則只適用於傳送與真正的錯誤，分頁不算錯誤，必須繼續查下一頁）。"
    `);
    expect(await service.runContext('ui:something')).toBeNull();
    expect(await service.runContext(`schedule:${SCHEDULE_ID}:not-a-date`)).toBeNull();
    store.get.mockResolvedValue(null);
    expect(await service.runContext(`schedule:${SCHEDULE_ID}:2026-10-02T01:00:00.000Z`)).toBeNull();
    await service.stop();
  });

  describe('account references', () => {
    const resolveAccountRef = async (ref: string) => (ref === 'role:AGENT' ? 'acc-new' : ref);
    const resolveSendTarget = vi.fn(async (target: { accountId: string }) => (target.accountId === 'role:AGENT' ? { ...target, accountId: 'acc-new' } : null));
    const refs = { resolveAccountRef, resolveSendTarget: resolveSendTarget as never };

    it('shows the live account in the run context for delivery and read targets', async () => {
      const store = fakeStore([[]]);
      store.get.mockResolvedValue({ scheduleId: SCHEDULE_ID, title: '群組', prompt: '', provider: 'claude', recurrence: { kind: 'daily', time: '09:00' }, timezone: 'Asia/Taipei',
        targets: [{ accountId: 'role:AGENT', chatType: 'group', chatId: 'g1', title: '家人' }], task: { type: 'summary' }, window: { mode: 'since_last_run' },
        delivery: { mode: 'line_target', target: { accountId: 'role:AGENT', chatType: 'direct', chatId: 'u1', title: '甲' } }, enabled: true } as never);
      const service = new AgentScheduleService({ store, submit: async () => ({ jobId: 'j' }), ...refs });
      const context = (await service.runContext(`schedule:${SCHEDULE_ID}:2026-10-02T01:00:00.000Z`))!;
      expect(context).toContain('accountId=acc-new，chatType=group，chatId=g1');
      expect(context).toContain('accountId=acc-new，chatType=direct，chatId=u1');
      expect(context).not.toContain('role:AGENT');
      await service.stop();
    });

    it('sends a message schedule through the live account of a role reference, and fails when the reference does not resolve', async () => {
      const target = { accountId: 'role:AGENT', chatType: 'group' as const, chatId: 'g1', title: '家人' };
      const store = fakeStore([[claim({ runId: 'run-l', prompt: '', task: { type: 'message', text: '通知' }, delivery: { mode: 'line_target', target } })]]);
      const sendSystemText = vi.fn(async () => ({ status: 'sent' as const }));
      await new AgentScheduleService({ store, submit: vi.fn(), sendSystemText, ...refs }).tick();
      expect(sendSystemText).toHaveBeenCalledWith({ runId: 'run-l', text: '通知', target: { ...target, accountId: 'acc-new' } });
      const lost = fakeStore([[claim({ runId: 'run-x', prompt: '', task: { type: 'message', text: '通知' }, delivery: { mode: 'line_target', target: { ...target, accountId: 'role:PRIMARY_ADMIN' } } })]]);
      const send = vi.fn(async () => ({ status: 'sent' as const }));
      await new AgentScheduleService({ store: lost, submit: vi.fn(), sendSystemText: send, ...refs }).tick();
      expect(send).not.toHaveBeenCalled();
      expect(lost.markSendFailed).toHaveBeenCalledWith('run-x');
    });

    it('gives an Agent claim live accounts in the prompt and passes a delivery reference to the target check unchanged', async () => {
      const target = { accountId: 'role:AGENT', chatType: 'group' as const, chatId: 'g1', title: '家人' };
      const store = fakeStore([[claim({ task: { type: 'summary' }, targets: [target], delivery: { mode: 'line_target', target } })]]);
      const submit = vi.fn(async () => ({ jobId: 'job' }));
      const resolve = vi.fn(async (targets: readonly never[]) => [...targets]);
      const service = new AgentScheduleService({ store, submit, ...refs, targets: { resolve, list: vi.fn() } as never });
      await service.tick();
      expect(JSON.stringify(submit.mock.calls)).not.toContain('role:AGENT');
      await service.create({ title: 'x', prompt: 'p', provider: 'claude', recurrence: { kind: 'daily', time: '09:00' }, targets: [], task: { type: 'custom' },
        window: { mode: 'since_last_run' }, delivery: { mode: 'line_target', target }, enabled: true } as never);
      expect(resolve).toHaveBeenCalledWith([target], 'delivery');
      await service.stop();
    });
  });

  describe('system message runs', () => {
    const NOON = new Date('2026-10-04T04:00:00.000Z');
    const message = (overrides: Partial<AgentScheduleClaim> = {}) => claim({
      runId: 'run-m', scheduledFor: NOON, prompt: '', task: { type: 'message', text: '{{date}} {{weekday}} {{time}} 吃藥' }, delivery: { mode: 'primary_admin' }, ...overrides });
    const admin = async () => ({ accountId: 'acc-1', chatId: 'uadmin', title: '林曉安' });

    it('sends the resolved text itself, records sent, and never creates an Agent job', async () => {
      const store = fakeStore([[message()]]);
      const submit = vi.fn(async () => ({ jobId: 'job' }));
      const sendSystemText = vi.fn(async () => ({ status: 'sent' as const }));
      const publish = vi.fn();
      const service = new AgentScheduleService({ store, submit, sendSystemText, primaryAdminChat: admin, publish });
      await service.tick();
      expect(sendSystemText).toHaveBeenCalledTimes(1);
      expect(sendSystemText).toHaveBeenCalledWith({ runId: 'run-m', text: '2026-10-04 星期日 12:00 吃藥',
        target: { accountId: 'acc-1', chatType: 'direct', chatId: 'uadmin', title: '林曉安' } });
      expect(store.markSent).toHaveBeenCalledWith('run-m');
      expect(submit).not.toHaveBeenCalled();
      expect(store.markSubmitted).not.toHaveBeenCalled();
      expect(publish).toHaveBeenCalled();
    });

    it('sends to the chosen LINE chat for line_target', async () => {
      const target = { accountId: 'acc-1', chatType: 'group' as const, chatId: 'g1', title: '家人' };
      const store = fakeStore([[message({ delivery: { mode: 'line_target', target }, task: { type: 'message', text: '固定通知' } })]]);
      const sendSystemText = vi.fn(async () => ({ status: 'sent' as const }));
      await new AgentScheduleService({ store, submit: vi.fn(), sendSystemText }).tick();
      expect(sendSystemText).toHaveBeenCalledWith({ runId: 'run-m', text: '固定通知', target });
    });

    it('records send_failed, and send_unknown without any retry', async () => {
      const store = fakeStore([[message({ runId: 'run-f' }), message({ runId: 'run-u' })], [], []]);
      const sendSystemText = vi.fn()
        .mockResolvedValueOnce({ status: 'failed', code: 'send_line_unavailable' })
        .mockResolvedValueOnce({ status: 'unknown', code: 'send_unknown' });
      const service = new AgentScheduleService({ store, submit: vi.fn(), sendSystemText, primaryAdminChat: admin });
      await service.tick();
      expect(store.markSendFailed).toHaveBeenCalledWith('run-f');
      expect(store.markSendUnknown).toHaveBeenCalledWith('run-u');
      expect(store.markSent).not.toHaveBeenCalled();
      await service.tick();
      await service.tick();
      expect(sendSystemText).toHaveBeenCalledTimes(2);
    });

    it('records send_failed when there is no administrator chat, no sender or the sender throws', async () => {
      const noAdmin = fakeStore([[message({ runId: 'run-1' })]]);
      const send = vi.fn(async () => ({ status: 'sent' as const }));
      await new AgentScheduleService({ store: noAdmin, submit: vi.fn(), sendSystemText: send, primaryAdminChat: async () => null }).tick();
      expect(noAdmin.markSendFailed).toHaveBeenCalledWith('run-1');
      expect(send).not.toHaveBeenCalled();
      const noSender = fakeStore([[message({ runId: 'run-2' })]]);
      await new AgentScheduleService({ store: noSender, submit: vi.fn(), primaryAdminChat: admin }).tick();
      expect(noSender.markSendFailed).toHaveBeenCalledWith('run-2');
      const throwing = fakeStore([[message({ runId: 'run-3' })]]);
      const onError = vi.fn();
      await new AgentScheduleService({ store: throwing, submit: vi.fn(), sendSystemText: vi.fn(async () => { throw new Error('boom'); }), primaryAdminChat: admin, onError }).tick();
      expect(throwing.markSendFailed).toHaveBeenCalledWith('run-3');
      expect(onError).toHaveBeenCalledTimes(1);
    });

    it('rejects a message with record_only delivery or chats to read, and an Agent task still submits', async () => {
      const service = new AgentScheduleService({ store: fakeStore([[]]), submit: vi.fn(), now: () => NOON });
      const input: AgentScheduleCreateInput = { title: '鬧鐘', prompt: '', provider: 'claude', recurrence: { kind: 'daily', time: '07:00' }, timezone: 'Asia/Taipei', targets: [],
        task: { type: 'message', text: 'x' }, window: { mode: 'since_last_run' }, delivery: { mode: 'record_only' }, jitterMinutes: 0, enabled: true };
      await expect(service.create(input)).rejects.toMatchObject({ code: 'SCHEDULE_INVALID' });
      await expect(service.create({ ...input, delivery: { mode: 'primary_admin' }, targets: [{ accountId: 'a', chatType: 'group', chatId: 'g', title: '' }] }))
        .rejects.toMatchObject({ code: 'SCHEDULE_INVALID' });
      await expect(service.create({ ...input, delivery: { mode: 'primary_admin' } })).resolves.toBeDefined();
    });
  });

});
