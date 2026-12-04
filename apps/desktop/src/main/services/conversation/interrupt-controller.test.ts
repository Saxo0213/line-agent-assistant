import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { AccountRepository, AgentRepository, ConversationReplyItemsRepository, ConversationRepository, MessageRepository, startGeneration, type TurnJobDecision } from '@line-agent/database';
import { chatQueueLockKey } from '../../../../../../packages/database/src/agent-sessions.js';
import { createTestDatabase } from '../../../../../../packages/database/src/test-database.js';
import type { JevMidTurnInput, JevMidTurnResult } from '../jev-mid-turn-judge.js';
import { ConversationService, type TurnMessageContent } from './conversation-service.js';
import { InterruptController, type TurnInterruptPort } from './interrupt-controller.js';

const ACCOUNT = 'interrupt-account';
const eligible: TurnJobDecision = { eligible: true, provider: 'claude', prompt: 'ignored', workspacePath: 'C:\\trusted' };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 4000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await predicate()) return;
    await sleep(15);
  }
  throw new Error('waitFor timed out');
}

const verdict = (v: 'supplement' | 'redirect' | 'stop' | 'new_topic' | 'ack', probability: number | null = 0.95): JevMidTurnResult => ({ kind: 'verdict', verdict: v, probability });

/** One scripted answer of the fake judge. `ignoreSignal`: the call does not stop at the abort (a late result). */
interface Scripted { result: JevMidTurnResult; delayMs?: number; ignoreSignal?: boolean }

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

database('InterruptController (real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let repository: ConversationRepository;
  let sequence = 0;
  const closers: Array<() => void> = [];

  interface Harness {
    chatId: string;
    sessionId: string;
    jobId: string;
    turnId: string;
    controller: InterruptController;
    judgeInputs: JevMidTurnInput[];
    script: Scripted[];
    steerCalls: Array<{ jobId: string; text: string; messageIds: readonly string[] }>;
    interruptCalls: string[];
    /** What the database looked like when `interrupt` was called (the proof that the port runs after the commit). */
    atInterrupt: Array<{ state: string; generation: string | undefined; jobStatus: string }>;
    port: { steer: 'accepted' | 'too_late' | 'unsupported'; roomBusy: boolean; hangInterrupt: boolean };
    notified: string[];
    logs: string[];
    send(messageId: string, kind?: string, text?: string | null): Promise<void>;
    settle(): Promise<void>;
  }

  /** A Session with a running Turn job, state processing, and (unless `generation` is false) an active generation at version 1. */
  async function running(options: { generation?: boolean; judgeTimeoutMs?: number } = {}): Promise<Harness> {
    const chatId = `interrupt-chat-${(sequence += 1)}`;
    const contents = new Map<string, TurnMessageContent>();
    const judgeInputs: JevMidTurnInput[] = [];
    const script: Scripted[] = [];
    const steerCalls: Harness['steerCalls'] = [];
    const interruptCalls: string[] = [];
    const atInterrupt: Harness['atInterrupt'] = [];
    const port = { steer: 'accepted' as 'accepted' | 'too_late' | 'unsupported', roomBusy: false, hangInterrupt: false };
    const notified: string[] = [];
    const logs: string[] = [];
    const jobs = new MessageRepository(pool);
    const agentRepository = new AgentRepository(pool);
    const holder: { sessionId: string; jobId: string } = { sessionId: '', jobId: '' };
    const turnPort: TurnInterruptPort = {
      steer: async (jobId, text, messageIds) => { steerCalls.push({ jobId, text, messageIds }); return port.steer; },
      interrupt: async (jobId) => {
        interruptCalls.push(jobId);
        const session = (await pool.query('SELECT state FROM conversation_sessions WHERE session_id = $1', [holder.sessionId])).rows[0];
        const generation = (await pool.query('SELECT status FROM conversation_generations WHERE job_id = $1 ORDER BY seq DESC LIMIT 1', [jobId])).rows[0];
        const job = (await pool.query('SELECT status FROM agent_jobs WHERE job_id = $1', [jobId])).rows[0];
        atInterrupt.push({ state: session.state, generation: generation?.status, jobStatus: job.status });
        // interrupt of the real port resolves only after the run stopped: a test can keep it open for ever.
        if (port.hangInterrupt) await new Promise<void>(() => undefined);
      },
      roomBusy: async () => port.roomBusy,
    };
    const cancelJobs: ConstructorParameters<typeof InterruptController>[0]['cancelJobs'] = async (client, key) => {
      await agentRepository.lockChatProviderSessions(client, { chatType: 'direct', chatId: key.chatId });
      return (await agentRepository.cancelConversationJobs({ accountId: key.accountId, chatType: 'direct', chatId: key.chatId }, client)).map((item) => item.jobId);
    };
    const controller = new InterruptController({
      repository, replyItems: new ConversationReplyItemsRepository(pool), port: turnPort, cancelJobs,
      judgeTimeoutMs: options.judgeTimeoutMs ?? 5000,
      loadMessages: async (_accountId, ids) => ids.flatMap((id) => contents.get(id) ?? []),
      judge: {
        judge: async (input) => {
          judgeInputs.push(input);
          const next = script.shift() ?? { result: verdict('new_topic') };
          if (next.delayMs) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, next.delayMs);
              if (!next.ignoreSignal) input.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
            });
            if (input.signal?.aborted && !next.ignoreSignal) return { kind: 'unavailable', code: 'jev_aborted' };
          }
          return next.result;
        },
      },
      log: (line) => { logs.push(line); },
    });
    closers.push(() => controller.dispose());
    const service = new ConversationService({
      repository, jobs, interrupt: { onMessage: (id) => { notified.push(id); controller.onMessage(id); } },
      cancelJobs,
      judge: async () => 'complete',
      resolveAdmission: async () => eligible,
      activeBinding: async () => ({ workerInstanceId: 'worker-1', controlEpoch: 1 }),
      loadTurnMessages: async (_accountId, ids) => ids.flatMap((id) => contents.get(id) ?? []),
      onJobQueued: () => undefined,
      log: () => undefined,
      random: () => 0,
      timing: { quietMinMs: 20, quietMaxMs: 20, recheckMinMs: 20, recheckMaxMs: 20, maxWaitMs: 200 },
    });
    closers.push(() => service.dispose());

    const send = async (messageId: string, kind = 'text', text: string | null = messageId): Promise<void> => {
      await pool.query("INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ($1, 'direct', $2) ON CONFLICT DO NOTHING", [ACCOUNT, chatId]);
      await pool.query(
        `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, ingestion_source, occurred_at, raw)
         VALUES ($1, $2, $2, $3, 'direct', 'person', $4, 'live', now(), '{}')`, [ACCOUNT, messageId, chatId, kind]);
      contents.set(messageId, { messageId, senderId: 'person', kind, text, attachmentName: null });
      await service.receive({ key: { accountId: ACCOUNT, chatId }, messageId, senderId: 'person', kind, occurredAt: new Date() });
    };
    await send(`${chatId}-first`, 'text', 'check Amy and Bob');
    await waitFor(async () => (await pool.query('SELECT 1 FROM agent_jobs WHERE account_id = $1 AND chat_id = $2', [ACCOUNT, chatId])).rowCount === 1);
    const job = (await pool.query('SELECT job_id, turn_id FROM agent_jobs WHERE account_id = $1 AND chat_id = $2', [ACCOUNT, chatId])).rows[0];
    const sessionId = (await pool.query('SELECT session_id FROM conversation_sessions WHERE account_id = $1 AND chat_id = $2 AND closed_at IS NULL', [ACCOUNT, chatId])).rows[0].session_id as string;
    holder.sessionId = sessionId;
    holder.jobId = job.job_id;
    await pool.query("UPDATE agent_jobs SET status = 'running', started_at = now() WHERE job_id = $1", [job.job_id]);
    await pool.query("UPDATE conversation_sessions SET state = 'processing' WHERE session_id = $1", [sessionId]);
    if (options.generation !== false) {
      const client = await pool.connect();
      try { await startGeneration(client, { sessionId, jobId: job.job_id, turnId: job.turn_id, baseVersion: 1 }); } finally { client.release(); }
    }
    notified.length = 0;
    return { chatId, sessionId, jobId: job.job_id, turnId: job.turn_id, controller, judgeInputs, script, steerCalls, interruptCalls, atInterrupt, port, notified, logs,
      send: (messageId, kind, text) => send(messageId, kind, text),
      // Settled, then the port calls of the lane (they run after the commit, outside the lane) are done.
      settle: async () => { await controller.whenSettled(sessionId, 5000); await controller.whenPortCallsDone(); } };
  }

  const message = async (messageId: string) => (await pool.query(
    'SELECT state, turn_id, mid_turn_verdict FROM conversation_messages WHERE message_id = $1', [messageId])).rows[0] as { state: string; turn_id: string | null; mid_turn_verdict: string | null };
  const sessionState = async (h: Harness) => (await pool.query('SELECT state FROM conversation_sessions WHERE session_id = $1', [h.sessionId])).rows[0].state as string;
  const generations = async (h: Harness) => (await pool.query('SELECT status, end_reason FROM conversation_generations WHERE job_id = $1 ORDER BY seq', [h.jobId])).rows as Array<{ status: string; end_reason: string | null }>;
  const events = async (h: Harness, type: string) => (await pool.query(
    'SELECT payload, message_id FROM conversation_events WHERE session_id = $1 AND type = $2 ORDER BY created_at', [h.sessionId, type])).rows as Array<{ payload: Record<string, unknown>; message_id: string | null }>;

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    repository = new ConversationRepository(pool);
    const accounts = new AccountRepository(pool);
    await accounts.ensureAccount(ACCOUNT);
    await pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = $1", [ACCOUNT]);
    await accounts.activateControl(ACCOUNT, 1);
    await accounts.bindWorker({ accountId: ACCOUNT, workerInstanceId: 'worker-1', controlEpoch: 1 });
    await accounts.applyWorkerLogin({ accountId: ACCOUNT, workerInstanceId: 'worker-1', controlEpoch: 1 }, 'interrupt-own-mid', 'Interrupt account');
  });
  afterEach(() => { for (const closer of closers.splice(0)) closer(); });
  afterAll(async () => { await close?.(); });

  it('IGNORE: an ack message gets state ignored and verdict ack, and the port is not called', async () => {
    const h = await running();
    h.script.push({ result: verdict('ack') });
    await h.send('ack-1', 'sticker', null);
    await h.settle();
    expect(h.notified).toHaveLength(1);
    expect(await message('ack-1')).toMatchObject({ state: 'ignored', mid_turn_verdict: 'ack' });
    expect(await events(h, 'MID_TURN_JUDGED')).toMatchObject([{ payload: { verdict: 'ack', action: 'IGNORE', messageIds: ['ack-1'] }, message_id: 'ack-1' }]);
    expect(h.steerCalls).toEqual([]);
    expect(h.interruptCalls).toEqual([]);
    expect(await sessionState(h)).toBe('processing');
    // The judge got the Turn message, the new message and a sticker marker, never a tool call.
    expect(h.judgeInputs[0]!.turnMessages.map((m) => m.text)).toEqual(['check Amy and Bob']);
    expect(h.judgeInputs[0]!.newMessages).toEqual([{ kind: 'sticker', text: '[貼圖]' }]);
  });

  it('QUEUE: new_topic and a low probability redirect keep the messages pending with verdict queue', async () => {
    const h = await running();
    h.script.push({ result: verdict('new_topic') }, { result: verdict('redirect', 0.4) });
    await h.send('q-1');
    await h.settle();
    await h.send('q-2');
    await h.settle();
    expect(await message('q-1')).toMatchObject({ state: 'pending', mid_turn_verdict: 'queue' });
    expect(await message('q-2')).toMatchObject({ state: 'pending', mid_turn_verdict: 'queue' });
    expect((await events(h, 'MID_TURN_JUDGED')).map((e) => e.payload.action)).toEqual(['QUEUE', 'QUEUE']);
    expect(h.interruptCalls).toEqual([]);
    expect(await generations(h)).toEqual([{ status: 'active', end_reason: null }]);
  });

  it('INSERT accepted: verdict supplement stays pending until the echo, the steer gets the text and ids, RESPONSE_INTERRUPTED is written', async () => {
    const h = await running();
    h.script.push({ result: verdict('supplement', 0.9) });
    await h.send('ins-1', 'text', 'also look at Ivy');
    await h.settle();
    expect(h.steerCalls).toEqual([{ jobId: h.jobId, text: '[#ins-1] also look at Ivy', messageIds: ['ins-1'] }]);
    expect(await message('ins-1')).toMatchObject({ state: 'pending', mid_turn_verdict: 'supplement' });
    expect(await events(h, 'MID_TURN_JUDGED')).toMatchObject([{ payload: { verdict: 'supplement', action: 'INSERT', probability: 0.9 } }]);
    expect(await events(h, 'RESPONSE_INTERRUPTED')).toMatchObject([{ payload: { action: 'INSERT' } }]);
    // The message still blocks the send (a supplement that waits for its echo).
    const blockers = await pool.query("SELECT 1 FROM conversation_messages WHERE message_id = 'ins-1' AND state = 'pending' AND mid_turn_verdict IS DISTINCT FROM 'queue'");
    expect(blockers.rowCount).toBe(1);
  });

  it.each(['too_late', 'unsupported'] as const)('INSERT with steer %s: the messages get verdict queue and no interrupt event', async (result) => {
    const h = await running();
    h.port.steer = result;
    h.script.push({ result: verdict('supplement') });
    await h.send(`late-${result}`);
    await h.settle();
    expect(h.steerCalls).toHaveLength(1);
    expect(await message(`late-${result}`)).toMatchObject({ state: 'pending', mid_turn_verdict: 'queue' });
    expect(await events(h, 'RESPONSE_INTERRUPTED')).toEqual([]);
  });

  it('INSERT with a busy room: QUEUE, and the steer is not called', async () => {
    const h = await running();
    h.port.roomBusy = true;
    h.script.push({ result: verdict('supplement') });
    await h.send('busy-1');
    await h.settle();
    expect(h.steerCalls).toEqual([]);
    expect(await message('busy-1')).toMatchObject({ state: 'pending', mid_turn_verdict: 'queue' });
    expect(await events(h, 'MID_TURN_JUDGED')).toMatchObject([{ payload: { action: 'QUEUE', verdict: 'supplement' } }]);
  });

  it('REPLAN: one transaction (Session interrupting, message in_turn, generation replanned), then interrupt after the commit', async () => {
    const h = await running();
    h.script.push({ result: verdict('redirect', 0.8) });
    await h.send('re-1', 'text', 'I mean #4');
    await h.settle();
    expect(h.interruptCalls).toEqual([h.jobId]);
    // At the time of the interrupt call the database already held the whole change.
    expect(h.atInterrupt).toEqual([{ state: 'interrupting', generation: 'replanned', jobStatus: 'running' }]);
    expect(await message('re-1')).toMatchObject({ state: 'in_turn', turn_id: h.turnId, mid_turn_verdict: 'redirect' });
    expect(await generations(h)).toEqual([{ status: 'replanned', end_reason: 'redirect' }]);
    expect((await pool.query('SELECT active_turn_id FROM conversation_sessions WHERE session_id = $1', [h.sessionId])).rows[0].active_turn_id).toBe(h.turnId);
    expect(await events(h, 'RESPONSE_INTERRUPTED')).toMatchObject([{ payload: { action: 'REPLAN' } }]);
    expect(h.steerCalls).toEqual([]);
  });

  it('REPLAN with an interrupt that never ends: whenSettled completes right after the commit, not at its limit', async () => {
    const h = await running();
    h.port.hangInterrupt = true;
    h.script.push({ result: verdict('redirect', 0.8) });
    await h.send('hang-1', 'text', 'I mean #4');
    const started = Date.now();
    await h.controller.whenSettled(h.sessionId, 5000);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await generations(h)).toEqual([{ status: 'replanned', end_reason: 'redirect' }]);
    expect(await sessionState(h)).toBe('interrupting');
    await waitFor(() => h.interruptCalls.length === 1);
    // The open port call does not block the judgment of the next batch.
    await pool.query("UPDATE conversation_sessions SET state = 'processing' WHERE session_id = $1", [h.sessionId]);
    await pool.query("UPDATE conversation_generations SET status = 'active', end_reason = NULL, ended_at = NULL WHERE job_id = $1", [h.jobId]);
    h.script.push({ result: verdict('ack') });
    await h.send('hang-2');
    await h.controller.whenSettled(h.sessionId, 5000);
    expect(await message('hang-2')).toMatchObject({ state: 'ignored', mid_turn_verdict: 'ack' });
  });

  it('a CANCEL that waits for the chat lock past the limit of whenSettled is dropped: the messages are queue and the job is not cancelled', async () => {
    const h = await running();
    h.script.push({ result: verdict('stop', 0.99) });
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [chatQueueLockKey(ACCOUNT, h.chatId)]);
      await h.send('late-cancel-1', 'text', 'never mind');
      await waitFor(() => h.judgeInputs.length === 1);
      // The judge answered `stop`; the action transaction now waits for the lock. The limit of whenSettled comes first.
      await sleep(80);
      await h.controller.whenSettled(h.sessionId, 100);
      await holder.query('COMMIT');
    } finally { holder.release(); }
    await h.controller.whenSettled(h.sessionId, 5000);
    await h.controller.whenPortCallsDone();
    expect(await message('late-cancel-1')).toMatchObject({ state: 'pending', mid_turn_verdict: 'queue' });
    expect((await pool.query('SELECT status FROM agent_jobs WHERE job_id = $1', [h.jobId])).rows[0].status).toBe('running');
    expect(await generations(h)).toEqual([{ status: 'active', end_reason: null }]);
    expect(await sessionState(h)).toBe('processing');
    expect(h.interruptCalls).toEqual([]);
    expect(await events(h, 'MID_TURN_JUDGED')).toMatchObject([{ payload: { verdict: 'timeout', action: 'QUEUE' } }]);
  });

  it('whenSettled with a judge that never answers completes at its limit', async () => {
    const h = await running();
    h.script.push({ result: verdict('stop', 0.99), delayMs: 3000, ignoreSignal: true });
    await h.send('never-1');
    await waitFor(() => h.judgeInputs.length === 1);
    const started = Date.now();
    await h.controller.whenSettled(h.sessionId, 150);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(120);
    expect(elapsed).toBeLessThan(1500);
    await waitFor(async () => (await message('never-1')).mid_turn_verdict === 'queue');
  });

  it('CANCEL: the cancel rule cancels the job, other pending messages stay, then interrupt after the commit', async () => {
    const h = await running();
    h.script.push({ result: verdict('new_topic') }, { result: verdict('stop', 0.9) });
    await h.send('keep-1');
    await h.settle();
    await h.send('stop-1', 'text', 'never mind');
    await h.settle();
    expect(h.interruptCalls).toEqual([h.jobId]);
    expect(h.atInterrupt).toEqual([{ state: 'interrupting', generation: 'cancelled', jobStatus: 'cancelled' }]);
    expect(await message('stop-1')).toMatchObject({ state: 'ignored', mid_turn_verdict: 'stop' });
    expect(await message('keep-1')).toMatchObject({ state: 'pending', mid_turn_verdict: 'queue' });
    expect(await generations(h)).toEqual([{ status: 'cancelled', end_reason: 'stop' }]);
    expect(await sessionState(h)).toBe('interrupting');
    expect(await events(h, 'RESPONSE_INTERRUPTED')).toMatchObject([{ payload: { action: 'CANCEL' } }]);
  });

  it('a stop with a probability below the limit is QUEUE and the job keeps running', async () => {
    const h = await running();
    h.script.push({ result: verdict('stop', 0.5) });
    await h.send('weak-stop');
    await h.settle();
    expect(await message('weak-stop')).toMatchObject({ state: 'pending', mid_turn_verdict: 'queue' });
    expect((await pool.query('SELECT status FROM agent_jobs WHERE job_id = $1', [h.jobId])).rows[0].status).toBe('running');
    expect(h.interruptCalls).toEqual([]);
  });

  it('a message that comes during a judgment joins the next batch', async () => {
    const h = await running();
    h.script.push({ result: verdict('new_topic'), delayMs: 120 }, { result: verdict('ack') });
    await h.send('m-1');
    await waitFor(() => h.judgeInputs.length === 1);
    await h.send('m-2');
    await h.settle();
    expect(h.judgeInputs.map((input) => input.newMessages.map((m) => m.text))).toEqual([['m-1'], ['m-2']]);
    expect(await message('m-1')).toMatchObject({ state: 'pending', mid_turn_verdict: 'queue' });
    expect(await message('m-2')).toMatchObject({ state: 'ignored', mid_turn_verdict: 'ack' });
  });

  it('messages that are pending together are judged as one batch', async () => {
    const h = await running();
    // The first judgment is open while two more messages arrive; both go into the second batch.
    h.script.push({ result: verdict('new_topic'), delayMs: 100 }, { result: verdict('ack') });
    await h.send('g-1');
    await waitFor(() => h.judgeInputs.length === 1);
    await h.send('g-2');
    await h.send('g-3');
    await h.settle();
    expect(h.judgeInputs[1]!.newMessages.map((m) => m.text)).toEqual(['g-2', 'g-3']);
    expect(await events(h, 'MID_TURN_JUDGED')).toMatchObject([{ payload: { messageIds: ['g-1'] } }, { payload: { messageIds: ['g-2', 'g-3'] } }]);
  });

  it('a judgment over the limit gives queue and its late result is dropped', async () => {
    const h = await running({ judgeTimeoutMs: 120 });
    h.script.push({ result: verdict('stop', 0.99), delayMs: 400, ignoreSignal: true });
    await h.send('slow-1');
    await h.settle();
    expect(await message('slow-1')).toMatchObject({ state: 'pending', mid_turn_verdict: 'queue' });
    expect(await events(h, 'MID_TURN_JUDGED')).toMatchObject([{ payload: { verdict: 'timeout', action: 'QUEUE' } }]);
    expect(h.judgeInputs[0]!.signal?.aborted).toBe(true);
    // The judge answers `stop` after the limit: nothing changes.
    await sleep(450);
    expect(await message('slow-1')).toMatchObject({ state: 'pending', mid_turn_verdict: 'queue' });
    expect((await pool.query('SELECT status FROM agent_jobs WHERE job_id = $1', [h.jobId])).rows[0].status).toBe('running');
    expect(h.interruptCalls).toEqual([]);
    expect(await generations(h)).toEqual([{ status: 'active', end_reason: null }]);
  });

  it('whenSettled: completes at once when nothing is open, and at its limit it queues the open and the later messages without a judgment', async () => {
    const h = await running();
    await h.settle();
    expect(h.judgeInputs).toEqual([]);

    h.script.push({ result: verdict('stop', 0.99), delayMs: 1000, ignoreSignal: true });
    await h.send('w-1');
    await waitFor(() => h.judgeInputs.length === 1);
    const settled = h.controller.whenSettled(h.sessionId, 80);
    await h.send('w-2');
    await settled;
    // The queue writes of the limit follow the end of the promise at once.
    await waitFor(async () => (await message('w-1')).mid_turn_verdict === 'queue' && (await message('w-2')).mid_turn_verdict === 'queue');
    expect(await message('w-1')).toMatchObject({ state: 'pending', mid_turn_verdict: 'queue' });
    expect(await message('w-2')).toMatchObject({ state: 'pending', mid_turn_verdict: 'queue' });
    // The second message was queued at the limit; the judge saw only the first.
    expect(h.judgeInputs).toHaveLength(1);
    await sleep(50);
    expect(h.interruptCalls).toEqual([]);
  });

  it('whenSettled judges a message that arrived while no lane ran (for example during INTERRUPTING)', async () => {
    const h = await running();
    await pool.query("UPDATE conversation_sessions SET state = 'interrupting' WHERE session_id = $1", [h.sessionId]);
    h.script.push({ result: verdict('ack') });
    await h.send('early-1');
    await h.settle();
    expect(h.judgeInputs).toEqual([]);
    expect(await message('early-1')).toMatchObject({ state: 'pending', mid_turn_verdict: null });
    await pool.query("UPDATE conversation_sessions SET state = 'processing' WHERE session_id = $1", [h.sessionId]);
    await h.settle();
    expect(await message('early-1')).toMatchObject({ state: 'ignored', mid_turn_verdict: 'ack' });
  });

  it('a Session without an active generation: nothing is written and the messages stay pending', async () => {
    const h = await running({ generation: false });
    h.script.push({ result: verdict('stop', 0.99) });
    await h.send('legacy-1');
    await h.settle();
    expect(h.notified).toHaveLength(1);
    expect(h.judgeInputs).toEqual([]);
    expect(await message('legacy-1')).toMatchObject({ state: 'pending', mid_turn_verdict: null });
    expect(await events(h, 'MID_TURN_JUDGED')).toEqual([]);
    expect(h.interruptCalls).toEqual([]);
    expect(await sessionState(h)).toBe('processing');
  });

  it('a Session that is not processing or responding does not call the controller from receive', async () => {
    const h = await running();
    await pool.query("UPDATE conversation_sessions SET state = 'collecting', active_turn_id = NULL, active_job_id = NULL WHERE session_id = $1", [h.sessionId]);
    await h.send('col-1');
    expect(h.notified).toEqual([]);
  });

  it('an unavailable judge gives QUEUE', async () => {
    const h = await running();
    h.script.push({ result: { kind: 'unavailable', code: 'jev_timeout' } });
    await h.send('un-1');
    await h.settle();
    expect(await message('un-1')).toMatchObject({ state: 'pending', mid_turn_verdict: 'queue' });
    expect(await events(h, 'MID_TURN_JUDGED')).toMatchObject([{ payload: { verdict: 'unavailable', code: 'jev_timeout', action: 'QUEUE' } }]);
  });
});
