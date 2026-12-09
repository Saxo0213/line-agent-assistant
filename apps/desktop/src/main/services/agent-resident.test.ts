import { describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { agentUpgradeNoticeText, prepareAgentUpgradeNotice, type AgentUpgradeNotice } from './agent-upgrade-notice.js';
import { AgentService } from './agent-service.js';
import { fullToolsEnvironment } from './agent-service-test-support.js';
import type { AgentEvent, AgentRunRequest, WritableConversationKey } from '@line-agent/contracts';
import type { AgentRepository } from '@line-agent/database';
import { NO_LOCAL_FILE_MEMORY_RULE } from '@line-agent/agent-bridge';
import { buildResidentPrompt, parseResidentKey, residentIdentity, residentKey, residentSessionKey } from './agent-resident.js';
import { newAgentService } from './agent-service-test-support.js';
import type { AgentRunner, InternalMcpLauncher } from './agent-service.js';
import { GROUP_MENTION_LINE, AGENT_ROOM_HISTORY_HINT, formatAskerLine, formatIdentityBlock, withIdentityBlock, withMcpSkill, withOutputChannel, type JobIdentityView } from './mcp-skill.js';

const groupIdentity: JobIdentityView = { agent: { accountId: 'a', name: 'Bot' }, admin: { accountId: 'a', chatId: 'uadmin', name: 'Admin' },
  current: { accountId: 'a', chatType: 'group', chatId: 'g1', title: 'Team', isAdmin: false, askerName: 'Mei' } };

describe('resident key', () => {
  it('round-trips a LINE key and the room key', () => {
    const line = residentKey(residentIdentity({ accountId: 'a', chatType: 'direct', chatId: 'c' }), 4, 'claude');
    // The identity of a LINE chat has no account.
    expect(line).toBe('["claude",["line","direct","c"],4,"claude"]');
    expect(parseResidentKey(line)).toEqual({ provider: 'claude', identity: ['line', 'direct', 'c'], generation: 4, sourceId: 'claude' });
    expect(residentKey(residentIdentity({ accountId: 'b', chatType: 'direct', chatId: 'c' }), 4, 'claude')).toBe(line);
    const room = residentKey(residentIdentity({ accountId: null, chatType: null, chatId: null }), 1, 'acct-0123456789');
    expect(room).toBe('["claude",["ui"],1,"acct-0123456789"]');
    expect(parseResidentKey(room)).toEqual({ provider: 'claude', identity: ['ui'], generation: 1, sourceId: 'acct-0123456789' });
    // An AGY resident has its own provider in the key, so it never shares a key with a Claude resident of the same chat.
    const agy = residentKey(residentIdentity({ accountId: 'a', chatType: 'direct', chatId: 'c' }), 4, 'agy', 'agy');
    expect(agy).toBe('["agy",["line","direct","c"],4,"agy"]');
    expect(parseResidentKey(agy)).toEqual({ provider: 'agy', identity: ['line', 'direct', 'c'], generation: 4, sourceId: 'agy' });
    expect(residentSessionKey(['line', 'direct', 'c'], 'agy')).toEqual({ chatType: 'direct', chatId: 'c', provider: 'agy', sourceType: 'line' });
    expect(parseResidentKey('not json')).toBeNull();
    expect(parseResidentKey('["codex",["ui"],1,"codex"]')).toBeNull();
    expect(parseResidentKey('["claude",["line","a"],1,"claude"]')).toBeNull();
    expect(parseResidentKey('["claude",["line","a","direct","c"],1,"claude"]')).toBeNull();
    expect(parseResidentKey('["claude",["ui"],1]')).toBeNull();
    expect(parseResidentKey('["claude",["ui"],1,"bad id"]')).toBeNull();
  });
});

describe('resident prompt builder', () => {
  const base = { sourceType: 'line' as const, skill: 'SKILL', mcp: true, historyEligible: true, identity: groupIdentity,
    visiblePrompt: 'hello', projectFolderSection: '\n\nFOLDERS', personaSection: '\n\nPERSONA', replySection: '\n\nREPLY', attachmentSection: '\n\nFILES' };

  it('puts the fixed parts in the system prompt and the per-turn parts in the message', () => {
    const { systemPrompt, message } = buildResidentPrompt(base);
    const block = formatIdentityBlock(groupIdentity, { asker: false });
    expect(systemPrompt).toBe(`SKILL\n\n---\n\n${withOutputChannel('', 'line').trimEnd()}\n\n${AGENT_ROOM_HISTORY_HINT}\n\n${block}\n\nFOLDERS\n\nPERSONA`);
    expect(block).not.toContain('提問者');
    expect(block).toContain(GROUP_MENTION_LINE);
    expect(message).toBe('提問者：Mei\n\nhello\n\nREPLY\n\nFILES');
  });

  it('adds no asker line outside group and room chats and leaves the MCP parts out without MCP', () => {
    const direct: JobIdentityView = { ...groupIdentity, current: { ...groupIdentity.current!, chatType: 'direct' } };
    expect(buildResidentPrompt({ ...base, identity: direct }).message).toBe('hello\n\nREPLY\n\nFILES');
    expect(formatAskerLine(direct)).toBeNull();
    const none = buildResidentPrompt({ ...base, mcp: false, identity: null, historyEligible: false });
    expect(none.systemPrompt).toBe('FOLDERS\n\nPERSONA');
  });

  it('puts the memory section last in the message and never in the system prompt', () => {
    const { systemPrompt, message } = buildResidentPrompt({ ...base, waitingSessionsSection: '\n\nWAIT', chatNotesSection: '\n\nNOTES', memorySection: '\n\n<memory-context>M</memory-context>' });
    expect(message.endsWith('FILES\n\nWAIT\n\nNOTES\n\n<memory-context>M</memory-context>')).toBe(true);
    expect(systemPrompt).not.toContain('memory-context');
  });

  it('keeps each part text equal to the one-shot parts', () => {
    const oneShot = withMcpSkill('SKILL', withOutputChannel(withIdentityBlock('hello', formatIdentityBlock(groupIdentity)), 'line'));
    expect(oneShot).toContain('提問者：Mei');
    expect(formatIdentityBlock(groupIdentity)).toContain(formatAskerLine(groupIdentity)!);
  });
});

const key: WritableConversationKey = { accountId: 'a', chatType: 'direct', chatId: 'c' };

function serviceFixture(provider: 'claude' | 'codex' | 'agy', sourceType: 'line' | 'schedule', bridgeExtra: Partial<AgentRunner>,
  resumed?: { sessionId: string; notice: AgentUpgradeNotice }) {
  const job = { jobId: 'job-r', accountId: sourceType === 'line' ? 'a' : null, chatType: sourceType === 'line' ? 'direct' as const : null,
    chatId: sourceType === 'line' ? 'c' : null, provider, prompt: 'hi', workspacePath: 'C:\\trusted', generation: 3, status: 'running' as const,
    sourceType, sourceMessageId: sourceType === 'line' ? 'm1' : null, sourceRequestId: sourceType === 'line' ? null : 'schedule:1', creationEpoch: 1, revision: '1' };
  let claimed = false;
  const appended: AgentEvent[] = [];
  const repository = {
    async claimNext() { if (claimed) return null; claimed = true; return job; },
    async getJob() { return job; },
    async sharesAgentRoomHistory() { return false; },
    // The resident keys of this fixture have generation 3: the cleanup of a stop stops up to the current generation.
    async currentResidentGeneration() { return 3; },
    async listJobProjections() { return []; },
    async describeJobIdentity() { return { agent: null, admin: null, current: null }; },
    async lookupSession() { return resumed ? { externalSessionId: resumed.sessionId, generation: 3 } : null; },
    async appendEvent(_id: string, event: AgentEvent) { appended.push(event); },
    async bindSession() {},
    async completeJob() { return { ...job, status: 'completed' as const, revision: '2' }; },
    async failJob() { return { ...job, status: 'failed' as const, revision: '2' }; },
    async cancelJob() { return { ...job, status: 'cancelled' as const, revision: '2' }; },
    async cancelConversationJobs() { return []; },
  };
  const calls: string[] = [];
  const turns: Array<{ request: AgentRunRequest; key: string; systemPrompt: string | undefined; endpoint: string | null }> = [];
  const bound: unknown[] = [];
  const reset: string[][] = [];
  const done = async function* (): AsyncGenerator<AgentEvent> { yield { type: 'started', externalSessionId: 's' }; yield { type: 'completed', finalText: 'ok' }; };
  const bridge: AgentRunner = {
    async *run(request) { calls.push('run'); void request; yield* done(); },
    async *runResident(request, turn) {
      calls.push('runResident'); turns.push({ request, key: turn.key, systemPrompt: turn.systemPrompt, endpoint: turn.mcpEndpoint });
      bound.push(turn.bindMcp(true), turn.bindMcp(false));
      yield* done();
    },
    resetResidents(predicate) { reset.push(['k']); this_keys.forEach((k) => { if (predicate(k.key)) k.hit = true; }); return 0; },
    async cancel() {},
    ...bridgeExtra,
  };
  const this_keys: Array<{ key: string; hit: boolean }> = [
    { key: residentKey(residentIdentity(key), 3, 'claude'), hit: false }, { key: residentKey(['ui'], 3, 'claude'), hit: false },
    { key: residentKey(['line', 'direct', 'other'], 3, 'claude'), hit: false }];
  const launcher: InternalMcpLauncher = { mint: () => null, release: () => undefined, skill: async () => 'SKILL', endpoint: () => 'http://127.0.0.1:1/mcp',
    bindResident: (input) => (input.fresh ? { endpoint: 'http://127.0.0.1:1/mcp', token: 'tok' } : { endpoint: 'http://127.0.0.1:1/mcp', rebound: true }) };
  const runs: AgentRunRequest[] = [];
  const baseRun = bridge.run.bind(bridge);
  bridge.run = (request, ...rest) => { runs.push(request); return baseRun(request, ...rest); };
  const service = resumed
    ? new AgentService(repository as unknown as AgentRepository, { current: async () => 'C:\\trusted' }, bridge,
      undefined, undefined, 1, 30_000, 5_000, 1, undefined, undefined, undefined, launcher, fullToolsEnvironment,
      undefined, undefined, undefined, { upgradeNotice: resumed.notice })
    : newAgentService(repository as unknown as AgentRepository, { current: async () => 'C:\\trusted' }, bridge,
      undefined, undefined, 1, 30_000, 5_000, 1, undefined, undefined, undefined, launcher);
  return { service, calls, turns, runs, bound, appended, this_keys, repository };
}

describe('AgentService resident path', () => {
  it('runs a Claude LINE job on runResident with the split prompt and the bound token', async () => {
    const f = serviceFixture('claude', 'line', {});
    f.service.kick(key);
    await f.service.idle();
    expect(f.calls).toEqual(['runResident']);
    expect(f.turns[0]!.key).toBe(residentKey(residentIdentity(key), 3, 'claude'));
    expect(f.turns[0]!.endpoint).toBe('http://127.0.0.1:1/mcp');
    expect(f.turns[0]!.systemPrompt).toContain('SKILL');
    expect(f.turns[0]!.request.prompt).toBe('hi');
    expect(f.bound).toEqual([{ token: 'tok' }, 'rebound']);
    expect(f.appended.find((event) => event.type === 'mcp_status')).toMatchObject({ status: 'configured' });
  });

  it('runs an AGY LINE job on runResident with an AGY resident key, the split system prompt and the bound token', async () => {
    const f = serviceFixture('agy', 'line', {});
    f.service.kick(key);
    await f.service.idle();
    expect(f.calls).toEqual(['runResident']);
    expect(f.turns[0]!.request.provider).toBe('agy');
    expect(f.turns[0]!.key).toBe(residentKey(residentIdentity(key), 3, 'agy', 'agy'));
    expect(parseResidentKey(f.turns[0]!.key)).toMatchObject({ provider: 'agy', sourceId: 'agy' });
    expect(f.turns[0]!.systemPrompt).toContain('SKILL');
    expect(f.turns[0]!.request.prompt).toBe('hi');
    expect(f.bound).toEqual([{ token: 'tok' }, 'rebound']);
  });

  it('keeps an AGY schedule run on the one-shot path', async () => {
    const f = serviceFixture('agy', 'schedule', {});
    f.service.kick({ accountId: null, chatType: 'schedule', chatId: null });
    await f.service.idle();
    expect(f.calls).toEqual(['run']);
  });

  it('adds the memory blocks of the job to the run message of Claude and Codex alike, never to the system prompt', async () => {
    const blocks = '\n\n<memory-context>\n[m1] fact\n</memory-context>';
    const claude = serviceFixture('claude', 'line', {});
    (claude.repository as unknown as { memoryInjection: (jobId: string) => Promise<string> }).memoryInjection = async () => blocks;
    claude.service.kick(key);
    await claude.service.idle();
    expect(claude.turns[0]!.request.prompt).toBe(`hi${blocks}`);
    expect(claude.turns[0]!.systemPrompt).not.toContain('memory-context');
    const codex = serviceFixture('codex', 'line', {});
    (codex.repository as unknown as { memoryInjection: (jobId: string) => Promise<string> }).memoryInjection = async () => blocks;
    codex.service.kick(key);
    await codex.service.idle();
    expect(codex.runs[0]!.prompt.endsWith(blocks)).toBe(true);
  });

  it('keeps the no-local-file-memory rule out of the user message (the bridge adds it to the system prompt of every Claude run)', async () => {
    const f = serviceFixture('claude', 'line', {});
    f.service.kick(key);
    await f.service.idle();
    expect(f.turns[0]!.request.prompt).not.toContain(NO_LOCAL_FILE_MEMORY_RULE);
  });

  it('runs the job without the blocks when the memory read fails', async () => {
    const claude = serviceFixture('claude', 'line', {});
    (claude.repository as unknown as { memoryInjection: (jobId: string) => Promise<string> }).memoryInjection = async () => { throw new Error('db down'); };
    claude.service.kick(key);
    await claude.service.idle();
    expect(claude.turns[0]!.request.prompt).toBe('hi');
  });

  it('keeps Codex jobs and schedule runs on run()', async () => {
    const codex = serviceFixture('codex', 'line', {});
    codex.service.kick(key);
    await codex.service.idle();
    expect(codex.calls).toEqual(['run']);
    const schedule = serviceFixture('claude', 'schedule', {});
    schedule.service.kick({ accountId: null, chatType: 'schedule', chatId: null });
    await schedule.service.idle();
    expect(schedule.calls).toEqual(['run']);
  });

  it('puts the upgrade notice at the start of the run message of the first resumed job only, never in the stored prompt', async () => {
    const text = agentUpgradeNoticeText('9.9.9');
    for (const provider of ['claude', 'codex'] as const) {
      const notice = await prepareAgentUpgradeNotice({ file: path.join(await mkdtemp(path.join(os.tmpdir(), 'agent-notice-')), 'n.json'),
        version: '9.9.9', listSessionIds: async () => ['old-session'] });
      const sentPrompt = (f: ReturnType<typeof serviceFixture>) => (provider === 'claude' ? f.turns[0]! .request : f.runs[0]!);
      const first = serviceFixture(provider, 'line', {}, { sessionId: 'old-session', notice });
      first.service.kick(key);
      await first.service.idle();
      expect(sentPrompt(first).prompt).toBe(`${text}\n\nhi`);
      expect(sentPrompt(first).resumeSessionId).toBe('old-session');
      expect(await first.repository.getJob()).toMatchObject({ prompt: 'hi' });
      // The same session again: no second notice.
      const second = serviceFixture(provider, 'line', {}, { sessionId: 'old-session', notice });
      second.service.kick(key);
      await second.service.idle();
      expect(sentPrompt(second).prompt).toBe('hi');
    }
  });

  it('stopChat resets the idle residents of that chat only (every generation of its identity), not the residents of another chat', async () => {
    const f = serviceFixture('claude', 'line', {});
    await f.service.stopChat(key, { jobIds: [], replay: false });
    expect(f.this_keys.map((k) => k.hit)).toEqual([true, false, false]);
  });

  it('stopChat of a command for a chat without a Session applies it once (applyChatStop) and stops the residents; a retry applies nothing again (round 5, item 7)', async () => {
    const f = serviceFixture('claude', 'line', {});
    const calls: string[] = [];
    (f.repository as unknown as { applyChatStop: (k: unknown, id: string) => Promise<unknown> }).applyChatStop = async (_k, id) => {
      calls.push(id);
      return { jobIds: [], replay: calls.length > 1 };
    };
    await f.service.stopChat(key, { commandMessageId: 'group-stop' });
    await f.service.stopChat(key, { commandMessageId: 'group-stop' });
    expect(calls).toEqual(['group-stop', 'group-stop']);
    expect(f.this_keys.map((k) => k.hit)).toEqual([true, false, false]);
  });

  it('stopChat also resets the Agent room key while the room shares the chat', async () => {
    const f = serviceFixture('claude', 'line', {});
    (f.repository as unknown as { sharesAgentRoomHistory: () => Promise<boolean> }).sharesAgentRoomHistory = async () => true;
    await f.service.stopChat(key, { jobIds: [], replay: false });
    expect(f.this_keys.map((k) => k.hit)).toEqual([true, true, false]);
  });

  it('resetChat of a /new that has no record (applied before the upgrade) stops no resident process (round 5, item 5)', async () => {
    const f = serviceFixture('claude', 'line', {});
    (f.repository as unknown as { resetConversationForMessage: () => Promise<unknown> }).resetConversationForMessage = async () =>
      ({ result: 'already_applied', cancelledJobIds: [], cancelledJobs: [], recorded: false });
    await f.service.resetChat(key, 'old-new-command');
    expect(f.this_keys.map((k) => k.hit)).toEqual([false, false, false]);
    // With a record the residents of the chat stop (a fresh service: the first reset released its queue, which started the fixture job).
    const g = serviceFixture('claude', 'line', {});
    (g.repository as unknown as { resetConversationForMessage: () => Promise<unknown> }).resetConversationForMessage = async () =>
      ({ result: 'already_applied', cancelledJobIds: [], cancelledJobs: [], recorded: true });
    await g.service.resetChat(key, 'recorded-new-command');
    expect(g.this_keys.map((k) => k.hit)).toEqual([true, false, false]);
  });

  it('noteAgentPolicyChanged marks every resident stale', () => {
    let seen = false;
    const f = serviceFixture('claude', 'line', { markResidentsStale(predicate) { seen = predicate('anything'); return 0; } });
    f.service.noteAgentPolicyChanged();
    expect(seen).toBe(true);
  });
});
