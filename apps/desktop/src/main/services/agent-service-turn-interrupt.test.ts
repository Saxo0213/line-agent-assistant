import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent, AgentRunRequest, WritableConversationKey } from '@line-agent/contracts';
import type { AgentRepository } from '@line-agent/database';
import type { ResidentTurnOptions } from '@line-agent/agent-bridge';
import { AgentService, INTERRUPT_RESET_MS, STEER_LINE, type ConversationTurnsPort, type TurnGenerationRef } from './agent-service.js';
import { ANSWERED_POINTS_TITLE, REPLAN_LINE, SENT_PARTS_TITLE } from './conversation/turn-prompt.js';
import type { ReplyContext } from './agent-reply-context.js';
import type { AgentJobEnvironment } from './agent-job-environment.js';

/** The number of interim segments that these tests send (the cap of the old window is gone). */
const INTERIM_MAX_SEGMENTS = 5;
const key: WritableConversationKey ={ accountId: 'a', chatType: 'direct', chatId: 'd' };
const tools = { localTools: false, fileRead: false, fileWrite: false, linkedReadDirs: [], projectDirs: [], workspaceRootDir: null, level: 'workspace_write' as const, webTools: false, interactiveApproval: false };
const TURN_ID = randomUUID();
let workspace: string;

beforeEach(async () => { workspace = await realpath(await mkdtemp(join(tmpdir(), 'linejs-turn-int-'))); });
afterEach(async () => { await rm(workspace, { recursive: true, force: true }); });

/** An event source that the test feeds by hand. */
function channel() {
  const items: AgentEvent[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  return {
    push(event: AgentEvent) { items.push(event); wake?.(); },
    close() { closed = true; wake?.(); },
    async *iterate(): AsyncGenerator<AgentEvent> {
      for (;;) {
        if (items.length > 0) { yield items.shift()!; continue; }
        if (closed) return;
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = null;
      }
    },
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(condition: () => boolean, label: string): Promise<void> {
  for (let index = 0; index < 400; index += 1) { if (condition()) return; await sleep(5); }
  throw new Error(`Timed out: ${label}`);
}

function harness(options: { provider?: 'claude' | 'codex'; hasPlan?: boolean; latestGeneration?: 'active' | 'cancelled' | 'replanned' | 'none'; replanRefused?: boolean } = {}) {
  const provider = options.provider ?? 'claude';
  const job = { jobId: randomUUID(), accountId: 'a', chatType: 'direct' as const, chatId: 'd', provider, prompt: 'hello', turnId: TURN_ID,
    workspacePath: workspace, generation: 1, status: 'running' as const, sourceType: 'line' as const, sourceMessageId: '1', sourceRequestId: null,
    creationEpoch: 0, revision: '1' };
  const state = { status: 'running' as 'running' | 'completed' | 'failed' | 'cancelled' };
  const calls = { cancelJob: 0, failJob: 0, completeJob: 0, interim: [] as string[], endedTurns: [] as Array<string | undefined>, events: [] as string[], bound: 0,
    outputs: [] as string[], lifecycle: [] as string[], reactions: [] as string[], prompts: [] as string[], dropOpen: 0, sentTexts: [] as string[] };
  let claimed = false;
  const shares = { value: true };
  const repository = {
    async claimNext() { if (claimed) return null; claimed = true; return job; },
    async getJob() { return { ...job, status: state.status }; },
    async lookupSession() { return null; },
    async clearExternalSession() { return true; },
    async appendEvent(_id: string, event: AgentEvent) { calls.events.push(event.type); },
    async bindSession() { calls.bound += 1; },
    async listJobProjections() { return [{ ...job, status: state.status, revision: '2' }]; },
    async completeJob(_id: string, output: string) { calls.completeJob += 1; calls.outputs.push(output); state.status = 'completed'; return { ...job, status: 'completed' as const, revision: '2' }; },
    async failJob() { if (state.status !== 'running') return null; calls.failJob += 1; state.status = 'failed'; return { ...job, status: 'failed' as const, revision: '2' }; },
    async cancelJob() { if (state.status !== 'running') return null; calls.cancelJob += 1; state.status = 'cancelled'; return { ...job, status: 'cancelled' as const, revision: '2' }; },
    async sharesAgentRoomHistory() { return shares.value; },
  };
  const environment: AgentJobEnvironment = { prepare: async () => ({ ok: true, workspacePath: workspace, tools }) };
  const runs: Array<ReturnType<typeof channel>> = [channel(), channel()];
  let runCount = 0;
  const bridgeCalls = { steer: [] as Array<{ key: string; jobId: string; text: string; uuid: string }>, interrupt: 0, reset: [] as string[], steerResult: 'accepted' as 'accepted' | 'too_late' | 'unsupported',
    interruptResult: true, keys: [] as string[], onReset: undefined as undefined | (() => void) };
  const generation: TurnGenerationRef = { id: 'gen-1', sessionId: 'session-1' };
  const portCalls = { start: 0, replan: 0, end: [] as Array<{ id: string; status: string; reason: string | null }>, echoed: [] as Array<{ messageIds: readonly string[]; generation: TurnGenerationRef | null }>,
    notEchoed: [] as Array<readonly string[]> };
  // The status that the newest generation has now. A REPLAN starts a new generation: it is active.
  const newest = { status: (options.latestGeneration === 'none' ? null : options.latestGeneration ?? 'active') as null | 'active' | 'cancelled' | 'replanned' };
  const conversationTurns: Required<ConversationTurnsPort> = {
    async claimed() { return { messageIds: ['m-1'] }; },
    async ended(item) { calls.endedTurns.push(item.status); },
    async segmentSent() {},
    async startGeneration() { portCalls.start += 1; return generation; },
    async replanGeneration() {
      portCalls.replan += 1;
      if (options.replanRefused) return null;
      newest.status = 'active';
      return { generation: { id: 'gen-2', sessionId: 'session-1' }, turnText: 'first request\nchanged request', toolActions: ['list_targets (3 results)'] };
    },
    async endGeneration(current, status, reason) { portCalls.end.push({ id: current.id, status, reason }); },
    async latestGeneration() { return newest.status === null ? null : { status: newest.status }; },
    async steerEchoed(_job, current, messageIds) { portCalls.echoed.push({ messageIds, generation: current }); },
    async steerNotEchoed(_job, messageIds) { portCalls.notEchoed.push(messageIds); },
  };
  const resolveReplyContext = async (): Promise<ReplyContext | null> => ({ section: '', files: [] });
  const service = new AgentService(repository as unknown as AgentRepository, { current: async () => workspace }, {
    async *run(request: AgentRunRequest) { runCount += 1; calls.prompts.push(request.prompt); yield* runs[runCount - 1]!.iterate(); },
    async *runResident(request: AgentRunRequest, turn: ResidentTurnOptions) { runCount += 1; calls.prompts.push(request.prompt); bridgeCalls.keys.push(turn.key); yield* runs[runCount - 1]!.iterate(); },
    hasResident: () => false,
    steerResident(residentKey: string, jobId: string, text: string, uuid: string) {
      bridgeCalls.steer.push({ key: residentKey, jobId, text, uuid });
      return bridgeCalls.steerResult;
    },
    interruptResident() { bridgeCalls.interrupt += 1; return bridgeCalls.interruptResult; },
    resetResident(residentKey: string) { bridgeCalls.reset.push(residentKey); bridgeCalls.onReset?.(); },
    async cancel() {},
  }, undefined, undefined, 1, 30_000, 5_000, 1,
  async (_jobId, _key, _messageId, _reaction, phase) => { calls.reactions.push(phase); }, undefined,
  async (projection) => { calls.lifecycle.push(projection.status); }, undefined, environment,
  undefined, undefined, resolveReplyContext, {
    committedLineSends: async () => 0,
    isFreeModeJob: async () => false,
    sendInterimText: async (input) => { calls.interim.push(input.text); return true; },
    replyPlan: { hasPlan: async () => options.hasPlan === true, sentTexts: () => calls.sentTexts, triedCount: async () => 0, discard: () => undefined, finish: async () => undefined,
      dropOpenPoints: async () => { calls.dropOpen += 1; return 2; }, answeredPoints: async () => ['point A'] },
    conversationTurns,
  });
  service.kick(key);
  const done = service.idle();
  return { service, job, runs, calls, bridgeCalls, portCalls, state, done, generation, shares, newest, started: () => runCount };
}

describe('Turn interrupt port of AgentService', () => {
  it('steerTurn: unsupported for a Codex run, too_late for a job that does not run, accepted for a Claude resident run', async () => {
    const codex = harness({ provider: 'codex' });
    await until(() => codex.started() === 1, 'codex run');
    expect(await codex.service.steerTurn(codex.job.jobId, 'more', ['m-2'])).toBe('unsupported');
    expect(codex.bridgeCalls.steer).toEqual([]);
    codex.runs[0]!.push({ type: 'completed', finalText: 'ok' }); codex.runs[0]!.close();
    await codex.done;
    expect(await codex.service.steerTurn(codex.job.jobId, 'more', ['m-2'])).toBe('too_late');

    const claude = harness();
    await until(() => claude.bridgeCalls.keys.length === 1, 'resident run');
    expect(await claude.service.steerTurn(claude.job.jobId, 'Ivy too', ['m-2'])).toBe('accepted');
    expect(claude.bridgeCalls.steer).toHaveLength(1);
    expect(claude.bridgeCalls.steer[0]).toMatchObject({ key: claude.bridgeCalls.keys[0], jobId: claude.job.jobId });
    expect(claude.bridgeCalls.steer[0]!.text).toBe(`${STEER_LINE}\nIvy too`);
    expect(claude.bridgeCalls.steer[0]!.uuid).toMatch(/^[0-9a-f-]{36}$/);
    claude.runs[0]!.push({ type: 'completed', finalText: 'ok' }); claude.runs[0]!.close();
    await claude.done;
  });

  it('steerTurn passes the answer of the bridge through and keeps no uuid when the bridge did not accept', async () => {
    const h = harness();
    await until(() => h.bridgeCalls.keys.length === 1, 'resident run');
    h.bridgeCalls.steerResult = 'too_late';
    expect(await h.service.steerTurn(h.job.jobId, 'late', ['m-2'])).toBe('too_late');
    // An echo for that uuid maps to nothing.
    h.runs[0]!.push({ type: 'steer_echo', uuid: h.bridgeCalls.steer[0]!.uuid });
    h.runs[0]!.push({ type: 'completed', finalText: 'ok' }); h.runs[0]!.close();
    await h.done;
    expect(h.portCalls.echoed).toEqual([]);
  });

  it('steer_echo hands the message ids of the uuid to the port with the generation, once', async () => {
    const h = harness();
    await until(() => h.bridgeCalls.keys.length === 1, 'resident run');
    expect(await h.service.steerTurn(h.job.jobId, 'one', ['m-2', 'm-3'])).toBe('accepted');
    const uuid = h.bridgeCalls.steer[0]!.uuid;
    h.runs[0]!.push({ type: 'steer_echo', uuid });
    h.runs[0]!.push({ type: 'steer_echo', uuid });
    h.runs[0]!.push({ type: 'completed', finalText: 'ok' }); h.runs[0]!.close();
    await h.done;
    expect(h.portCalls.echoed).toEqual([{ messageIds: ['m-2', 'm-3'], generation: h.generation }]);
  });

  it('segment_completed sends its text once beyond the cap of interim segments and beyond a reply plan, and the run goes on', async () => {
    const h = harness({ hasPlan: true });
    await until(() => h.bridgeCalls.keys.length === 1, 'resident run');
    for (let index = 0; index < INTERIM_MAX_SEGMENTS + 1; index += 1) h.runs[0]!.push({ type: 'interim_text', text: `interim ${index}` });
    h.runs[0]!.push({ type: 'segment_completed', finalText: 'segment one' });
    h.runs[0]!.push({ type: 'segment_completed', finalText: 'segment two' });
    h.runs[0]!.push({ type: 'completed', finalText: 'final' }); h.runs[0]!.close();
    await h.done;
    // The reply plan exists: no interim text is sent. Both segment texts are sent, once each.
    expect(h.calls.interim).toEqual(['segment one', 'segment two']);
    expect(h.calls.completeJob).toBe(1);

    const open = harness();
    await until(() => open.bridgeCalls.keys.length === 1, 'resident run');
    for (let index = 0; index < INTERIM_MAX_SEGMENTS + 1; index += 1) open.runs[0]!.push({ type: 'interim_text', text: `interim ${index}` });
    open.runs[0]!.push({ type: 'segment_completed', finalText: 'segment one' });
    open.runs[0]!.push({ type: 'completed', finalText: 'final' }); open.runs[0]!.close();
    await open.done;
    expect(open.calls.interim).toEqual(['interim 0', 'interim 1', 'interim 2', 'interim 3', 'interim 4', 'interim 5', 'segment one']);
  });

  it('failed with unechoedSteers sets the verdict queue for exactly those messages, and the run still heals', async () => {
    const h = harness();
    await until(() => h.bridgeCalls.keys.length === 1, 'resident run');
    await h.service.steerTurn(h.job.jobId, 'one', ['m-2']);
    await h.service.steerTurn(h.job.jobId, 'two', ['m-3']);
    await h.service.steerTurn(h.job.jobId, 'three', ['m-4']);
    const [first, second, third] = h.bridgeCalls.steer.map((item) => item.uuid);
    h.runs[0]!.push({ type: 'steer_echo', uuid: third! });
    h.runs[0]!.push({ type: 'failed', code: 'RESIDENT_TURN_TIMEOUT', message: 'timeout', retryable: true, unechoedSteers: [first!, second!] });
    h.runs[0]!.close();
    await until(() => h.bridgeCalls.keys.length === 2, 'self-heal attempt');
    h.runs[1]!.push({ type: 'completed', finalText: 'ok' }); h.runs[1]!.close();
    await h.done;
    expect(h.portCalls.echoed.map((item) => item.messageIds)).toEqual([['m-4']]);
    expect(h.portCalls.notEchoed).toEqual([['m-2', 'm-3']]);
    // One generation for both attempts of the job.
    expect(h.portCalls.start).toBe(1);
    expect(h.portCalls.end).toEqual([{ id: 'gen-1', status: 'completed', reason: null }]);
  });

  it('interrupted with unechoedSteers (held AGY steers) returns exactly those messages to the queue', async () => {
    const h = harness({ latestGeneration: 'cancelled' });
    await until(() => h.bridgeCalls.keys.length === 1, 'resident run');
    await h.service.steerTurn(h.job.jobId, 'one', ['m-2']);
    await h.service.steerTurn(h.job.jobId, 'two', ['m-3']);
    const [first, second] = h.bridgeCalls.steer.map((item) => item.uuid);
    h.state.status = 'cancelled';
    h.runs[0]!.push({ type: 'interrupted', unechoedSteers: [first!, second!] });
    await h.done;
    expect(h.portCalls.notEchoed).toEqual([['m-2', 'm-3']]);
  });

  it('interrupted with a cancelled generation ends the job as cancelled: no self-heal, no second cancel, the Turn ends', async () => {
    const h = harness({ latestGeneration: 'cancelled' });
    await until(() => h.bridgeCalls.keys.length === 1, 'resident run');
    // The controller transaction cancelled the database row before the run reports the interrupt.
    h.state.status = 'cancelled';
    h.runs[0]!.push({ type: 'interrupted' });
    await h.done;
    expect(h.bridgeCalls.keys).toHaveLength(1);
    expect(h.calls.cancelJob).toBe(0);
    expect(h.calls.failJob).toBe(0);
    expect(h.calls.endedTurns).toEqual(['cancelled']);
    expect(h.portCalls.end).toEqual([{ id: 'gen-1', status: 'cancelled', reason: 'cancelled' }]);
    // The controller cancelled the row: the pump still writes the `cancelled` event, publishes the lifecycle and sends the cancel reaction, once each.
    expect(h.calls.events.filter((type) => type === 'cancelled')).toHaveLength(1);
    expect(h.calls.lifecycle.filter((status) => status === 'cancelled')).toHaveLength(1);
    expect(h.calls.reactions.filter((phase) => phase === 'cancelled')).toHaveLength(1);
  });

  it('REPLAN: the same job runs again with the REPLAN prompt, completes once with the second result; no reaction, no final text and no Turn end for the first generation', async () => {
    const h = harness({ latestGeneration: 'active' });
    await until(() => h.bridgeCalls.keys.length === 1, 'resident run');
    for (let index = 0; index < INTERIM_MAX_SEGMENTS; index += 1) h.runs[0]!.push({ type: 'interim_text', text: `part ${index}` });
    h.calls.sentTexts.push('answer one');
    await until(() => h.calls.interim.length === INTERIM_MAX_SEGMENTS, 'interim parts');
    // The Interrupt Controller: generation replanned (its own transaction), then the interrupt; the run ends with `interrupted`.
    h.newest.status = 'replanned';
    h.runs[0]!.push({ type: 'interrupted' });
    await until(() => h.bridgeCalls.keys.length === 2, 'second generation');
    expect(h.portCalls.replan).toBe(1);
    expect(h.calls.dropOpen).toBe(1);
    expect(h.calls.completeJob).toBe(0);
    expect(h.calls.endedTurns).toEqual([]);
    const prompt = h.calls.prompts[1]!;
    expect(prompt).toContain(REPLAN_LINE);
    expect(prompt).toContain('first request\nchanged request');
    expect(prompt).toContain(SENT_PARTS_TITLE);
    for (let index = 0; index < INTERIM_MAX_SEGMENTS; index += 1) expect(prompt).toContain(`part ${index}`);
    expect(prompt).toContain('answer one');
    expect(prompt).toContain(ANSWERED_POINTS_TITLE);
    expect(prompt).toContain('point A');
    expect(prompt).toContain('list_targets (3 results)');
    // There is no cap of interim segments: a part of generation 2 is sent (the send queue of the chat spaces it).
    h.runs[1]!.push({ type: 'interim_text', text: 'new part' });
    await until(() => h.calls.interim.includes('new part'), 'new part');
    h.runs[1]!.push({ type: 'completed', finalText: 'second result' }); h.runs[1]!.close();
    await h.done;
    expect(h.calls.completeJob).toBe(1);
    expect(h.calls.outputs[0]).toContain('second result');
    expect(h.calls.endedTurns).toEqual(['completed']);
    // Only the last generation ends with the job; the replanned one stays as the controller set it.
    expect(h.portCalls.end).toEqual([{ id: 'gen-2', status: 'completed', reason: null }]);
    expect(h.calls.reactions.filter((phase) => phase !== 'running')).toEqual(['completed']);
  });

  it('a result that comes together with the REPLAN (Codex case: the run ends normally) does not complete the job; the second generation runs', async () => {
    const h = harness({ provider: 'codex', latestGeneration: 'replanned' });
    await until(() => h.started() === 1, 'codex run');
    h.runs[0]!.push({ type: 'completed', finalText: 'old result' }); h.runs[0]!.close();
    await until(() => h.started() === 2, 'second generation');
    expect(h.calls.completeJob).toBe(0);
    expect(h.calls.prompts[1]).toContain(REPLAN_LINE);
    h.runs[1]!.push({ type: 'completed', finalText: 'new result' }); h.runs[1]!.close();
    await h.done;
    expect(h.calls.completeJob).toBe(1);
    expect(h.calls.outputs[0]).toContain('new result');
    expect(h.calls.outputs[0]).not.toContain('old result');
    expect(h.portCalls.end).toEqual([{ id: 'gen-2', status: 'completed', reason: null }]);
  });

  it('a result that comes together with the CANCEL does not complete the job: it ends as cancelled', async () => {
    const h = harness({ latestGeneration: 'cancelled' });
    await until(() => h.bridgeCalls.keys.length === 1, 'resident run');
    h.state.status = 'cancelled';
    h.runs[0]!.push({ type: 'completed', finalText: 'late result' }); h.runs[0]!.close();
    await h.done;
    expect(h.calls.completeJob).toBe(0);
    expect(h.calls.endedTurns).toEqual(['cancelled']);
    expect(h.calls.events.filter((type) => type === 'cancelled')).toHaveLength(1);
    expect(h.calls.reactions.filter((phase) => phase === 'cancelled')).toHaveLength(1);
    expect(h.portCalls.end).toEqual([{ id: 'gen-1', status: 'cancelled', reason: 'cancelled' }]);
  });

  it('REPLAN when the Session cannot start the next generation (a stop came first): the running job fails once, nothing runs again', async () => {
    // The port refuses: the Session is not interrupting for this job any more.
    const h = harness({ latestGeneration: 'replanned', replanRefused: true });
    await until(() => h.bridgeCalls.keys.length === 1, 'resident run');
    h.runs[0]!.push({ type: 'interrupted' });
    await h.done;
    expect(h.bridgeCalls.keys).toHaveLength(1);
    expect(h.calls.failJob).toBe(1);
    expect(h.portCalls.end).toEqual([{ id: 'gen-1', status: 'failed', reason: 'REPLAN_UNAVAILABLE' }]);
  });

  it('interrupted that no generation explains fails the job once and never heals', async () => {
    const h = harness({ latestGeneration: 'active' });
    await until(() => h.bridgeCalls.keys.length === 1, 'resident run');
    h.runs[0]!.push({ type: 'interrupted' });
    await h.done;
    expect(h.bridgeCalls.keys).toHaveLength(1);
    expect(h.calls.failJob).toBe(1);
    expect(h.portCalls.end).toEqual([{ id: 'gen-1', status: 'failed', reason: 'INTERRUPTED' }]);
  });

  it('interruptTurn resolves at the interrupted event and does not reset the process', async () => {
    const h = harness({ latestGeneration: 'cancelled' });
    await until(() => h.bridgeCalls.keys.length === 1, 'resident run');
    h.state.status = 'cancelled';
    const interrupting = h.service.interruptTurn(h.job.jobId);
    h.runs[0]!.push({ type: 'interrupted' });
    await interrupting;
    await h.done;
    expect(h.bridgeCalls.interrupt).toBe(1);
    expect(h.bridgeCalls.reset).toEqual([]);
    expect(h.state.status).toBe('cancelled');
  });

  it('interruptTurn resets the resident process after 2 s without an end event, and resolves after the run stopped; the job status stays', async () => {
    const h = harness({ latestGeneration: 'replanned' });
    await until(() => h.bridgeCalls.keys.length === 1, 'resident run');
    // The reset ends the run of the fake process with a failure, as the bridge does.
    h.bridgeCalls.onReset = () => { h.runs[0]!.push({ type: 'failed', code: 'BRIDGE_ERROR', message: 'process closed', retryable: false }); h.runs[0]!.close(); };
    const started = Date.now();
    await h.service.interruptTurn(h.job.jobId);
    expect(Date.now() - started).toBeGreaterThanOrEqual(INTERRUPT_RESET_MS - 50);
    expect(h.bridgeCalls.reset).toEqual([h.bridgeCalls.keys[0]]);
    // The failure after the reset is the interrupt, not a failure of the job: the generation decides (replanned), the same job runs again.
    await until(() => h.bridgeCalls.keys.length === 2, 'second generation');
    h.runs[1]!.push({ type: 'completed', finalText: 'after reset' }); h.runs[1]!.close();
    await h.done;
    expect(h.calls.failJob).toBe(0);
    expect(h.calls.completeJob).toBe(1);
    expect(h.bridgeCalls.reset).toHaveLength(1);
  });

  it('interruptTurn resets at once when the bridge refuses the interrupt request', async () => {
    const h = harness({ latestGeneration: 'cancelled' });
    await until(() => h.bridgeCalls.keys.length === 1, 'resident run');
    h.state.status = 'cancelled';
    h.bridgeCalls.interruptResult = false;
    h.bridgeCalls.onReset = () => { h.runs[0]!.push({ type: 'failed', code: 'BRIDGE_ERROR', message: 'process closed', retryable: false }); h.runs[0]!.close(); };
    const started = Date.now();
    await h.service.interruptTurn(h.job.jobId);
    expect(Date.now() - started).toBeLessThan(INTERRUPT_RESET_MS);
    expect(h.bridgeCalls.reset).toHaveLength(1);
    await h.done;
  });

  it('roomBusyForJob is true only when the chat shares the room session and a room job runs', async () => {
    const h = harness();
    await until(() => h.bridgeCalls.keys.length === 1, 'resident run');
    // No room job runs: the chat job itself is the only active job.
    expect(await h.service.roomBusyForJob(h.job.jobId)).toBe(false);
    // A room job runs (the room queue key has an active job).
    const activeJobs = (h.service as unknown as { activeJobs: Map<string, string> }).activeJobs;
    activeJobs.set(JSON.stringify([null, null, null]), 'room-job');
    expect(await h.service.roomBusyForJob(h.job.jobId)).toBe(true);
    // The chat does not share the room session: not busy.
    h.shares.value = false;
    expect(await h.service.roomBusyForJob(h.job.jobId)).toBe(false);
    activeJobs.delete(JSON.stringify([null, null, null]));
    h.runs[0]!.push({ type: 'completed', finalText: 'ok' }); h.runs[0]!.close();
    await h.done;
  });

  it('starts one generation and ends it as completed (no reason) or failed (the failure code)', async () => {
    const done = harness();
    await until(() => done.bridgeCalls.keys.length === 1, 'resident run');
    done.runs[0]!.push({ type: 'completed', finalText: 'ok' }); done.runs[0]!.close();
    await done.done;
    expect(done.portCalls.start).toBe(1);
    expect(done.portCalls.end).toEqual([{ id: 'gen-1', status: 'completed', reason: null }]);

    const failed = harness();
    await until(() => failed.bridgeCalls.keys.length === 1, 'resident run');
    failed.runs[0]!.push({ type: 'failed', code: 'BRIDGE_ERROR', message: 'x', retryable: false }); failed.runs[0]!.close();
    await failed.done;
    expect(failed.portCalls.start).toBe(1);
    expect(failed.portCalls.end).toEqual([{ id: 'gen-1', status: 'failed', reason: 'BRIDGE_ERROR' }]);
  });
});
