import { describe, expect, it } from 'vitest';
import { ReplyPlanService, type ReplyPlanServiceDeps } from './reply-plan-service.js';
import { fakeReplyItems } from './reply-plan-test-support.js';

const JOB = '11111111-1111-4111-8111-111111111111';

function fixture(options: { status?: string; continues?: Record<string, string> } = {}) {
  const { repo, rows } = fakeReplyItems(options.continues);
  const sends: string[] = [];
  const logs: string[] = [];
  const deps: ReplyPlanServiceDeps = {
    items: repo,
    getJob: async () => ({ status: options.status ?? 'running' }),
    sendInterim: async (_jobId, text) => { sends.push(text); return true; },
    appendEvent: async () => undefined,
    log: (line) => logs.push(line),
  };
  return { service: new ReplyPlanService(deps), rows, sends, logs };
}

describe('reply plan service', () => {
  it('sends the answers in order, marks them answered and needs no follow-up', async () => {
    const f = fixture();
    const items = await f.service.plan({ jobId: JOB, accountId: 'a', chatId: 'c', items: ['天氣', '行程'] });
    expect(items.map((item) => [item.seq, item.status])).toEqual([[1, 'open'], [2, 'open']]);
    expect(await f.service.answer({ jobId: JOB, itemId: items[0]!.itemId, text: '晴天' })).toEqual({ sent: true });
    expect(await f.service.answer({ jobId: JOB, itemId: items[1]!.itemId, text: '下午三點開會' })).toEqual({ sent: true });
    expect(f.sends).toEqual(['晴天', '下午三點開會']);
    expect(f.service.sentTexts(JOB)).toEqual(['晴天', '下午三點開會']);
    expect(f.rows.map((row) => row.status)).toEqual(['answered', 'answered']);
    const enqueued: string[] = [];
    await f.service.finish(JOB, async (prompt) => { enqueued.push(prompt); return true; });
    expect(enqueued).toEqual([]);
    expect(f.logs).toEqual(['[conv] plan job=11111111 items=2', '[conv] item job=11111111 seq=1 result=sent', '[conv] item job=11111111 seq=2 result=sent',
      '[conv] check job=11111111 answered=2 skipped=0 open=0 followup=no']);
  });

  it('sends nothing for a job that does not run, and keeps the real code', async () => {
    const f = fixture({ status: 'completed' });
    const items = await f.service.plan({ jobId: JOB, accountId: 'a', chatId: 'c', items: ['一'] });
    expect(await f.service.answer({ jobId: JOB, itemId: items[0]!.itemId, text: '答' })).toEqual({ error: { code: 'job_not_running', message: expect.any(String) } });
    expect(f.sends).toEqual([]);
    expect(f.rows[0]!.status).toBe('open');
    expect(f.rows[0]!.sendTriedAt).toBeNull();
  });

  it('queues exactly one follow-up for the open points, and a follow-up turn carries its open points', async () => {
    const f = fixture({ continues: { '22222222-2222-4222-8222-222222222222': JOB } });
    const items = await f.service.plan({ jobId: JOB, accountId: 'a', chatId: 'c', items: ['一', '二', '三'] });
    await f.service.answer({ jobId: JOB, itemId: items[0]!.itemId, text: '答一' });
    await f.service.skip({ jobId: JOB, itemId: items[1]!.itemId, reason: '不需要' });
    const enqueued: string[] = [];
    await f.service.finish(JOB, async (prompt) => { enqueued.push(prompt); return true; });
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toContain(`1. 三 (itemId: ${items[2]!.itemId})`);
    expect(enqueued[0]).toMatch(/^\[LINEJS: these points of your list have no answer: .*reply_item_skip with the reason\.\]$/);
    expect(f.logs.at(-1)).toBe('[conv] check job=11111111 answered=1 skipped=1 open=1 followup=yes');
    // The follow-up turn answers a point of the job that it continues, and never makes another follow-up.
    const followUp = '22222222-2222-4222-8222-222222222222';
    expect(await f.service.answer({ jobId: followUp, itemId: items[2]!.itemId, text: '答三' })).toEqual({ sent: true });
    const again = await f.service.plan({ jobId: followUp, accountId: 'a', chatId: 'c', items: ['四'] });
    expect(again.map((item) => item.text)).toEqual(['四']);
    await f.service.finish(followUp, async (prompt) => { enqueued.push(prompt); return true; });
    expect(enqueued).toHaveLength(1);
    expect(f.rows.map((row) => row.status)).toEqual(['answered', 'skipped', 'answered', 'carried']);
  });

  it('marks the open points carried when the follow-up cannot be queued', async () => {
    const f = fixture();
    await f.service.plan({ jobId: JOB, accountId: 'a', chatId: 'c', items: ['一'] });
    await f.service.finish(JOB, async () => false);
    expect(f.rows[0]!.status).toBe('carried');
    expect(f.logs.at(-1)).toContain('followup=no');
  });
});
