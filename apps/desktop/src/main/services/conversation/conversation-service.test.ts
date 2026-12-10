import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { AccountRepository, AgentRepository, ConversationRepository, MessageRepository, type TurnJobDecision } from '@line-agent/database';
import { createTestDatabase } from '../../../../../../packages/database/src/test-database.js';
import type { TurnJudgeContext, TurnVerdict } from '../direct-turn-gate.js';
import { ConversationService, type TurnMessageContent } from './conversation-service.js';
import type { ConversationTiming } from './conversation-constants.js';
import { renderTurnPrompt, STALLED_TURN_LINE } from './turn-prompt.js';

const ACCOUNT = 'conv-account';
const eligible: TurnJobDecision = { eligible: true, provider: 'codex', prompt: 'ignored', workspacePath: 'C:\\trusted' };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 4000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await predicate()) return;
    await sleep(15);
  }
  throw new Error('waitFor timed out');
}

describe('renderTurnPrompt', () => {
  it('writes text as is, other kinds as markers, and the stalled line first', () => {
    const lines = renderTurnPrompt([
      { kind: 'text', text: 'hello' }, { kind: 'image', text: null }, { kind: 'file', text: null, attachmentName: 'a.pdf' },
      { kind: 'sticker', text: null }, { kind: 'contact', text: null },
    ], { stalled: true });
    expect(lines).toBe(`${STALLED_TURN_LINE}\nhello\n[圖片]\n[檔案 a.pdf]\n[貼圖]\n[contact]`);
  });
});

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

database('ConversationService (real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let repository: ConversationRepository;
  let jobs: MessageRepository;
  let sequence = 0;
  /** Every service that a test created. The teardown disposes all of them: a judge of an older service must not run in a later test. */
  const services: ConversationService[] = [];

  /** What one test controls. */
  interface Harness {
    service: ConversationService;
    contents: Map<string, TurnMessageContent>;
    judgeCalls: TurnJudgeContext[];
    queued: Array<{ jobId: string; firstMessageId: string; status: string }>;
    logs: string[];
    /** The Turns that a close cancelled (the onTurnEnded calls of the service). */
    ended: Array<{ sessionId: string; turnId: string; jobId: string; status: string }>;
    state: { binding: { workerInstanceId: string; controlEpoch: number } | null; decision: TurnJobDecision | null; verdicts: TurnVerdict[]; fallback: TurnVerdict; judgeDelayMs: number;
      /** The next answers of activeBinding. When it is empty, `binding` answers. */
      bindingQueue: Array<{ workerInstanceId: string; controlEpoch: number } | null>;
      /** The times of the calls of loadTurnMessages. `failLoad` makes the call throw. */
      loadTimes: number[]; failLoad: boolean;
      /** The answer of turnContext (the task block). */
      context: string;
      /** Runs once inside the judge call, after the delay and before the verdict. */
      onJudge: (() => Promise<void>) | null };
    chatId: string;
    send(messageId: string, kind: string, text: string | null, extra?: { providerOverride?: 'codex' | 'claude'; name?: string }): Promise<Awaited<ReturnType<ConversationService['receive']>>>;
  }

  function harness(timing: Partial<ConversationTiming> = {}, gated = false): Harness {
    const chatId = `conv-chat-${(sequence += 1)}`;
    const contents = new Map<string, TurnMessageContent>();
    const judgeCalls: TurnJudgeContext[] = [];
    const queued: Harness['queued'] = [];
    const logs: string[] = [];
    const ended: Harness['ended'] = [];
    const state: Harness['state'] = { binding: { workerInstanceId: 'worker-1', controlEpoch: 1 }, decision: eligible, verdicts: [], fallback: 'complete', judgeDelayMs: 40, bindingQueue: [], loadTimes: [], failLoad: false, context: '', onJudge: null };
    const created = new ConversationService({
      repository, jobs, ...(gated ? { gated: true } : {}),
      // As the facade does: the provider session rows are locked before the job rows (queue lock, Session, provider sessions, jobs).
      cancelJobs: async (client, key) => {
        const agentRepository = new AgentRepository(pool);
        await agentRepository.lockChatProviderSessions(client, { chatType: 'direct', chatId: key.chatId });
        return (await agentRepository.cancelConversationJobs({ accountId: key.accountId, chatType: 'direct', chatId: key.chatId }, client)).map((item) => item.jobId);
      },
      // The judge takes 40 ms, so a second message can arrive while the question is open.
      judge: async (_key, context) => {
        judgeCalls.push(context);
        await sleep(state.judgeDelayMs);
        const hook = state.onJudge;
        state.onJudge = null;
        if (hook) await hook();
        return state.verdicts.shift() ?? state.fallback;
      },
      resolveAdmission: async () => state.decision,
      activeBinding: async () => state.bindingQueue.length > 0 ? state.bindingQueue.shift()! : state.binding,
      loadTurnMessages: async (_accountId, ids) => {
        state.loadTimes.push(Date.now());
        if (state.failLoad) throw new Error('load failed');
        return ids.flatMap((id) => contents.get(id) ?? []);
      },
      turnContext: async () => state.context,
      onJobQueued: (_key, jobId, firstMessageId, status) => { queued.push({ jobId, firstMessageId, status }); },
      onTurnEnded: (turn) => { ended.push(turn); },
      log: (line) => { logs.push(line); },
      random: () => 0,
      timing: { recheckMinMs: 30, recheckMaxMs: 30, maxWaitMs: 400, quietMinMs: 30, quietMaxMs: 30, ...timing },
    });
    services.push(created);
    return {
      service: created, contents, judgeCalls, queued, logs, ended, state, chatId,
      async send(messageId, kind, text, extra = {}) {
        await pool.query("INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ($1, 'direct', $2) ON CONFLICT DO NOTHING", [ACCOUNT, chatId]);
        await pool.query(
          `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, ingestion_source, occurred_at, raw)
           VALUES ($1, $2, $2, $3, 'direct', 'person', $4, 'live', now(), '{}')`, [ACCOUNT, messageId, chatId, kind]);
        contents.set(messageId, { messageId, senderId: 'person', kind, text, attachmentName: extra.name ?? null });
        return created.receive({ key: { accountId: ACCOUNT, chatId }, messageId, senderId: 'person', kind, occurredAt: new Date(),
          ...(extra.providerOverride ? { providerOverride: extra.providerOverride } : {}) });
      },
    };
  }

  /** Stores a LINE command message and its route (the applied record of a command has a foreign key to its message; the route gives its arrival position). */
  async function storeCommand(chatId: string, messageId: string, command: 'stop' | 'new', occurredAt: Date = new Date()): Promise<void> {
    await pool.query("INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ($1, 'direct', $2) ON CONFLICT DO NOTHING", [ACCOUNT, chatId]);
    await pool.query(
      `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, text_content, ingestion_source, occurred_at, raw)
       VALUES ($1, $2, $2, $3, 'direct', 'person', 'text', $5, 'live', $4, '{}') ON CONFLICT DO NOTHING`, [ACCOUNT, messageId, chatId, occurredAt, `/${command}`]);
    await pool.query("INSERT INTO message_routes (account_id, message_id, action, creation_epoch) VALUES ($1, $2, $3, 1) ON CONFLICT DO NOTHING", [ACCOUNT, messageId, command]);
  }

  const sessionOf = async (chatId: string) => (await pool.query(
    'SELECT session_id, state, active_job_id, active_turn_id FROM conversation_sessions WHERE account_id = $1 AND chat_id = $2 AND closed_at IS NULL', [ACCOUNT, chatId])).rows[0];
  const jobsOf = async (chatId: string) => (await pool.query(
    'SELECT job_id, turn_id, prompt, provider, source_message_id FROM agent_jobs WHERE account_id = $1 AND chat_id = $2 ORDER BY created_at', [ACCOUNT, chatId])).rows;

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    repository = new ConversationRepository(pool);
    jobs = new MessageRepository(pool);
    const accounts = new AccountRepository(pool);
    await accounts.ensureAccount(ACCOUNT);
    await pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = $1", [ACCOUNT]);
    await accounts.activateControl(ACCOUNT, 1);
    await accounts.bindWorker({ accountId: ACCOUNT, workerInstanceId: 'worker-1', controlEpoch: 1 });
    await accounts.applyWorkerLogin({ accountId: ACCOUNT, workerInstanceId: 'worker-1', controlEpoch: 1 }, 'conv-own-mid', 'Conv account');
  });
  afterEach(() => { for (const created of services.splice(0)) created.dispose(); });
  afterAll(async () => { await close?.(); });

  it('makes one job with the turn_id and the prompt of all Turn messages when the judge says complete', async () => {
    const h = harness();
    await h.send('a1', 'text', 'hello');
    await h.send('a2', 'file', null, { name: 'plan.pdf' });
    await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
    const [job] = await jobsOf(h.chatId);
    expect(job.prompt).toBe('[#a1] hello\n[#a2] [檔案 plan.pdf]');
    expect(job.source_message_id).toBe('a1');
    const session = await sessionOf(h.chatId);
    expect(session).toMatchObject({ state: 'queued', active_job_id: job.job_id, active_turn_id: job.turn_id });
    expect(h.queued).toEqual([{ jobId: job.job_id, firstMessageId: 'a1', status: 'queued' }]);
    const turnMessages = await pool.query("SELECT message_id FROM conversation_messages WHERE turn_id = $1 AND state = 'in_turn' ORDER BY message_id", [job.turn_id]);
    expect(turnMessages.rows.map((r) => r.message_id)).toEqual(['a1', 'a2']);
    const events = await pool.query('SELECT type, payload FROM conversation_events WHERE session_id = $1 ORDER BY created_at', [session.session_id]);
    expect(events.rows.map((r) => r.type).filter((t) => t === 'MESSAGE_RECEIVED')).toHaveLength(2);
    expect(events.rows.map((r) => r.type)).toContain('MESSAGE_BUFFERED');
    expect(events.rows.map((r) => r.type)).toContain('MESSAGE_GROUPED');
    expect(JSON.stringify(events.rows)).not.toContain('hello');
  });

  it('asks again after more_coming, and a stalled verdict at the recheck marks the Turn', async () => {
    const h = harness();
    h.state.verdicts = ['more_coming', 'stalled'];
    await h.send('b1', 'text', 'the list: one, two,');
    await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
    expect(h.judgeCalls.map((c) => c.recheck)).toEqual([false, true]);
    const [job] = await jobsOf(h.chatId);
    expect(job.prompt).toBe(`${STALLED_TURN_LINE}\nthe list: one, two,`);
    const turn = await pool.query('SELECT stalled FROM conversation_turns WHERE turn_id = $1', [job.turn_id]);
    expect(turn.rows[0]?.stalled).toBe(true);
  });

  it('a stalled verdict at the first question fires at once and marks the Turn', async () => {
    const h = harness();
    h.state.verdicts = ['stalled'];
    await h.send('b2', 'text', 'so,');
    await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
    expect(h.judgeCalls.map((c) => c.recheck)).toEqual([false]);
    const [job] = await jobsOf(h.chatId);
    expect((await pool.query('SELECT stalled FROM conversation_turns WHERE turn_id = $1', [job.turn_id])).rows[0]?.stalled).toBe(true);
  });

  it('with the judge unavailable, answers text after the quiet window and waits for the limit after an image', async () => {
    const text = harness();
    text.state.fallback = 'unavailable';
    await text.send('c1', 'text', 'hi');
    await waitFor(async () => (await jobsOf(text.chatId)).length === 1);

    const image = harness();
    image.state.fallback = 'unavailable';
    const started = Date.now();
    await image.send('d1', 'image', null);
    await sleep(200);
    expect(await jobsOf(image.chatId)).toHaveLength(0);
    await waitFor(async () => (await jobsOf(image.chatId)).length === 1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    expect((await jobsOf(image.chatId))[0].prompt).toBe('[圖片]');
  });

  it('adds a message of a queued Session to the Turn and updates the job prompt', async () => {
    const h = harness();
    await h.send('e1', 'text', 'first');
    await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
    const joined = await h.send('e2', 'text', 'second');
    expect(joined.attachedTurnId).not.toBeNull();
    const [job] = await jobsOf(h.chatId);
    expect(job.prompt).toBe('[#e1] first\n[#e2] second');
    expect(await jobsOf(h.chatId)).toHaveLength(1);
    const state = await pool.query("SELECT state, turn_id FROM conversation_messages WHERE message_id = 'e2' AND account_id = $1", [ACCOUNT]);
    expect(state.rows[0]).toEqual({ state: 'in_turn', turn_id: job.turn_id });
  });

  it('keeps the Session collecting without a binding and responds after bindingRestored', async () => {
    const h = harness();
    h.state.binding = null;
    await h.send('f1', 'text', 'anyone there');
    await waitFor(() => h.logs.some((line) => line.includes('waits for binding')));
    expect(await jobsOf(h.chatId)).toHaveLength(0);
    expect(await sessionOf(h.chatId)).toMatchObject({ state: 'collecting' });
    expect(await repository.listPending((await sessionOf(h.chatId)).session_id)).toHaveLength(1);
    h.state.binding = { workerInstanceId: 'worker-1', controlEpoch: 1 };
    h.service.bindingRestored(ACCOUNT);
    await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
    expect(await sessionOf(h.chatId)).toMatchObject({ state: 'queued' });
  });

  it('ignores the pending messages and returns to idle when the grant is not valid', async () => {
    const h = harness();
    h.state.decision = { ...eligible, authorization: { directGrantId: randomUUID(), directGrantVersion: 1 } };
    await h.send('g1', 'text', 'let me in');
    await waitFor(async () => (await sessionOf(h.chatId)).state === 'idle');
    expect(await jobsOf(h.chatId)).toHaveLength(0);
    const message = await pool.query("SELECT state, turn_id FROM conversation_messages WHERE message_id = 'g1' AND account_id = $1", [ACCOUNT]);
    expect(message.rows[0]).toEqual({ state: 'ignored', turn_id: null });
    expect(h.queued).toHaveLength(0);
  });

  it('responds at the deadline while the judge call is still open and drops the late answer', async () => {
    const h = harness();
    h.state.judgeDelayMs = 900;
    h.state.fallback = 'more_coming';
    const started = Date.now();
    await h.send('i1', 'text', 'slow judge');
    await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
    expect(Date.now() - started).toBeLessThan(850);
    await sleep(1000);
    expect(await jobsOf(h.chatId)).toHaveLength(1);
    expect(await sessionOf(h.chatId)).toMatchObject({ state: 'queued' });
  });

  it('with the judge unavailable at a recheck, still waits for the limit after an image', async () => {
    const h = harness();
    h.state.verdicts = ['more_coming'];
    h.state.fallback = 'unavailable';
    await h.send('j1', 'image', null);
    await waitFor(() => h.judgeCalls.length >= 2);
    expect(h.judgeCalls[1]?.recheck).toBe(true);
    await sleep(120);
    expect(await jobsOf(h.chatId)).toHaveLength(0);
    await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
  });

  it('turnEnded with a job that is not the active job changes nothing', async () => {
    const h = harness();
    await h.send('k1', 'text', 'work');
    await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
    const [job] = await jobsOf(h.chatId);
    await h.service.turnEnded((await sessionOf(h.chatId)).session_id, randomUUID());
    expect(await sessionOf(h.chatId)).toMatchObject({ state: 'queued', active_job_id: job.job_id });
    await h.service.turnEnded((await sessionOf(h.chatId)).session_id, job.job_id);
    expect(await sessionOf(h.chatId)).toMatchObject({ state: 'idle', active_job_id: null });
  });

  describe('start-up gate', () => {
    it('stores a message that comes while the gate is closed, starts no judge and no RESPOND, and answers it after openGate', async () => {
      const h = harness({}, true);
      await h.send(`${h.chatId}-g1`, 'text', 'early');
      await sleep(250);
      expect(h.judgeCalls).toHaveLength(0);
      expect(await jobsOf(h.chatId)).toHaveLength(0);
      expect(await sessionOf(h.chatId)).toMatchObject({ state: 'collecting' });
      expect(await h.service.respondNow({ accountId: ACCOUNT, chatId: h.chatId })).toBeNull();
      h.service.openGate();
      await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
      expect(await sessionOf(h.chatId)).toMatchObject({ state: 'queued' });
    });

    it('recover() while the gate is closed also waits for openGate', async () => {
      const h = harness({}, true);
      await h.send(`${h.chatId}-g1`, 'text', 'early');
      await h.service.recover();
      await sleep(150);
      expect(h.judgeCalls).toHaveLength(0);
      h.service.openGate();
      await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
    });
  });

  describe('YIELD at the end of a Turn', () => {
    /** A Session with a running Turn job. The suspend request is set when `suspend` is true. */
    async function processing(h: Harness, suspend: boolean): Promise<{ sessionId: string; jobId: string }> {
      await h.send(`${h.chatId}-y1`, 'text', 'work');
      await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
      const [job] = await jobsOf(h.chatId);
      const sessionId = (await sessionOf(h.chatId)).session_id as string;
      await pool.query("UPDATE conversation_sessions SET state = 'processing', suspend_requested = $2 WHERE session_id = $1", [sessionId, suspend]);
      return { sessionId, jobId: job.job_id };
    }
    const flag = async (sessionId: string) => (await pool.query('SELECT suspend_requested FROM conversation_sessions WHERE session_id = $1', [sessionId])).rows[0].suspend_requested as boolean;

    it('with the request and no pending message the Session becomes suspended and the request is cleared', async () => {
      const h = harness();
      const { sessionId, jobId } = await processing(h, true);
      await h.service.turnEnded(sessionId, jobId);
      expect(await sessionOf(h.chatId)).toMatchObject({ state: 'suspended', active_job_id: null, active_turn_id: null });
      expect(await flag(sessionId)).toBe(false);
      // SESSION_PAUSED is written at the end of the Turn, once, because the state became suspended.
      const paused = async () => (await pool.query("SELECT 1 FROM conversation_events WHERE session_id = $1 AND type = 'SESSION_PAUSED'", [sessionId])).rowCount;
      expect(await paused()).toBe(1);
      await h.service.turnEnded(sessionId, jobId);
      expect(await paused()).toBe(1);
    });

    it('SESSION_PAUSED is not written when the Turn ends in collecting or idle', async () => {
      const h = harness();
      const { sessionId, jobId } = await processing(h, false);
      await h.service.turnEnded(sessionId, jobId);
      expect((await pool.query("SELECT 1 FROM conversation_events WHERE session_id = $1 AND type = 'SESSION_PAUSED'", [sessionId])).rowCount).toBe(0);
    });

    it('with the request and a pending message the Session becomes collecting, judges the message, and the request is cleared', async () => {
      const h = harness();
      const { sessionId, jobId } = await processing(h, true);
      await h.send(`${h.chatId}-y2`, 'text', 'more');
      const before = h.judgeCalls.length;
      await h.service.turnEnded(sessionId, jobId);
      expect(await sessionOf(h.chatId)).toMatchObject({ state: 'collecting', active_job_id: null });
      expect(await flag(sessionId)).toBe(false);
      await waitFor(async () => h.judgeCalls.length > before);
    });

    it('/stop after set_session_state clears the request: the end of the job gives idle, not suspended', async () => {
      const h = harness();
      const { sessionId, jobId } = await processing(h, true);
      await h.service.stop({ accountId: ACCOUNT, chatId: h.chatId });
      expect(await flag(sessionId)).toBe(false);
      await h.service.turnEnded(sessionId, jobId);
      expect(await sessionOf(h.chatId)).toMatchObject({ state: 'idle', active_job_id: null });
    });

    it('/stop and the UI stop of a PROCESSING or RESPONDING Turn set INTERRUPTING in the same transaction as the job cancel; the end of the job gives IDLE', async () => {
      const h = harness();
      const { sessionId, jobId } = await processing(h, false);
      await h.service.stop({ accountId: ACCOUNT, chatId: h.chatId });
      expect(await sessionOf(h.chatId)).toMatchObject({ state: 'interrupting', active_job_id: jobId });
      expect((await pool.query('SELECT status FROM agent_jobs WHERE job_id = $1', [jobId])).rows[0].status).toBe('cancelled');
      await h.service.turnEnded(sessionId, jobId);
      expect(await sessionOf(h.chatId)).toMatchObject({ state: 'idle', active_job_id: null });

      const g = harness();
      const responding = await processing(g, false);
      const turnId = (await jobsOf(g.chatId))[0].turn_id as string;
      await pool.query("UPDATE conversation_sessions SET state = 'responding' WHERE session_id = $1", [responding.sessionId]);
      expect(await g.service.stopForJob({ accountId: ACCOUNT, chatId: g.chatId }, responding.jobId, turnId)).toEqual({ jobIds: [responding.jobId] });
      expect(await sessionOf(g.chatId)).toMatchObject({ state: 'interrupting', active_job_id: responding.jobId, active_turn_id: turnId });
      await g.service.turnEnded(responding.sessionId, responding.jobId);
      expect(await sessionOf(g.chatId)).toMatchObject({ state: 'idle', active_job_id: null });
    });

    it('UI stop bound to the job stops the Session of the job; a newer Session after a /new keeps its pending message', async () => {
      const h = harness();
      const { sessionId, jobId } = await processing(h, false);
      const turnId = (await jobsOf(h.chatId))[0].turn_id as string;
      await h.send(`${h.chatId}-s1`, 'text', 'more');
      expect(await h.service.stopForJob({ accountId: ACCOUNT, chatId: h.chatId }, jobId, turnId)).toEqual({ jobIds: [jobId] });
      expect((await pool.query("SELECT state FROM conversation_messages WHERE session_id = $1 AND message_id = $2", [sessionId, `${h.chatId}-s1`])).rows[0].state).toBe('ignored');
      expect((await pool.query('SELECT status FROM agent_jobs WHERE job_id = $1', [jobId])).rows[0].status).toBe('cancelled');
      await h.service.turnEnded(sessionId, jobId);
      expect(await sessionOf(h.chatId)).toMatchObject({ state: 'idle' });

      // A /new closed the Session and a new message opened the next one: the stop of the old job changes nothing in the new Session.
      const g = harness();
      const old = await processing(g, false);
      const oldTurn = (await jobsOf(g.chatId))[0].turn_id as string;
      await g.service.close({ accountId: ACCOUNT, chatId: g.chatId });
      await g.send(`${g.chatId}-s2`, 'text', 'new session message');
      const next = await sessionOf(g.chatId);
      expect(next.session_id).not.toBe(old.sessionId);
      expect(await g.service.stopForJob({ accountId: ACCOUNT, chatId: g.chatId }, old.jobId, oldTurn)).toBeNull();
      expect((await pool.query("SELECT state FROM conversation_messages WHERE session_id = $1", [next.session_id])).rows.map((row) => row.state)).toEqual(['pending']);
    });

    it('the UI stop ignores the messages that a failed receive lost: the scheduled retry after the stop does not start a reply (round 7, item 1)', async () => {
      const h = harness();
      const key = { accountId: ACCOUNT, chatId: h.chatId };
      const { sessionId, jobId } = await processing(h, false);
      const turnId = (await jobsOf(h.chatId))[0].turn_id as string;
      // Message M has a durable `session` route, but its `receive()` failed once: it has no Session row yet.
      await lostMessage(h.chatId, `${h.chatId}-lost`, 0);
      expect(await h.service.stopForJob(key, jobId, turnId)).toEqual({ jobIds: [jobId] });
      // The stop wrote M as ignored into the Session in the same transaction.
      expect((await pool.query('SELECT state FROM conversation_messages WHERE session_id = $1 AND message_id = $2', [sessionId, `${h.chatId}-lost`])).rows[0].state).toBe('ignored');
      // The retry after the stop receives nothing: no pending message, no new reply.
      expect(await h.service.reconcile(key)).toBe(0);
      expect(await repository.listPending(sessionId)).toHaveLength(0);
      expect(await jobsOf(h.chatId)).toHaveLength(1);
    });

    it('UI stop of a job whose Turn continues in a later job cancels the running continuation and stops the Session (round 4, item 2)', async () => {
      const h = harness();
      const key = { accountId: ACCOUNT, chatId: h.chatId };
      const first = await processing(h, false);
      const turnId = (await jobsOf(h.chatId))[0].turn_id as string;
      // Job A ended without output (interrupted) and a continuation B of the same Turn runs. A message waits as pending.
      await pool.query("UPDATE agent_jobs SET status = 'interrupted', completed_at = now() WHERE job_id = $1", [first.jobId]);
      const continuation = (await new AgentRepository(pool).enqueueContinuation({ originJobId: first.jobId, prompt: 'continue' }))!;
      await pool.query("UPDATE agent_jobs SET status = 'running', started_at = now() WHERE job_id = $1", [continuation.jobId]);
      await pool.query("UPDATE conversation_sessions SET active_job_id = $2, state = 'processing' WHERE session_id = $1", [first.sessionId, continuation.jobId]);
      await h.send(`${h.chatId}-pending`, 'text', 'while the continuation runs');
      // The UI shows job A. The Turn is the active Turn, so the stop reaches the continuation B too.
      const stopped = await h.service.stopForJob(key, first.jobId, turnId);
      expect(stopped!.jobIds).toEqual([continuation.jobId]);
      expect((await pool.query('SELECT status FROM agent_jobs WHERE job_id = $1', [continuation.jobId])).rows[0].status).toBe('cancelled');
      expect((await pool.query("SELECT state FROM conversation_messages WHERE message_id = $1", [`${h.chatId}-pending`])).rows[0].state).toBe('ignored');
    });

    it('/stop acts inside its scope row: the first run records the cancelled job ids; a retry after a newer Session and job returns them and cancels nothing', async () => {
      const h = harness();
      const first = await processing(h, false);
      const key = { accountId: ACCOUNT, chatId: h.chatId };
      // The scope is written at ingest, while Session A is open (generation 7).
      await storeCommand(h.chatId, `${h.chatId}-stop`, 'stop');
      // The application: the Session stops and the job is cancelled in the database in the same transaction as the applied record and the event.
      expect(await h.service.stop(key, `${h.chatId}-stop`)).toEqual({ jobIds: [first.jobId], replay: false });
      const status = async (jobId: string) => (await pool.query('SELECT status FROM agent_jobs WHERE job_id = $1', [jobId])).rows[0].status as string;
      expect(await status(first.jobId)).toBe('cancelled');
      const scope = (await pool.query("SELECT job_ids FROM command_scopes WHERE message_id = $1", [`${h.chatId}-stop`])).rows[0];
      expect(scope).toEqual({ job_ids: [first.jobId] });
      const payload = (await pool.query("SELECT payload FROM conversation_events WHERE idempotency_key = $1", [`COMMAND_APPLIED:${ACCOUNT}:${h.chatId}-stop`])).rows[0].payload;
      expect(payload).toEqual({ command: 'stop' });
      // The acknowledgement failed, the route stays pending. A UI new session opens the next Session and a new job starts.
      await h.service.turnEnded(first.sessionId, first.jobId);
      await h.service.close(key);
      await h.send(`${h.chatId}-next`, 'text', 'next session');
      await waitFor(async () => (await jobsOf(h.chatId)).length === 2);
      const newer = (await jobsOf(h.chatId))[1];
      // The retry of the old /stop: same scope, nothing is cancelled, the job of the newer Session stays queued.
      expect(await h.service.stop(key, `${h.chatId}-stop`)).toEqual({ jobIds: [first.jobId], replay: true });
      expect(await status(newer.job_id)).toBe('queued');
      expect((await sessionOf(h.chatId)).state).toBe('queued');
    });

    describe('ordered lane: a command applies at its place in the order of the chat, in one transaction', () => {
      const status = async (jobId: string) => (await pool.query('SELECT status FROM agent_jobs WHERE job_id = $1', [jobId])).rows[0].status as string;
      const recordOf = async (messageId: string) => (await pool.query('SELECT job_ids FROM command_scopes WHERE message_id = $1', [messageId])).rows[0] as { job_ids: string[] } | undefined;

      it('[hello, /stop] in one batch: hello enters first and creates the Session, then /stop stops that Session (round 5, item 5)', async () => {
        const h = harness();
        const key = { accountId: ACCOUNT, chatId: h.chatId };
        h.state.fallback = 'more_coming';
        // The routing loop of the ingest: receive() of hello, then the command.
        await h.send(`${h.chatId}-hello`, 'text', 'hello');
        await storeCommand(h.chatId, `${h.chatId}-stop-batch`, 'stop');
        const scope = await h.service.stop(key, `${h.chatId}-stop-batch`);
        expect(scope).toEqual({ jobIds: [], replay: false });
        expect(await sessionOf(h.chatId)).toMatchObject({ state: 'idle' });
        expect((await pool.query("SELECT state FROM conversation_messages WHERE message_id = $1", [`${h.chatId}-hello`])).rows[0].state).toBe('ignored');
        expect(await recordOf(`${h.chatId}-stop-batch`)).toEqual({ job_ids: [] });
      });

      it('a retry of an applied /stop and /new only gives the recorded job ids: it cancels nothing and closes nothing, whatever happened since (rounds 2 and 3)', async () => {
        const h = harness();
        const key = { accountId: ACCOUNT, chatId: h.chatId };
        await h.send(`${h.chatId}-a0`, 'text', 'first');
        await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
        const jobA = (await jobsOf(h.chatId))[0];
        await storeCommand(h.chatId, `${h.chatId}-stop`, 'stop');
        await storeCommand(h.chatId, `${h.chatId}-new`, 'new');
        expect(await h.service.stop(key, `${h.chatId}-stop`)).toEqual({ jobIds: [jobA.job_id], replay: false });
        const closed = await h.service.closeForCommand(key, `${h.chatId}-new`);
        expect(closed).toMatchObject({ replay: false, jobIds: [] });
        expect(closed.closed).not.toBeNull();
        // The acknowledgement failed. A message opens Session B with a job.
        await h.send(`${h.chatId}-b1`, 'text', 'second');
        await waitFor(async () => (await jobsOf(h.chatId)).length === 2);
        const open = await sessionOf(h.chatId);
        const jobB = (await jobsOf(h.chatId))[1];
        expect(await h.service.stop(key, `${h.chatId}-stop`)).toEqual({ jobIds: [jobA.job_id], replay: true });
        expect(await h.service.closeForCommand(key, `${h.chatId}-new`)).toMatchObject({ closed: null, replay: true, jobIds: [] });
        expect(await status(jobB.job_id)).toBe('queued');
        expect(await sessionOf(h.chatId)).toMatchObject({ session_id: open.session_id, state: 'queued' });
      });

      it('/new applies in one transaction: jobs cancelled, Session closed, generation raised once, record written; the generation is not raised again by a retry', async () => {
        const h = harness();
        const key = { accountId: ACCOUNT, chatId: h.chatId };
        await h.send(`${h.chatId}-a0`, 'text', 'first');
        await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
        const old = await sessionOf(h.chatId);
        const jobA = (await jobsOf(h.chatId))[0];
        await storeCommand(h.chatId, `${h.chatId}-new`, 'new');
        const closed = await h.service.closeForCommand(key, `${h.chatId}-new`);
        expect(closed).toMatchObject({ replay: false, jobIds: [jobA.job_id] });
        expect(await status(jobA.job_id)).toBe('cancelled');
        expect((await pool.query('SELECT closed_at IS NOT NULL AS closed FROM conversation_sessions WHERE session_id = $1', [old.session_id])).rows[0].closed).toBe(true);
        expect(await recordOf(`${h.chatId}-new`)).toEqual({ job_ids: [jobA.job_id] });
      });

      it('/new ends the open Turn: RESPONSE_CANCELLED (reason new) on the closed Session and one onTurnEnded call; a retry and a late job callback add nothing (round 9)', async () => {
        const h = harness();
        const key = { accountId: ACCOUNT, chatId: h.chatId };
        await h.send(`${h.chatId}-a0`, 'text', 'first');
        await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
        const old = await sessionOf(h.chatId);
        const jobA = (await jobsOf(h.chatId))[0];
        await storeCommand(h.chatId, `${h.chatId}-new`, 'new');
        await h.service.closeForCommand(key, `${h.chatId}-new`);
        expect(h.ended).toEqual([{ sessionId: old.session_id, turnId: old.active_turn_id, jobId: jobA.job_id, accountId: ACCOUNT, chatId: h.chatId, status: 'cancelled' }]);
        const events = (await pool.query(
          `SELECT payload FROM conversation_events WHERE session_id = $1 AND type = 'RESPONSE_CANCELLED'`, [old.session_id])).rows;
        expect(events).toHaveLength(1);
        expect(events[0].payload).toMatchObject({ reason: 'new', turnId: old.active_turn_id });
        // A retry of the applied command finds no Session: no second event and no second wake.
        await h.service.closeForCommand(key, `${h.chatId}-new`);
        expect(h.ended).toHaveLength(1);
      });

      it('/new and /stop lock the provider session rows before the job rows: no deadlock with the routing of a job that holds a provider session row (round 6, item 1)', async () => {
        for (const command of ['new', 'stop'] as const) {
          const h = harness();
          const key = { accountId: ACCOUNT, chatId: h.chatId };
          await h.send(`${h.chatId}-a0`, 'text', 'first');
          await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
          const job = (await jobsOf(h.chatId))[0];
          await storeCommand(h.chatId, `${h.chatId}-${command}`, command);
          // The routing of a job: it holds the provider session row, then it needs the job row.
          const routing = await pool.connect();
          try {
            await routing.query('BEGIN');
            await routing.query("SELECT 1 FROM agent_sessions WHERE chat_id = $1 AND source_type = 'line' ORDER BY provider FOR UPDATE", [h.chatId]);
            // The command starts and waits for the provider session row. It must not hold a job row meanwhile.
            const applying = command === 'new' ? h.service.closeForCommand(key, `${h.chatId}-new`) : h.service.stop(key, `${h.chatId}-stop`);
            await sleep(300);
            await routing.query('UPDATE agent_jobs SET updated_at = clock_timestamp() WHERE job_id = $1', [job.job_id]);
            await routing.query('COMMIT');
            await expect(applying).resolves.toBeDefined();
          } finally { routing.release(); }
          expect((await pool.query('SELECT status FROM agent_jobs WHERE job_id = $1', [job.job_id])).rows[0].status).toBe('cancelled');
        }
      });

      it('a /stop for a chat with no Session cancels the jobs of the chat and records the command', async () => {
        const h = harness();
        const key = { accountId: ACCOUNT, chatId: h.chatId };
        await storeCommand(h.chatId, `${h.chatId}-stop-none`, 'stop');
        expect(await h.service.stop(key, `${h.chatId}-stop-none`)).toEqual({ jobIds: [], replay: false });
        expect(await recordOf(`${h.chatId}-stop-none`)).toEqual({ job_ids: [] });
        expect(await h.service.stop(key, `${h.chatId}-stop-none`)).toEqual({ jobIds: [], replay: true });
      });

      it('the UI new session is one transaction: it cancels the jobs, closes the Session open at lock time and raises the generation; it returns the job ids (round 5, item 4)', async () => {
        const h = harness();
        const key = { accountId: ACCOUNT, chatId: h.chatId };
        await h.send(`${h.chatId}-first`, 'text', 'first');
        await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
        const open = await sessionOf(h.chatId);
        const job = (await jobsOf(h.chatId))[0];
        const outcome = await h.service.closeForCommand(key, `ui-new:${h.chatId}`, { ui: true });
        expect(outcome).toMatchObject({ replay: false, jobIds: [job.job_id] });
        expect(outcome.closed).not.toBeNull();
        expect(await status(job.job_id)).toBe('cancelled');
        expect((await pool.query('SELECT closed_at IS NOT NULL AS closed FROM conversation_sessions WHERE session_id = $1', [open.session_id])).rows[0].closed).toBe(true);
        // With no Session open the generation is raised alone.
        const empty = harness();
        const none = await empty.service.closeForCommand({ accountId: ACCOUNT, chatId: empty.chatId }, `ui-new:${empty.chatId}`, { ui: true });
        expect(none).toMatchObject({ replay: false, jobIds: [] });
        expect(none.closed).not.toBeNull();
      });
    });

    it('a retry of /stop that the Session already applied does not clear a new request', async () => {
      const h = harness();
      const { sessionId } = await processing(h, false);
      await storeCommand(h.chatId, `${h.chatId}-stop`, 'stop');
      await h.service.stop({ accountId: ACCOUNT, chatId: h.chatId }, `${h.chatId}-stop`);
      await pool.query('UPDATE conversation_sessions SET suspend_requested = true WHERE session_id = $1', [sessionId]);
      await h.service.stop({ accountId: ACCOUNT, chatId: h.chatId }, `${h.chatId}-stop`);
      expect(await flag(sessionId)).toBe(true);
    });

    it('without the request the Session becomes idle (no pending message) as before', async () => {
      const h = harness();
      const { sessionId, jobId } = await processing(h, false);
      await h.service.turnEnded(sessionId, jobId);
      expect(await sessionOf(h.chatId)).toMatchObject({ state: 'idle' });
    });

    it('a message that comes to a suspended Session makes it collecting and starts the judge', async () => {
      const h = harness();
      const { sessionId, jobId } = await processing(h, true);
      await h.service.turnEnded(sessionId, jobId);
      expect(await sessionOf(h.chatId)).toMatchObject({ state: 'suspended' });
      const before = h.judgeCalls.length;
      await h.send(`${h.chatId}-y3`, 'text', 'back again');
      expect(await sessionOf(h.chatId)).toMatchObject({ state: 'collecting' });
      // SESSION_RESUMED is written in the transaction of the message that moved the Session out of suspended; a second message does not write it.
      await h.send(`${h.chatId}-y4`, 'text', 'and more');
      expect((await pool.query("SELECT 1 FROM conversation_events WHERE session_id = $1 AND type = 'SESSION_RESUMED'", [sessionId])).rowCount).toBe(1);
      await waitFor(async () => h.judgeCalls.length > before);
    });

    it('a judge that a message started after the Turn-end lock is not replaced by the end of the Turn', async () => {
      const h = harness();
      const { sessionId, jobId } = await processing(h, false);
      await h.send(`${h.chatId}-y2`, 'text', 'more');
      const before = h.judgeCalls.length;
      const next = await repository.withSessionLock(sessionId, (client, session) => h.service.endTurnInLock(client, session, jobId));
      expect(next).toMatchObject({ state: 'collecting', seen: { judge: 0 } });
      // A message arrives after the lock: the Session is collecting, so receive starts the judge.
      await h.send(`${h.chatId}-y4`, 'text', 'and more');
      h.service.turnEndCommitted(sessionId, next);
      await sleep(250);
      // The judge of the later message stays. A second start would mark its open question old and ask again (two calls).
      expect(h.judgeCalls.length - before).toBe(1);
    });
  });

  it('keeps a message with a provider override pending when the Session is queued', async () => {
    const h = harness();
    await h.send('l1', 'text', 'first');
    await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
    const apart = await h.send('l2', 'text', 'use claude', { providerOverride: 'claude' });
    expect(apart.attachedTurnId).toBeNull();
    expect((await jobsOf(h.chatId))[0].prompt).toBe('first');
    expect(await repository.listPending((await sessionOf(h.chatId)).session_id)).toHaveLength(1);
  });

  it('judges again after an admission refusal when the binding changed, and keeps waiting when it did not', async () => {
    const stale = { workerInstanceId: 'stale-worker', controlEpoch: 1 };
    const changed = harness();
    changed.state.bindingQueue = [stale];
    await changed.send('m1', 'text', 'binding changed');
    await waitFor(async () => (await jobsOf(changed.chatId)).length === 1);

    const same = harness();
    same.state.binding = stale;
    await same.send('m2', 'text', 'binding stays stale');
    await waitFor(() => same.logs.some((line) => line.includes('waits for binding')));
    const calls = same.judgeCalls.length;
    await sleep(250);
    expect(same.judgeCalls.length).toBe(calls);
    expect(await jobsOf(same.chatId)).toHaveLength(0);
    expect(await sessionOf(same.chatId)).toMatchObject({ state: 'collecting' });
  });

  it('retries slowly after 5 fast failures and goes on until RESPOND works', async () => {
    const h = harness({ recheckMinMs: 5, recheckMaxMs: 5, slowRetryMs: 300 });
    h.state.failLoad = true;
    await h.send('n1', 'text', 'load fails');
    await waitFor(() => h.state.loadTimes.length >= 7, 3000);
    const t = h.state.loadTimes;
    expect(t[5]! - t[4]!).toBeLessThan(200);
    expect(t[6]! - t[5]!).toBeGreaterThanOrEqual(250);
    expect(h.logs.filter((line) => line.includes('retries slowly'))).toHaveLength(1);
    h.state.failLoad = false;
    await waitFor(async () => (await jobsOf(h.chatId)).length === 1, 3000);
  });

  it('uses the provider of the last message that has an override', async () => {
    const h = harness();
    await h.send('h1', 'text', 'use claude please', { providerOverride: 'claude' });
    await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
    expect((await jobsOf(h.chatId))[0].provider).toBe('claude');
    // A one-off `/agent <provider>` override pins the provider of the job; a Turn without an override does not.
    const pinned = async (chatId: string) => (await pool.query('SELECT provider_pinned FROM agent_jobs WHERE account_id = $1 AND chat_id = $2', [ACCOUNT, chatId])).rows;
    expect(await pinned(h.chatId)).toEqual([{ provider_pinned: true }]);
    const plain = harness();
    await plain.send('p1', 'text', 'no override');
    await waitFor(async () => (await jobsOf(plain.chatId)).length === 1);
    expect(await pinned(plain.chatId)).toEqual([{ provider_pinned: false }]);
  });

  it('appends the turnContext text after a blank line in RESPOND and when a message joins the queued Turn', async () => {
    const h = harness();
    h.state.context = '[TASK BLOCK]';
    await h.send('t1', 'text', 'first');
    await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
    const [job] = await jobsOf(h.chatId);
    expect(job.prompt).toBe('first\n\n[TASK BLOCK]');
    await h.send('t2', 'text', 'second');
    expect((await jobsOf(h.chatId))[0].prompt).toBe('[#t1] first\n[#t2] second\n\n[TASK BLOCK]');
  });

  /** A stored live message with a `session` route and no Session row (the call to receive failed). `offsetMinutes` is relative to now. */
  async function lostMessage(chatId: string, id: string, offsetMinutes: number, text = 'lost'): Promise<void> {
    await pool.query("INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ($1, 'direct', $2) ON CONFLICT DO NOTHING", [ACCOUNT, chatId]);
    await pool.query(
      `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, text_content, ingestion_source, occurred_at, raw)
       VALUES ($1, $2, $2, $3, 'direct', 'person', 'text', $4, 'live', now() + make_interval(mins => $5::int), '{}')`, [ACCOUNT, id, chatId, text, offsetMinutes]);
    await pool.query("INSERT INTO message_routes (account_id, message_id, action, creation_epoch) VALUES ($1, $2, 'session', 1)", [ACCOUNT, id]);
  }
  const rowsOf = async (chatId: string) => (await pool.query(
    'SELECT message_id, state, provider_override FROM conversation_messages WHERE account_id = $1 AND chat_id = $2 ORDER BY message_id', [ACCOUNT, chatId])).rows;

  it('reconcile gives every message with a session route and no Session row to receive, of any age, with the provider prefix, once', async () => {
    const h = harness();
    await lostMessage(h.chatId, 'r1', 0, '/agent claude lost one');
    await lostMessage(h.chatId, 'r2', -60 * 24 * 30, 'a month old');
    h.state.fallback = 'more_coming';
    expect(await h.service.reconcile({ accountId: ACCOUNT, chatId: h.chatId })).toBe(2);
    expect(await rowsOf(h.chatId)).toEqual([{ message_id: 'r1', state: 'pending', provider_override: 'claude' },
      { message_id: 'r2', state: 'pending', provider_override: null }]);
    expect(h.logs.filter((line) => line.includes('healed message'))).toHaveLength(2);
    expect(h.logs.join('\n')).not.toContain('lost one');
    expect(await h.service.reconcile({ accountId: ACCOUNT, chatId: h.chatId })).toBe(0);
  });

  it('reconcile goes on in batches until no unresolved route is left', async () => {
    const h = harness();
    h.state.fallback = 'more_coming';
    await pool.query("INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ($1, 'direct', $2) ON CONFLICT DO NOTHING", [ACCOUNT, h.chatId]);
    await pool.query(
      `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, text_content, ingestion_source, occurred_at, raw)
       SELECT $1, 'bulk-' || n, 'bulk-' || n, $2, 'direct', 'person', 'text', 'x', 'live', now() - make_interval(secs => n), '{}' FROM generate_series(1, 230) n`, [ACCOUNT, h.chatId]);
    await pool.query("INSERT INTO message_routes (account_id, message_id, action, creation_epoch) SELECT $1, 'bulk-' || n, 'session', 1 FROM generate_series(1, 230) n", [ACCOUNT]);
    expect(await h.service.reconcile({ accountId: ACCOUNT, chatId: h.chatId })).toBe(230);
    expect(await rowsOf(h.chatId)).toHaveLength(230);
  }, 60_000);

  it('stop writes ignored rows for the lost messages that arrived before the command (the route position, not the LINE time), and the heal then takes only the later ones (round 6, item 5)', async () => {
    const h = harness();
    h.state.fallback = 'more_coming';
    await h.send('stop-0', 'text', 'in the Session');
    // All three messages have the SAME occurred_at: only the order of the routes (the durable arrival position) decides.
    const same = new Date('2026-01-01T00:00:00Z');
    const lostAt = async (id: string) => {
      await pool.query(
        `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, text_content, ingestion_source, occurred_at, raw)
         VALUES ($1, $2, $2, $3, 'direct', 'person', 'text', 'lost', 'live', $4, '{}')`, [ACCOUNT, id, h.chatId, same]);
      await pool.query("INSERT INTO message_routes (account_id, message_id, action, creation_epoch) VALUES ($1, $2, 'session', 1)", [ACCOUNT, id]);
    };
    await lostAt('stop-1');
    await pool.query(
      `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, text_content, ingestion_source, occurred_at, raw)
       VALUES ($1, 'stop-2', 'stop-2', $2, 'direct', 'person', 'text', '/stop', 'live', $3, '{}')`, [ACCOUNT, h.chatId, same]);
    await pool.query("INSERT INTO message_routes (account_id, message_id, action, creation_epoch) VALUES ($1, 'stop-2', 'stop', 1)", [ACCOUNT]);
    await lostAt('stop-3');
    await h.service.stop({ accountId: ACCOUNT, chatId: h.chatId }, 'stop-2');
    expect(await rowsOf(h.chatId)).toEqual([{ message_id: 'stop-0', state: 'ignored', provider_override: null },
      { message_id: 'stop-1', state: 'ignored', provider_override: null }]);
    expect(await h.service.reconcile({ accountId: ACCOUNT, chatId: h.chatId })).toBe(1);
    expect((await rowsOf(h.chatId)).map((row) => `${row.message_id}:${row.state}`)).toEqual(['stop-0:ignored', 'stop-1:ignored', 'stop-3:pending']);
  });

  it('stop of a chat without a Session still holds the lost messages as ignored', async () => {
    const h = harness();
    await lostMessage(h.chatId, 'nosession-1', -1);
    // The `/stop` arrived while no Session was open (its scope has no Session): only the lost message is held as ignored.
    await storeCommand(h.chatId, 'nosession-stop', 'stop');
    await h.service.stop({ accountId: ACCOUNT, chatId: h.chatId }, 'nosession-stop');
    expect(await rowsOf(h.chatId)).toEqual([{ message_id: 'nosession-1', state: 'ignored', provider_override: null }]);
    expect(await h.service.reconcile({ accountId: ACCOUNT, chatId: h.chatId })).toBe(0);
  });

  it('a message that /new ignored in the closed Session is not inserted again into the new Session by receive or reconcile', async () => {
    const h = harness();
    h.state.fallback = 'more_coming';
    await h.send('once-0', 'text', 'old message');
    await lostMessage(h.chatId, 'once-1', -1);
    const old = await sessionOf(h.chatId);
    await h.service.close({ accountId: ACCOUNT, chatId: h.chatId });
    // A message of the new Session opens it.
    await h.send('once-2', 'text', 'new message');
    const fresh = await sessionOf(h.chatId);
    expect(fresh.session_id).not.toBe(old.session_id);
    // The old messages come again (a reconcile that read them before the close, a repeated receive).
    const again = await h.service.receive({ key: { accountId: ACCOUNT, chatId: h.chatId }, messageId: 'once-1', senderId: 'person', kind: 'text', occurredAt: new Date() });
    expect(again.inserted).toBe(false);
    expect(await h.service.reconcile({ accountId: ACCOUNT, chatId: h.chatId })).toBe(0);
    const rows = await pool.query('SELECT session_id, message_id, state FROM conversation_messages WHERE account_id = $1 AND chat_id = $2 ORDER BY message_id', [ACCOUNT, h.chatId]);
    expect(rows.rows).toEqual([
      { session_id: old.session_id, message_id: 'once-0', state: 'ignored' },
      { session_id: old.session_id, message_id: 'once-1', state: 'ignored' },
      { session_id: fresh.session_id, message_id: 'once-2', state: 'pending' }]);
  });

  it('a retry of /new with the same command message id does not close the next Session', async () => {
    const h = harness();
    h.state.fallback = 'more_coming';
    const key = { accountId: ACCOUNT, chatId: h.chatId };
    await h.send('retry-n0', 'text', 'before /new');
    const old = await sessionOf(h.chatId);
    await storeCommand(h.chatId, 'retry-new-cmd', 'new');
    await h.service.close(key, 'retry-new-cmd');
    // The reset or the reply failed, so the command stays pending. A message opens the next Session before the retry.
    await h.send('retry-n1', 'text', 'after /new');
    const next = await sessionOf(h.chatId);
    expect(next.session_id).not.toBe(old.session_id);
    await h.service.close(key, 'retry-new-cmd');
    expect(await sessionOf(h.chatId)).toMatchObject({ session_id: next.session_id, state: 'collecting' });
    expect(await rowsOf(h.chatId)).toEqual([{ message_id: 'retry-n0', state: 'ignored', provider_override: null },
      { message_id: 'retry-n1', state: 'pending', provider_override: null }]);
    const events = await pool.query("SELECT session_id FROM conversation_events WHERE idempotency_key = $1", [`COMMAND_APPLIED:${ACCOUNT}:retry-new-cmd`]);
    expect(events.rows).toEqual([{ session_id: old.session_id }]);
    // Without a Session, a retry of an applied command creates none.
    const empty = harness();
    await empty.service.close({ accountId: ACCOUNT, chatId: empty.chatId }, 'retry-new-cmd-2');
    await empty.service.close({ accountId: ACCOUNT, chatId: empty.chatId }, 'retry-new-cmd-2');
    expect(await sessionOf(empty.chatId)).toBeUndefined();
  });

  it('a retry of /stop with the same command message id does not stop the next Turn collecting', async () => {
    const h = harness();
    h.state.fallback = 'more_coming';
    const key = { accountId: ACCOUNT, chatId: h.chatId };
    await h.send('retry-s0', 'text', 'before /stop');
    await storeCommand(h.chatId, 'retry-stop-cmd', 'stop');
    await h.service.stop(key, 'retry-stop-cmd');
    expect(await sessionOf(h.chatId)).toMatchObject({ state: 'idle' });
    await h.send('retry-s1', 'text', 'after /stop');
    await h.service.stop(key, 'retry-stop-cmd');
    expect(await sessionOf(h.chatId)).toMatchObject({ state: 'collecting' });
    expect(await rowsOf(h.chatId)).toEqual([{ message_id: 'retry-s0', state: 'ignored', provider_override: null },
      { message_id: 'retry-s1', state: 'pending', provider_override: null }]);
    expect((await pool.query('SELECT 1 FROM conversation_events WHERE idempotency_key = $1', [`COMMAND_APPLIED:${ACCOUNT}:retry-stop-cmd`])).rows).toHaveLength(1);
  });

  /**
   * Runs `command` while `afterCommit` runs between the commit of the Session lock and the cleanup of the command. The hook fires once, and only for
   * the lock call of the command on the Session of this harness (`commandRunning`, same Session id): any other transaction passes through.
   * The test waits until the judge of the first message has answered and its recheck timer is armed, so no judge transaction runs during the command.
   */
  async function commandWithMessageAfterCommit(command: 'stop' | 'close', afterCommit: (h: Harness) => Promise<void>): Promise<{ h: Harness; judges: number }> {
    const h = harness({ recheckMinMs: 5000, recheckMaxMs: 5000, maxWaitMs: 5000 });
    h.state.fallback = 'more_coming';
    await h.send(`race-${command}-0`, 'text', 'first');
    const targetSession = (await sessionOf(h.chatId)).session_id as string;
    const internals = h.service as unknown as { judges: Map<string, { asking: boolean; firing: boolean; timer: unknown }> };
    await waitFor(() => { const judge = internals.judges.get(targetSession); return judge !== undefined && !judge.asking && !judge.firing && judge.timer !== undefined; });
    const original = repository.withSessionLock.bind(repository);
    let armed = true;
    let commandRunning = false;
    repository.withSessionLock = (async (sessionId: string, fn: never) => {
      const result = await original(sessionId, fn);
      if (armed && commandRunning && sessionId === targetSession) { armed = false; await afterCommit(h); }
      return result;
    }) as typeof repository.withSessionLock;
    try {
      commandRunning = true;
      await h.service[command]({ accountId: ACCOUNT, chatId: h.chatId });
    } finally { commandRunning = false; repository.withSessionLock = original as typeof repository.withSessionLock; }
    expect(armed).toBe(false);
    return { h, judges: internals.judges.size };
  }

  it('stop keeps the judge of a message that arrives between the commit and the cleanup', async () => {
    const { h, judges } = await commandWithMessageAfterCommit('stop', async (harnessUnderTest) => {
      await harnessUnderTest.send('race-stop-1', 'text', 'second');
    });
    expect(await sessionOf(h.chatId)).toMatchObject({ state: 'collecting' });
    expect(judges).toBe(1);
    expect((await rowsOf(h.chatId)).map((row) => `${row.message_id}:${row.state}`)).toEqual(['race-stop-0:ignored', 'race-stop-1:pending']);
  });

  it('close keeps the judge of the next Session when a message arrives between the commit and the cleanup', async () => {
    const { h, judges } = await commandWithMessageAfterCommit('close', async (harnessUnderTest) => {
      await harnessUnderTest.send('race-close-1', 'text', 'second');
    });
    expect(await sessionOf(h.chatId)).toMatchObject({ state: 'collecting' });
    expect(judges).toBe(1);
  });

  it('keeps the judge when a message arrives during an empty snapshot read, and answers that message', async () => {
    const h = harness();
    h.state.fallback = 'complete';
    const key = { accountId: ACCOUNT, chatId: h.chatId };
    await pool.query("INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ($1, 'direct', $2) ON CONFLICT DO NOTHING", [ACCOUNT, h.chatId]);
    await pool.query(
      `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, ingestion_source, occurred_at, raw)
       VALUES ($1, 'empty-0', 'empty-0', $2, 'direct', 'person', 'text', 'live', now(), '{}')`, [ACCOUNT, h.chatId]);
    // An idle Session without pending messages and without a judge.
    const first = await repository.receiveMessage({ ...key, messageId: 'empty-0', kind: 'text', occurredAt: new Date() });
    const sessionId = first.session.sessionId;
    await repository.withSessionLock(sessionId, async (client) => {
      await repository.ignorePending(client, sessionId);
      await repository.setState(client, sessionId, 'idle', null);
    });
    // The snapshot read of the judge returns the empty value; before the judge sees it, a message arrives and calls start().
    const original = repository.withSessionLock.bind(repository);
    let armed = true;
    repository.withSessionLock = (async (id: string, fn: never) => {
      const result = await original(id, fn);
      // Only the snapshot read of this Session fires the hook.
      if (armed && id === sessionId) { armed = false; await h.send('empty-1', 'text', 'second'); }
      return result;
    }) as typeof repository.withSessionLock;
    try {
      (h.service as unknown as { start(sessionId: string, key: unknown, fresh: boolean): void }).start(sessionId, key, true);
      await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
    } finally { repository.withSessionLock = original as typeof repository.withSessionLock; }
    expect((await jobsOf(h.chatId))[0].prompt).toBe('second');
    expect(h.queued).toHaveLength(1);
  });

  it('a late stale RESPOND of a dropped judge does not delete the binding wait of the next judge', async () => {
    const h = harness();
    h.state.fallback = 'complete';
    const key = { accountId: ACCOUNT, chatId: h.chatId };
    const internals = h.service as unknown as { waiting: Map<string, unknown>; judges: Map<string, unknown> };
    const original = repository.withSessionLock.bind(repository);
    let armed = false;
    let targetSession = '';
    let released = false;
    repository.withSessionLock = (async (id: string, fn: never) => {
      const result = await original(id, fn);
      // Only the next lock call on the Session of this harness (the RESPOND of J1) fires the hook.
      if (armed && id === targetSession) {
        // This is the RESPOND of judge J1: it is stale, and its COMMIT completes late. Meanwhile /stop drops J1 and a new message makes J2 wait.
        armed = false;
        await h.service.stop(key);
        h.state.binding = null;
        await h.send('late-2', 'text', 'third');
        await waitFor(() => internals.waiting.size === 1);
        released = true;
      }
      return result;
    }) as typeof repository.withSessionLock;
    try {
      // A message changes the version before J1 enters RESPOND: it is committed, and its start() has not run (a receive in progress).
      h.state.onJudge = async () => {
        await pool.query(
          `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, text_content, ingestion_source, occurred_at, raw)
           VALUES ($1, 'late-1', 'late-1', $2, 'direct', 'person', 'text', 'second', 'live', now(), '{}')`, [ACCOUNT, h.chatId]);
        const received = await repository.receiveMessage({ ...key, messageId: 'late-1', kind: 'text', occurredAt: new Date() });
        targetSession = received.session.sessionId;
        armed = true;
      };
      await h.send('late-0', 'text', 'first');
      await waitFor(() => released);
      // Let the late RESPOND of J1 return and run its cleanup (a few turns of the event loop, no fixed time).
      for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve); });
    } finally { repository.withSessionLock = original as typeof repository.withSessionLock; }
    // The wait of J2 stays, so bindingRestored can start the judge again; the pending message gets its answer then.
    expect(internals.waiting.size).toBe(1);
    expect(await jobsOf(h.chatId)).toHaveLength(0);
    h.state.binding = { workerInstanceId: 'worker-1', controlEpoch: 1 };
    h.service.bindingRestored(ACCOUNT);
    await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
    expect((await jobsOf(h.chatId))[0].prompt).toBe('third');
  });

  for (const command of ['stop', 'close'] as const) {
    it(`registers no binding wait when ${command}() completed before a delayed WaitsForBinding`, async () => {
      const h = harness();
      h.state.binding = null;
      const key = { accountId: ACCOUNT, chatId: h.chatId };
      const original = repository.withSessionLock.bind(repository);
      let armed = true;
      let inHook = false;
      let sessionId = '';
      /** The lock calls on this Session after the hook: the check of the wait registration is one of them. */
      let callsAfterHook = 0;
      repository.withSessionLock = (async (id: string, fn: never) => {
        try {
          const result = await original(id, fn);
          if (!armed && !inHook && id === sessionId) callsAfterHook += 1;
          return result;
        } catch (error) {
          // The RESPOND transaction of this Session rolled back with WaitsForBinding. The command completes before the catch of respond() runs.
          if (armed && !inHook && sessionId === '' && error instanceof Error && error.message === 'The account has no active binding.'
            && (await sessionOf(h.chatId))?.session_id === id) {
            sessionId = id;
            armed = false;
            inHook = true;
            try { await h.service[command](key); } finally { inHook = false; }
          }
          throw error;
        }
      }) as typeof repository.withSessionLock;
      try {
        await h.send(`wait-${command}-0`, 'text', 'anyone there');
        await waitFor(() => !armed);
        // The catch of respond() checks the Session under the lock once: wait for that call instead of a fixed time.
        await waitFor(() => callsAfterHook >= 1);
        for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve); });
      } finally { repository.withSessionLock = original as typeof repository.withSessionLock; }
      const internals = h.service as unknown as { waiting: Map<string, unknown>; judges: Map<string, unknown> };
      expect(internals.waiting.size).toBe(0);
      expect(internals.judges.size).toBe(0);
      expect(h.logs.some((line) => line.includes('waits for binding'))).toBe(false);
      expect(await jobsOf(h.chatId)).toHaveLength(0);
    });
  }

  it('close writes the ignored rows into the Session that it closes', async () => {
    const h = harness();
    h.state.fallback = 'more_coming';
    await h.send('close-0', 'text', 'before');
    const before = await sessionOf(h.chatId);
    await lostMessage(h.chatId, 'close-1', -1);
    await h.service.close({ accountId: ACCOUNT, chatId: h.chatId });
    const rows = await pool.query('SELECT message_id, state FROM conversation_messages WHERE session_id = $1 ORDER BY message_id', [before.session_id]);
    expect(rows.rows).toEqual([{ message_id: 'close-0', state: 'ignored' }, { message_id: 'close-1', state: 'ignored' }]);
    expect(await h.service.reconcile({ accountId: ACCOUNT, chatId: h.chatId })).toBe(0);
    expect(await sessionOf(h.chatId)).toBeUndefined();
  });

  it('stop ignores the pending messages, sets a collecting Session idle and ends the judge', async () => {
    const h = harness();
    h.state.fallback = 'more_coming';
    await h.send('s1', 'text', 'wait for me');
    await h.service.stop({ accountId: ACCOUNT, chatId: h.chatId });
    expect(await sessionOf(h.chatId)).toMatchObject({ state: 'idle', active_job_id: null });
    const message = await pool.query("SELECT state FROM conversation_messages WHERE message_id = 's1' AND account_id = $1", [ACCOUNT]);
    expect(message.rows[0]).toEqual({ state: 'ignored' });
    await sleep(500);
    expect(await jobsOf(h.chatId)).toHaveLength(0);
    const events = await pool.query("SELECT type FROM conversation_events WHERE session_id = $1 AND type = 'RESPONSE_CANCELLED'", [(await sessionOf(h.chatId)).session_id]);
    expect(events.rows).toHaveLength(0);
  });

  it('stop writes RESPONSE_CANCELLED with the active job id and leaves the state of a Session with a job', async () => {
    const h = harness();
    await h.send('s2', 'text', 'work');
    await waitFor(async () => (await jobsOf(h.chatId)).length === 1);
    const [job] = await jobsOf(h.chatId);
    await h.send('s3', 'text', 'use claude', { providerOverride: 'claude' });
    await h.service.stop({ accountId: ACCOUNT, chatId: h.chatId });
    // The Turn was QUEUED: the stop cancelled its job and detached the Turn in the same transaction (IDLE, no active job or Turn).
    expect(await sessionOf(h.chatId)).toMatchObject({ state: 'idle', active_job_id: null, active_turn_id: null });
    const events = await pool.query("SELECT job_id FROM conversation_events WHERE session_id = $1 AND type = 'RESPONSE_CANCELLED'", [(await sessionOf(h.chatId)).session_id]);
    expect(events.rows).toEqual([{ job_id: job.job_id }]);
    const pending = await repository.listPending((await sessionOf(h.chatId)).session_id);
    expect(pending).toHaveLength(0);
    // A second stop for the same job writes no second event.
    await h.service.stop({ accountId: ACCOUNT, chatId: h.chatId });
    expect((await pool.query("SELECT 1 FROM conversation_events WHERE session_id = $1 AND type = 'RESPONSE_CANCELLED'", [(await sessionOf(h.chatId)).session_id])).rows).toHaveLength(1);
  });

  it('close ignores the pending messages and closes the Session; the next message opens a new one', async () => {
    const h = harness();
    h.state.fallback = 'more_coming';
    await h.send('x1', 'text', 'first topic');
    const before = await sessionOf(h.chatId);
    await h.service.close({ accountId: ACCOUNT, chatId: h.chatId });
    expect(await sessionOf(h.chatId)).toBeUndefined();
    const closed = await pool.query('SELECT state, closed_at FROM conversation_sessions WHERE session_id = $1', [before.session_id]);
    expect(closed.rows[0]).toMatchObject({ state: 'closed' });
    expect(closed.rows[0].closed_at).not.toBeNull();
    const message = await pool.query("SELECT state FROM conversation_messages WHERE message_id = 'x1' AND account_id = $1", [ACCOUNT]);
    expect(message.rows[0]).toEqual({ state: 'ignored' });
    await sleep(500);
    expect(await jobsOf(h.chatId)).toHaveLength(0);
    await h.send('x2', 'text', 'second topic');
    expect((await sessionOf(h.chatId)).session_id).not.toBe(before.session_id);
    // The calls do nothing for a chat without a Session.
    await h.service.stop({ accountId: ACCOUNT, chatId: 'no-such-chat' });
    await h.service.close({ accountId: ACCOUNT, chatId: 'no-such-chat' });
  });
});
