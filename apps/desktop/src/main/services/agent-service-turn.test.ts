import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent, AgentRunRequest, WritableConversationKey } from '@line-agent/contracts';
import type { AgentRepository } from '@line-agent/database';
import { AgentService, type ConversationTurnJob } from './agent-service.js';
import type { ReplyContext, ReplyContextInput } from './agent-reply-context.js';
import type { AgentJobEnvironment } from './agent-job-environment.js';
import { STALLED_TURN_LINE } from './conversation/turn-prompt.js';

const key: WritableConversationKey = { accountId: 'a', chatType: 'direct', chatId: 'd' };
const tools = { localTools: false, fileRead: false, fileWrite: false, linkedReadDirs: [], projectDirs: [], workspaceRootDir: null, level: 'workspace_write' as const, webTools: false, interactiveApproval: false };
const TURN_ID = randomUUID();
let workspace: string;

beforeEach(async () => { workspace = await realpath(await mkdtemp(join(tmpdir(), 'linejs-turn-svc-'))); });
afterEach(async () => { await rm(workspace, { recursive: true, force: true }); });

async function run(options: { turnId?: string | null; retryOf?: string; heal?: boolean; followUp?: boolean; status?: 'completed' | 'failed' | 'cancelled' | 'interrupted' }) {
  const job = { jobId: randomUUID(), accountId: 'a', chatType: 'direct' as const, chatId: 'd', provider: (options.heal ? 'codex' : 'claude') as 'codex' | 'claude', prompt: '[圖片]\n請看',
    workspacePath: workspace, generation: 1, status: 'running' as const, sourceType: 'line' as const, sourceMessageId: 'm-1', sourceRequestId: null,
    creationEpoch: 0, revision: '1', ...(options.turnId === null ? {} : { turnId: options.turnId ?? TURN_ID }), ...(options.retryOf ? { retryOfJobId: options.retryOf } : {}) };
  let claimed = false;
  let ended = false;
  const order: string[] = [];
  const final = options.status ?? 'completed';
  const repository = {
    async claimNext() { if (claimed) return null; claimed = true; return job; },
    async getJob() { return { ...job, status: ended ? final : 'running' as const }; },
    async lookupSession() { return options.heal ? { externalSessionId: 'old-thread', generation: 1 } : null; },
    async clearExternalSession() { return true; },
    async enqueueContinuation() {
      order.push('enqueue');
      return { jobId: 'follow-1', accountId: 'a', chatType: 'direct' as const, chatId: 'd', sourceType: 'line' as const, sourceMessageId: 'm-1', status: 'queued' as const, revision: '3' };
    },
    async appendEvent(_id: string, _event: AgentEvent) {},
    async bindSession() {},
    async completeJob() { ended = true; return { ...job, status: 'completed' as const, revision: '2' }; },
    async failJob() { ended = true; return { ...job, status: 'failed' as const, revision: '2' }; },
    async cancelJob() { return { ...job, status: 'cancelled' as const, revision: '2' }; },
  };
  const environment: AgentJobEnvironment = { prepare: async () => ({ ok: true, workspacePath: workspace, tools }) };
  const requests: AgentRunRequest[] = [];
  const asked: ReplyContextInput[] = [];
  const claimedCalls: ConversationTurnJob[] = [];
  const endedCalls: Array<ConversationTurnJob & { status?: string }> = [];
  const resolveReplyContext = async (input: ReplyContextInput): Promise<ReplyContext | null> => { asked.push(input); return { section: '\n\n[turn section]', files: [] }; };
  const service = new AgentService(repository as unknown as AgentRepository, { current: async () => workspace }, {
    async *run(request) {
      requests.push(request);
      yield { type: 'started', externalSessionId: 's' };
      if (options.heal && requests.length === 1) { yield { type: 'failed', code: 'RESUME_NOT_FOUND', message: 'gone', retryable: true, detail: 'resume_not_found' }; return; }
      yield final === 'failed' ? { type: 'failed', code: 'BRIDGE_ERROR', message: 'x', retryable: false } : { type: 'completed', finalText: 'ok' };
    },
    async cancel() {},
  }, undefined, undefined, 1, 30_000, 5_000, 1, undefined, undefined, undefined, undefined, environment,
  undefined, undefined, resolveReplyContext, {
    committedLineSends: async () => 0,
    ...(options.followUp ? { replyPlan: {
      hasPlan: async () => false, sentTexts: () => [], triedCount: async () => 0, discard: () => undefined,
      finish: async (_jobId: string, enqueue: (prompt: string) => Promise<boolean>) => { order.push('follow-up step'); await enqueue('open points'); },
    } } : {}),
    conversationTurns: { async claimed(item) { claimedCalls.push(item); return { messageIds: ['m-1', 'm-2'] }; },
      async ended(item) { order.push(`ended (job active: ${service.isJobActive(item.jobId)})`); endedCalls.push(item); } },
  });
  // The old gate left marks for the next claim of the chat. A Turn job must not take them.
  service.holdQueue(key);
  service.releaseQueue(key, { foldQueued: true, stalled: true, turnMessageIds: ['old-1', 'old-2'] });
  service.kick(key);
  await service.idle();
  return { request: requests[0]!, requests, asked, claimedCalls, endedCalls, job, order };
}

describe('Turn job in AgentService', () => {
  it('asks for the files of its Turn and takes nothing from the memory maps', async () => {
    const { request, asked, job } = await run({});
    expect(asked).toHaveLength(1);
    expect(asked[0]!.turn).toEqual({ turnId: TURN_ID, attachCurrent: true, earlier: true, includeText: false });
    expect(asked[0]!.turnMessageIds).toBeUndefined();
    expect(request.prompt).toContain('[turn section]');
    expect(request.prompt).not.toContain(STALLED_TURN_LINE);
    expect(job.prompt).toBe('[圖片]\n請看');
  });

  it('ends the Turn only after the follow-up step queued its job, while the pump still holds the job', async () => {
    const { order } = await run({ followUp: true });
    expect(order).toEqual(['follow-up step', 'enqueue', 'ended (job active: true)']);
  });

  it('does not end the Turn of an interrupted job: the restart decides', async () => {
    const { endedCalls, claimedCalls } = await run({ status: 'interrupted' });
    expect(claimedCalls).toHaveLength(1);
    expect(endedCalls).toEqual([]);
  });

  it('calls claimed once and ended once, with the final status, when the last job of the Turn ends', async () => {
    const done = await run({});
    expect(done.claimedCalls).toEqual([{ jobId: done.job.jobId, turnId: TURN_ID, accountId: 'a', chatId: 'd' }]);
    expect(done.endedCalls).toEqual([{ jobId: done.job.jobId, turnId: TURN_ID, accountId: 'a', chatId: 'd', status: 'completed' }]);
    const failed = await run({ status: 'failed' });
    expect(failed.endedCalls).toHaveLength(1);
    expect(failed.endedCalls[0]!.status).toBe('failed');
  });

  it('does not call the Session port for a job without a turn_id', async () => {
    const { claimedCalls, endedCalls, asked } = await run({ turnId: null });
    expect(claimedCalls).toEqual([]);
    expect(endedCalls).toEqual([]);
    expect(asked[0]!.turn).toBeUndefined();
  });

  it('builds the Turn context again for the self-heal attempt that starts a fresh session', async () => {
    const { requests, asked } = await run({ heal: true });
    expect(requests).toHaveLength(2);
    // Attempt 1 resumes a stored session: no earlier Turns. Attempt 2 has no resume id: earlier Turns and the Turn files are asked again.
    expect(requests[0]!.resumeSessionId).toBe('old-thread');
    expect(requests[1]!.resumeSessionId).toBeUndefined();
    expect(asked.map((item) => item.turn)).toEqual([
      { turnId: TURN_ID, attachCurrent: true, earlier: false, includeText: false },
      { turnId: TURN_ID, attachCurrent: true, earlier: true, includeText: false },
    ]);
    expect(requests[1]!.prompt).toContain('[turn section]');
    expect(requests[1]!.prompt).toContain('請看');
  });

  it('keeps the Turn id on a continuation job and asks for earlier Turns when its session is new', async () => {
    const { asked } = await run({ retryOf: randomUUID() });
    // The job prompt of a continuation is an instruction, so the Turn text comes from the stored messages.
    expect(asked[0]!.turn).toEqual({ turnId: TURN_ID, attachCurrent: true, earlier: true, includeText: true });
  });
});
