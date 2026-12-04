import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { type AgentEvent, type AgentRunRequest, type InboundEnvelope, type WritableConversationKey } from '@line-agent/contracts';
import { createTestDatabase } from '../../../../../packages/database/src/test-database.js';
import { AccountRepository, AdminRepository, AgentRepository, MessageRepository } from '../../../../../packages/database/src/index.js';
import { newAgentService } from './agent-service-test-support.js';
import { residentKey } from './agent-resident.js';
import { ConversationRepository } from '../../../../../packages/database/src/index.js';
import { ConversationService } from './conversation/conversation-service.js';

/**
 * The physical stop of the reset of `/new` follows the database result (design: one `/new` is one generation increment). The command can run
 * again (the reply failed and the route stays pending) after a new message started a job of the next generation: that job and its resident
 * process must stay alive.
 */
const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const AGENT = 'agent-acct';
const ADMIN_MID = 'mid-admin';
const CHAT = 'mid-retry';
const WORKSPACE = 'C:\\trusted';
const chatKey: WritableConversationKey = { accountId: AGENT, chatType: 'direct', chatId: CHAT };
const adminKey: WritableConversationKey = { accountId: AGENT, chatType: 'direct', chatId: ADMIN_MID };
const route = { eligible: true as const, provider: 'codex' as const, prompt: 'work', workspacePath: WORKSPACE };
let sequence = 0;
function envelope(chatId: string, text = 'work'): InboundEnvelope {
  const id = ++sequence;
  return { eventId: `retry-event-${id}`, accountId: AGENT, chatId, chatType: 'direct', senderId: chatId, messageId: `retry-message-${id}`, kind: 'text', text,
    mentionIds: [], mentionRanges: [], replyToMessageId: null, ingestion: { source: 'live', cursor: `retry-cursor-${id}` },
    occurredAt: '2026-11-01T10:00:00.000Z', attachments: [], raw: {} };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
async function until(predicate: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) { if (await predicate()) return; await tick(); }
  throw new Error('Timed out waiting for service state');
}

database('AgentService: the reset of /new stops only what the database cancelled and only retired residents', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let agents: AgentRepository;
  let messages: MessageRepository;
  let admin: AdminRepository;
  let running: Set<string>;
  let release: Map<string, () => void>;
  let resetPredicates: Array<(key: string) => boolean>;
  const cancelled: string[] = [];
  const services: Array<ReturnType<typeof newAgentService>> = [];

  /** Each run holds until the test releases it; a cancel releases it too (a cancelled process ends). */
  const bridge = {
    async *run(request: AgentRunRequest): AsyncIterable<AgentEvent> {
      running.add(request.jobId);
      try {
        await new Promise<void>((resolve) => { release.set(request.jobId, resolve); });
        yield { type: 'started', externalSessionId: `session-${request.jobId.slice(0, 8)}`, workspacePath: request.workspacePath };
        yield { type: 'completed', finalText: 'ok' };
      } finally { running.delete(request.jobId); }
    },
    async cancel(jobId: string) { cancelled.push(jobId); release.get(jobId)?.(); },
    resetResidents(predicate: (key: string) => boolean) { resetPredicates.push(predicate); return 0; },
  };
  const service = () => { const created = newAgentService(agents, { current: async () => WORKSPACE }, bridge); services.push(created); return created; };
  /** A service whose MCP launcher waits on `gate` in the preparation of a job (after the status check of the pump, before the launch). */
  const serviceWithSlowLauncher = (gate: () => Promise<void>) => {
    const launcher = { mint: () => ({ endpoint: 'http://127.0.0.1:1/mcp', token: `li_job_${'a'.repeat(43)}` }), release: () => undefined, skill: async () => { await gate(); return '# skill'; } };
    const created = newAgentService(agents, { current: async () => WORKSPACE }, bridge, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, launcher);
    services.push(created);
    return created;
  };
  /** The first session lookup of the next claimed job waits on the returned gate (the preparation before the status check of the pump). */
  const holdSessionLookup = () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const original = agents.lookupSession.bind(agents);
    let held = false;
    vi.spyOn(agents, 'lookupSession').mockImplementation(async (...args) => { if (!held) { held = true; await gate; } return original(...args); });
    return { open, entered: () => held };
  };
  const statusOf = async (jobId: string) => (await agents.getJob(jobId))?.status;
  const generationOf = async (chatId: string) => (await pool.query<{ generation: number }>(
    "SELECT generation FROM agent_sessions WHERE chat_id = $1 AND provider = 'claude' AND source_type = 'line'", [chatId])).rows[0]?.generation;
  const lineJob = async (chatId: string) => {
    const result = await messages.ingestAndRoute(envelope(chatId), route);
    if (!result.jobId) throw new Error('expected a routed LINE job');
    return result.jobId;
  };
  /** The `/new` command message and its route. */
  async function command(chatId: string): Promise<string> {
    const message = envelope(chatId, '/new');
    await messages.ingestAndRoute(message, { eligible: false });
    await pool.query("INSERT INTO message_routes (account_id, message_id, action, creation_epoch) VALUES ($1, $2, 'new', (SELECT control_epoch FROM account_control))", [AGENT, message.messageId]);
    return message.messageId;
  }
  const keyOf = (chatId: string, generation: number) => residentKey(['line', 'direct', chatId], generation, 'system');
  /** The last reset call of the bridge: which resident keys it would stop. */
  const stops = (key: string) => resetPredicates.at(-1)?.(key) ?? false;

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    agents = new AgentRepository(pool); messages = new MessageRepository(pool); admin = new AdminRepository(pool);
    const accounts = new AccountRepository(pool);
    await accounts.ensureAccount(AGENT);
    await accounts.setOwnMid(AGENT, 'mid-bot');
    await pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = $1", [AGENT]);
    await accounts.activateControl(AGENT, (await accounts.getControlState()).controlEpoch);
    for (const chatId of [CHAT, ADMIN_MID]) {
      await pool.query("INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ($1, 'direct', $2) ON CONFLICT DO NOTHING", [AGENT, chatId]);
    }
  });
  afterAll(async () => { await close?.(); });
  beforeEach(async () => {
    await pool.query("UPDATE agent_jobs SET status = 'cancelled' WHERE status IN ('queued','running')");
    await pool.query('DELETE FROM agent_sessions');
    await pool.query('DELETE FROM account_administrators');
    running = new Set(); release = new Map(); resetPredicates = []; cancelled.length = 0;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const resolve of release.values()) resolve();
    await Promise.allSettled(services.splice(0).map((svc) => svc.shutdown()));
  });

  it('the first /new stops the running job of the old generation and its resident process, and not the resident of the new generation', async () => {
    const svc = service();
    const old = await lineJob(CHAT);
    svc.kick(chatKey);
    await until(() => running.has(old));
    const messageId = await command(CHAT);
    await svc.resetChat(chatKey, messageId);
    expect(cancelled).toEqual([old]);
    expect(await statusOf(old)).toBe('cancelled');
    expect(await generationOf(CHAT)).toBe(1);
    // The resident of the old job is stopped (it serves a recorded job). An idle resident of the chat stops too; a resident of another chat does not.
    expect(stops(keyOf(CHAT, 0))).toBe(true);
    expect(stops(keyOf(CHAT, 1))).toBe(true);
    expect(stops(keyOf('mid-other-chat', 0))).toBe(false);
  });

  it('a retry of /new keeps the running job of the next generation and its resident alive, and does not raise the generation again', async () => {
    const svc = service();
    const old = await lineJob(CHAT);
    svc.kick(chatKey);
    await until(() => running.has(old));
    const messageId = await command(CHAT);
    await svc.resetChat(chatKey, messageId);
    expect(cancelled).toEqual([old]);
    // A new message starts a job of generation 1; the reply of the command failed, so the command runs again.
    const fresh = await lineJob(CHAT);
    expect((await agents.getJob(fresh))?.generation).toBe(1);
    svc.kick(chatKey);
    await until(() => running.has(fresh));
    cancelled.length = 0;
    const resetCalls = resetPredicates.length;
    await svc.resetChat(chatKey, messageId);
    // The retry stops only the recorded job (none runs now). The job of the next generation runs, so its resident process serves another job:
    // no resident is stopped. The database cancelled nothing.
    expect(cancelled).toEqual([]);
    expect(await statusOf(fresh)).toBe('running');
    expect(running.has(fresh)).toBe(true);
    expect(await generationOf(CHAT)).toBe(1);
    expect(resetPredicates.length).toBe(resetCalls);
    release.get(fresh)!();
    await svc.idle();
    expect(await statusOf(fresh)).toBe('completed');
  });

  it('the UI new session (no command message) stops the old job and the old resident once and keeps the generation at one increment', async () => {
    const svc = service();
    const old = await lineJob(CHAT);
    svc.kick(chatKey);
    await until(() => running.has(old));
    await svc.resetChat(chatKey);
    expect(cancelled).toEqual([old]);
    expect(await generationOf(CHAT)).toBe(1);
    expect(stops(keyOf(CHAT, 0))).toBe(true);
    expect(stops(keyOf(CHAT, 1))).toBe(true);
  });

  describe('physical cancellation is keyed by job', () => {
    it('the chat hold (holdQueue) only stops new claims: a job that was claimed before it and prepares still launches', async () => {
      const svc = service();
      const lookup = holdSessionLookup();
      const job = await lineJob(CHAT);
      svc.kick(chatKey);
      await until(() => lookup.entered());
      // The job is claimed and waits in its preparation (before the status check of the pump). The hold of the chat starts now.
      svc.holdQueue(chatKey);
      lookup.open();
      await until(() => running.has(job));
      expect(cancelled).toEqual([]);
      expect(await statusOf(job)).toBe('running');
      svc.releaseQueue(chatKey);
      release.get(job)!();
      await svc.idle();
      expect(await statusOf(job)).toBe('completed');
    });

    it('cancellation during the preparation: the old job never launches, and the reset returns', async () => {
      let openPreparation!: () => void;
      const preparation = new Promise<void>((resolve) => { openPreparation = resolve; });
      let inPreparation = false;
      const svc = serviceWithSlowLauncher(async () => { inPreparation = true; await preparation; });
      const old = await lineJob(CHAT);
      svc.kick(chatKey);
      // The job passed the status check and waits for the MCP preparation: nothing is launched yet.
      await until(() => inPreparation);
      expect(running.has(old)).toBe(false);
      const messageId = await command(CHAT);
      const reset = svc.resetChat(chatKey, messageId);
      await until(async () => await statusOf(old) === 'cancelled');
      openPreparation();
      await reset;
      await svc.idle();
      // The preparation resumed after the cancellation: the job did not launch and ended as cancelled.
      expect(running.has(old)).toBe(false);
      expect(await statusOf(old)).toBe('cancelled');
      expect(release.has(old)).toBe(false);
    });

    it('a retry of /new while the next-generation job prepares does not cancel it: the job launches, and the retry does not wait for it', async () => {
      const svc = service();
      const first = await lineJob(CHAT);
      svc.kick(chatKey);
      await until(() => running.has(first));
      const messageId = await command(CHAT);
      await svc.resetChat(chatKey, messageId);
      expect(cancelled).toEqual([first]);
      // A new message: its job (generation 1) is claimed and waits in its preparation. The command runs again.
      const lookup = holdSessionLookup();
      const fresh = await lineJob(CHAT);
      svc.kick(chatKey);
      await until(() => lookup.entered());
      cancelled.length = 0;
      await svc.resetChat(chatKey, messageId);
      expect(cancelled).toEqual([]);
      expect(await statusOf(fresh)).toBe('running');
      lookup.open();
      await until(() => running.has(fresh));
      expect(await generationOf(CHAT)).toBe(1);
      release.get(fresh)!();
      await svc.idle();
      expect(await statusOf(fresh)).toBe('completed');
    });

    it('cancellation before the status check with a queued successor in the same pump: the reset waits for the stopped job only, not for the successor', async () => {
      await admin.bindPrimary(AGENT, ADMIN_MID, ADMIN_MID);
      const svc = service();
      const lookup = holdSessionLookup();
      // The old room job is claimed and waits in its preparation, before the status check of the pump.
      const oldRoom = await svc.submitFromUi({ provider: 'codex', requestId: 'room-old', prompt: 'ask' });
      await until(() => lookup.entered());
      const messageId = await command(ADMIN_MID);
      let resetDone = false;
      const reset = svc.resetChat(adminKey, messageId).then(() => { resetDone = true; });
      await until(async () => await statusOf(oldRoom.jobId) === 'cancelled');
      // A room job of the new generation queues behind it, on the same room queue and the same pump (only the admin queue is held).
      const successor = await svc.submitFromUi({ provider: 'codex', requestId: 'room-successor', prompt: 'ask again' });
      lookup.open();
      // The old job resumes, is skipped as cancelled, and the same pump claims and launches the successor, which runs until the test releases it.
      await until(() => running.has(successor.jobId));
      await Promise.race([reset, new Promise((resolve) => setTimeout(resolve, 3000))]);
      expect(resetDone).toBe(true);
      expect(await statusOf(successor.jobId)).toBe('running');
      expect(running.has(oldRoom.jobId)).toBe(false);
      expect(release.has(oldRoom.jobId)).toBe(false);
      release.get(successor.jobId)!();
      await svc.idle();
    });

    it('stopJob has the same rule: it waits for the stopped job only, not for the successor that the same pump claims', async () => {
      const svc = service();
      const lookup = holdSessionLookup();
      const first = await lineJob(CHAT);
      svc.kick(chatKey);
      await until(() => lookup.entered());
      const second = await lineJob(CHAT);
      let stopDone = false;
      const stop = svc.stopJob(chatKey, first).then((stopped) => { stopDone = stopped; });
      await until(async () => await statusOf(first) === 'cancelled');
      lookup.open();
      // The first job resumes, is skipped, and the same pump claims the second job, which runs until the test releases it.
      await until(() => running.has(second));
      await Promise.race([stop, new Promise((resolve) => setTimeout(resolve, 3000))]);
      expect(stopDone).toBe(true);
      expect(await statusOf(second)).toBe('running');
      expect(running.has(first)).toBe(false);
      release.get(second)!();
      await svc.idle();
      expect(await statusOf(second)).toBe('completed');
    });

    it('the reset does not wait for a replacement pump: a new room job that starts while /new stops the old room job keeps running', async () => {
      await admin.bindPrimary(AGENT, ADMIN_MID, ADMIN_MID);
      const svc = service();
      const oldRoom = await svc.submitFromUi({ provider: 'codex', requestId: 'room-before-new', prompt: 'ask' });
      await until(() => running.has(oldRoom.jobId));
      const messageId = await command(ADMIN_MID);
      let resetDone = false;
      const reset = svc.resetChat(adminKey, messageId).then(() => { resetDone = true; });
      await until(() => cancelled.includes(oldRoom.jobId));
      // The room queue starts a replacement pump at once: a new room job that runs until the test releases it.
      const replacement = await svc.submitFromUi({ provider: 'codex', requestId: 'room-replacement', prompt: 'ask again' });
      await until(() => running.has(replacement.jobId));
      await Promise.race([reset, new Promise((resolve) => setTimeout(resolve, 3000))]);
      expect(resetDone).toBe(true);
      expect(await statusOf(replacement.jobId)).toBe('running');
      expect(await statusOf(oldRoom.jobId)).toBe('cancelled');
      release.get(replacement.jobId)!();
      await svc.idle();
    });
  });

  it('the room side: a running room job of the next generation survives the retry of /new in the shared admin chat', async () => {
    await admin.bindPrimary(AGENT, ADMIN_MID, ADMIN_MID);
    const svc = service();
    const messageId = await command(ADMIN_MID);
    await svc.resetChat(adminKey, messageId);
    expect(await generationOf(ADMIN_MID)).toBe(1);
    // A room job now runs on the shared admin session at generation 1.
    const room = await svc.submitFromUi({ provider: 'codex', requestId: 'room-after-new', prompt: 'ask' });
    await until(() => running.has(room.jobId));
    cancelled.length = 0;
    const resetCalls = resetPredicates.length;
    await svc.resetChat(adminKey, messageId);
    expect(cancelled).toEqual([]);
    expect(await statusOf(room.jobId)).toBe('running');
    expect(await generationOf(ADMIN_MID)).toBe(1);
    // A room job of the shared room runs: its resident process serves another job (not recorded with the command), so the retry stops no resident.
    expect(resetPredicates.length).toBe(resetCalls);
    release.get(room.jobId)!();
    await svc.idle();
  });

  it('/new (LINE entry and UI entry) cancels the jobs of the shared Agent room in the same transaction, records them, and the physical stop reaches the running room job (round 7, item 2)', async () => {
    await admin.bindPrimary(AGENT, ADMIN_MID, ADMIN_MID);
    // The same dependencies as the facade: the provider session rows are locked first; `/new` also cancels the shared-room jobs.
    const conversation = new ConversationService({
      repository: new ConversationRepository(pool), jobs: messages, judge: async () => 'unavailable', resolveAdmission: async () => null,
      activeBinding: async () => null, loadTurnMessages: async () => [], onJobQueued: () => undefined, log: () => undefined,
      cancelJobs: async (client, key, options) => {
        await agents.lockChatProviderSessions(client, { chatType: 'direct', chatId: key.chatId });
        const chatJobs = await agents.cancelConversationJobs({ accountId: key.accountId, chatType: 'direct', chatId: key.chatId }, client);
        const roomJobs = options?.includeSharedRoom ? await agents.cancelSharedRoomJobs(client, key) : [];
        return [...chatJobs, ...roomJobs].map((item) => item.jobId);
      },
      bumpGeneration: (client, key, commandMessageId) => agents.bumpConversationGeneration(client, key, commandMessageId) });
    try {
      for (const entry of ['line', 'ui'] as const) {
        const svc = service();
        const room = await svc.submitFromUi({ provider: 'codex', requestId: `room-new-${entry}`, prompt: 'long' });
        await until(() => running.has(room.jobId));
        cancelled.length = 0;
        const commandId = entry === 'line' ? await command(ADMIN_MID) : undefined;
        const outcome = await conversation.closeForCommand({ accountId: AGENT, chatId: ADMIN_MID }, commandId ?? `ui-new:${entry}`, entry === 'ui' ? { ui: true } : {});
        // The room job is cancelled and returned by the same transaction (and recorded with the LINE command).
        expect(outcome.jobIds).toContain(room.jobId);
        expect(await statusOf(room.jobId)).toBe('cancelled');
        if (commandId) expect((await pool.query('SELECT job_ids FROM command_scopes WHERE message_id = $1', [commandId])).rows[0].job_ids).toContain(room.jobId);
        // The physical stop and the resident cleanup get the recorded ids: the running room job is stopped.
        await svc.resetChat(adminKey, commandId, { jobIds: outcome.jobIds });
        expect(cancelled).toContain(room.jobId);
        await svc.idle();
      }
    } finally { conversation.dispose(); }
  });
});
