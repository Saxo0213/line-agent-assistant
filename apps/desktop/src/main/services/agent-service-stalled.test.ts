import { describe, expect, it } from 'vitest';
import type { AgentEvent, AgentRunRequest, WritableConversationKey } from '@line-agent/contracts';
import type { AgentRepository } from '@line-agent/database';
import { fullToolsEnvironment } from './agent-service-test-support.js';
import { AgentService, STALLED_TURN_LINE, type AgentRunner } from './agent-service.js';

const key: WritableConversationKey = { accountId: 'a', chatType: 'direct', chatId: 'c' };

/** Holds the chat, releases it (with or without the mark) and returns the run prompt of the one job. */
async function runPrompt(stalled: boolean): Promise<string> {
  const job = { jobId: 'j1', accountId: 'a', chatType: 'direct' as const, chatId: 'c', provider: 'claude' as const, prompt: 'first message',
    workspacePath: 'C:\\trusted', generation: 0, status: 'running' as const, sourceType: 'line' as const, sourceMessageId: '101',
    sourceRequestId: null, creationEpoch: 1, revision: '1', foldedJobs: [{ jobId: 'f1', prompt: 'second message', sourceMessageId: '102', queuePosition: '2' }] };
  let claimed = false;
  const repository = {
    async claimNext() { if (claimed) return null; claimed = true; return job; },
    async getJob() { return job; },
    async sharesAgentRoomHistory() { return false; },
    async describeJobIdentity() { return { agent: null, admin: null, current: null }; },
    async lookupSession() { return null; },
    async listTranscriptEvents() { return []; },
    async appendEvent() {},
    async bindSession() {},
    async clearExternalSession() { return true; },
    async completeJob() { return { ...job, status: 'completed' as const, revision: '2' }; },
    async failJob() { return { ...job, status: 'failed' as const, revision: '2' }; },
    async cancelJob() { return { ...job, status: 'cancelled' as const, revision: '2' }; },
    async cancelConversationJobs() { return []; },
    async settleFolded() { return []; },
  };
  const requests: AgentRunRequest[] = [];
  const done: AgentEvent = { type: 'completed', finalText: 'reply' };
  const bridge: AgentRunner = {
    async *run() { yield done; },
    async *runResident(request) { requests.push(request); yield done; },
    hasResident() { return true; },
    resetResidents() { return 1; },
    async cancel() {},
  };
  const launcher = { mint: () => null, release: () => undefined, skill: async () => 'SKILL', endpoint: () => 'http://127.0.0.1:1/mcp',
    bindResident: () => ({ endpoint: 'http://127.0.0.1:1/mcp', token: 'tok' }) };
  const service = new AgentService(repository as unknown as AgentRepository, { current: async () => 'C:\\trusted' }, bridge,
    async () => {}, undefined, 1, 30_000, 5_000, 1, async () => {}, undefined, () => {},
    launcher, fullToolsEnvironment, undefined, undefined, undefined, { committedLineSends: async () => 0 });
  service.holdQueue(key);
  service.releaseQueue(key, stalled ? { foldQueued: true, stalled: true } : { foldQueued: true });
  await service.idle();
  for (let attempt = 0; attempt < 20; attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(requests).toHaveLength(1);
  return requests[0]!.prompt;
}

describe('AgentService stalled turn line', () => {
  it('puts the stalled line before the messages of a job released with the mark', async () => {
    const prompt = await runPrompt(true);
    expect(prompt).toContain(`${STALLED_TURN_LINE}\nfirst message\nsecond message`);
  });

  it('adds no stalled line to a job released without the mark', async () => {
    const prompt = await runPrompt(false);
    expect(prompt).not.toContain('[LINEJS:');
    expect(prompt).toContain('first message\nsecond message');
  });
});
