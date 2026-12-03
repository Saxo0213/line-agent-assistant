import { describe, expect, it } from 'vitest';
import { AGENT_TASK_QUEUE_KEY, type AgentEvent, type WritableConversationKey } from '@line-agent/contracts';
import type { AgentRepository } from '@line-agent/database';
import { fullToolsEnvironment } from './agent-service-test-support.js';
import { AgentService, type AgentRunner, type AgentServiceResidentOptions, type InternalMcpLauncher } from './agent-service.js';
import { ReplyPlanService } from './reply-plan-service.js';
import { fakeReplyItems } from './reply-plan-test-support.js';

const key: WritableConversationKey = { accountId: 'a', chatType: 'direct', chatId: 'c' };
const started: AgentEvent = { type: 'started', externalSessionId: 'new-session', workspacePath: 'C:\\trusted' };
const tool: AgentEvent = { type: 'tool_started', toolName: 'Read', toolUseId: 't1' };

/** A function step runs while the Agent runs (a tool call of the Agent). */
type Step = AgentEvent | 'cancel-job' | 'tool-result' | (() => Promise<unknown>);

function fixture(steps: Step[], options: { job?: Record<string, unknown>; residentOptions?: AgentServiceResidentOptions; queueKey?: unknown;
  repository?: Record<string, unknown> } = {}) {
  const job: Record<string, unknown> = { jobId: 'job-i', accountId: 'a', chatType: 'direct', chatId: 'c', provider: 'claude', prompt: 'hi',
    workspacePath: 'C:\\trusted', generation: 3, status: 'running', sourceType: 'line', sourceMessageId: 'm1',
    sourceRequestId: null, creationEpoch: 1, revision: '1', ...options.job };
  let claimed = false;
  const order: string[] = [];
  const appended: AgentEvent[] = [];
  const completed: Array<{ output: string; parts: readonly string[] }> = [];
  const repository = {
    async claimNext() { if (claimed) return null; claimed = true; return job; },
    async getJob() { return job; },
    async sharesAgentRoomHistory() { return false; },
    async describeJobIdentity() { return { agent: null, admin: null, current: null }; },
    async lookupSession() { return null; },
    async appendEvent(_id: string, event: AgentEvent) { appended.push(event); },
    async bindSession() {},
    async clearExternalSession() { return true; },
    async completeJob(_id: string, output: string, parts: readonly string[]) { completed.push({ output, parts }); return { ...job, status: 'completed', revision: '2' }; },
    async failJob() { return { ...job, status: 'failed', revision: '2' }; },
    async cancelJob() { return { ...job, status: 'cancelled', revision: '2' }; },
    async cancelConversationJobs() { return []; },
    ...options.repository,
  };
  const play = async function* () {
    for (const step of steps) {
      if (typeof step === 'function') { await step(); continue; }
      if (step === 'cancel-job') { job.status = 'cancelled'; continue; }
      if (step === 'tool-result') { order.push('tool-result'); continue; }
      yield step;
    }
  };
  const bridge: AgentRunner = {
    run: play,
    runResident: play,
    async cancel() {},
  };
  const launcher: InternalMcpLauncher = { mint: () => null, release: () => undefined, skill: async () => 'SKILL', endpoint: () => 'http://127.0.0.1:1/mcp',
    bindResident: () => ({ endpoint: 'http://127.0.0.1:1/mcp', token: 'tok' }) };
  const sent: string[] = [];
  const residentOptions: AgentServiceResidentOptions = {
    sendInterimText: async ({ text }) => { order.push('send'); sent.push(text); return true; },
    isFreeModeJob: async () => false,
    ...options.residentOptions,
  };
  const service = new AgentService(repository as unknown as AgentRepository, { current: async () => 'C:\\trusted' }, bridge, undefined, undefined, 1, 30_000, 5_000, 1,
    undefined, undefined, undefined, launcher, fullToolsEnvironment, undefined, undefined, undefined, residentOptions);
  return { service, order, sent, appended, completed, kickKey: (options.queueKey ?? key) as WritableConversationKey };
}

async function run(f: ReturnType<typeof fixture>) {
  f.service.kick(f.kickKey);
  await f.service.idle();
}

describe('interim segments', () => {
  it('sends the first step before the tool result and does not repeat it in the final reply (Claude, last step only)', async () => {
    const f = fixture([started, { type: 'interim_text', text: '早安！先跟你說一下進度：' }, tool, 'tool-result', { type: 'completed', finalText: '進度是 80%。' }]);
    await run(f);
    expect(f.sent).toEqual(['早安！先跟你說一下進度：']);
    expect(f.order).toEqual(['send', 'tool-result']);
    expect(f.completed).toEqual([{ output: '早安！先跟你說一下進度：\n\n進度是 80%。', parts: ['進度是 80%。'] }]);
    expect(f.appended.filter((event) => event.type === 'interim_text')).toEqual([{ type: 'interim_text', text: '早安！先跟你說一下進度：' }]);
  });

  it('sends no interim segment for a free-mode job', async () => {
    const f = fixture([started, { type: 'interim_text', text: '想一下' }, tool, { type: 'completed', finalText: '[[NO_REPLY]]' }],
      { residentOptions: { isFreeModeJob: async () => true } });
    await run(f);
    expect(f.sent).toEqual([]);
    expect(f.completed).toEqual([{ output: '[[NO_REPLY]]', parts: ['[[NO_REPLY]]'] }]);
    expect(f.appended.some((event) => event.type === 'interim_text')).toBe(false);
  });

  it('sends no interim segment for a task run', async () => {
    const tasks = { getTask: async () => ({ status: 'working' as const }), getSession: async () => null, resetSessionForProvider: async () => true,
      bindSession: async () => true, clearSession: async () => true, finishWakeForJob: async () => true };
    const f = fixture([started, { type: 'interim_text', text: '開始處理' }, tool, { type: 'completed', finalText: '完成' }],
      { job: { sourceType: 'task', taskId: 'task-1', accountId: null, chatType: null, chatId: null, sourceMessageId: null, sourceRequestId: 'wake-1', creationEpoch: null },
        queueKey: AGENT_TASK_QUEUE_KEY, residentOptions: { tasks } });
    await run(f);
    expect(f.sent).toEqual([]);
    expect(f.completed).toEqual([{ output: '完成', parts: ['完成'] }]);
  });

  it('sends no further segment after the job is cancelled', async () => {
    const f = fixture([started, { type: 'interim_text', text: '第一段' }, tool, 'cancel-job', { type: 'interim_text', text: '第二段' }, tool,
      { type: 'completed', finalText: '不會送出' }]);
    await run(f);
    expect(f.sent).toEqual(['第一段']);
    expect(f.completed).toEqual([]);
  });
});

describe('reply plan in a run', () => {
  const JOB = 'job-i';
  /** A real reply plan service over in-memory points. The run steps call it like the MCP tools do. */
  function planFixture(steps: (plan: ReplyPlanService, itemIds: () => string[]) => Step[], options: { triedBefore?: boolean; committedLineSends?: number } = {}) {
    const { repo, rows } = fakeReplyItems();
    const sends: string[] = [];
    const logs: string[] = [];
    const follow: Array<{ originJobId: string; prompt: string; followUp?: boolean }> = [];
    const plan = new ReplyPlanService({ items: repo, getJob: async () => ({ status: 'running' }), sendInterim: async (_id, text) => { sends.push(text); return true; },
      appendEvent: async () => undefined, log: (line) => logs.push(line) });
    const ids = () => rows.map((row) => row.itemId);
    const f = fixture(steps(plan, ids), {
      residentOptions: { replyPlan: plan, committedLineSends: async () => options.committedLineSends ?? 0 },
      repository: { async enqueueContinuation(input: { originJobId: string; prompt: string; followUp?: boolean }) { follow.push(input); return { jobId: 'follow-1', status: 'queued' }; } },
    });
    return { ...f, plan, sends, logs, follow, rows };
  }
  const planStep = (plan: ReplyPlanService, items: string[]) => () => plan.plan({ jobId: JOB, accountId: 'a', chatId: 'c', items });
  const answerStep = (plan: ReplyPlanService, ids: () => string[], index: number, text: string) => () => plan.answer({ jobId: JOB, itemId: ids()[index]!, text });

  it('stores the answers and the remainder, and does not send an answer again in the final reply', async () => {
    const f = planFixture((plan, ids) => [started, planStep(plan, ['天氣', '行程']), tool, answerStep(plan, ids, 0, '晴天'), tool, answerStep(plan, ids, 1, '下午三點開會'),
      { type: 'completed', finalText: '晴天\n\n下午三點開會\n\n另外，記得帶傘。' }]);
    await run(f);
    expect(f.sends).toEqual(['晴天', '下午三點開會']);
    expect(f.completed).toEqual([{ output: '晴天\n\n下午三點開會\n\n另外，記得帶傘。', parts: ['另外，記得帶傘。'] }]);
    expect(f.follow).toEqual([]);
    expect(f.logs.at(-1)).toBe('[conv] check job=job-i answered=2 skipped=0 open=0 followup=no');
  });

  it('completes with no delivery part when the final text is empty after at least one answer', async () => {
    const f = planFixture((plan, ids) => [started, planStep(plan, ['一']), answerStep(plan, ids, 0, '答案'), { type: 'completed', finalText: '' }]);
    await run(f);
    expect(f.completed).toEqual([{ output: '答案', parts: [] }]);
    expect(f.appended.some((event) => event.type === 'failed')).toBe(false);
  });

  it('queues exactly one follow-up for a point without an answer', async () => {
    const f = planFixture((plan, ids) => [started, planStep(plan, ['一', '二']), answerStep(plan, ids, 0, '答一'), { type: 'completed', finalText: '完成' }]);
    await run(f);
    expect(f.follow).toHaveLength(1);
    expect(f.follow[0]).toMatchObject({ originJobId: JOB, followUp: true });
    expect(f.follow[0]!.prompt).toContain('1. 二 (itemId:');
    expect(f.logs.at(-1)).toBe('[conv] check job=job-i answered=1 skipped=0 open=1 followup=yes');
  });

  it('sends no interim segment once the job has a plan', async () => {
    const f = planFixture((plan) => [started, { type: 'interim_text', text: '先看一下' }, tool, planStep(plan, ['一']), { type: 'interim_text', text: '再看一下' }, tool,
      { type: 'completed', finalText: '完成' }]);
    await run(f);
    expect(f.sent).toEqual(['先看一下']);
  });

  it('never replays a job that sent an answer with reply_item', async () => {
    let runs = 0;
    const f = planFixture((plan, ids) => [started, () => { runs++; return Promise.resolve(); }, planStep(plan, ['一']), answerStep(plan, ids, 0, '答案'),
      { type: 'failed', code: 'CLI_EXIT', message: 'exit', retryable: true }]);
    await run(f);
    expect(runs).toBe(1);
    expect(f.sends).toEqual(['答案']);
  });
});
