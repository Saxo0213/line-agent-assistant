import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { AccountRepository, AgentRepository, ConversationReplyItemsRepository, ConversationRepository, MessageRepository, PendingTurnRepository, RESTART_CONTINUATION_LINE, endGeneration, startGeneration, type TurnJobDecision } from '@line-agent/database';
import { createTestDatabase } from '../../../../../../packages/database/src/test-database.js';
import { ConversationService } from './conversation-service.js';
import { createRestartGate } from './restart-gate.js';
import { createConversationTurnsPort, FAILOVER_WAIT_WINDOW_MS, settleConversationTurns, type ConversationRuntimePortDeps, type EndedTurn } from './conversation-runtime-port.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const ACCOUNT = 'port-account';
const eligible: TurnJobDecision = { eligible: true, provider: 'codex', prompt: 'hello', workspacePath: 'C:\\trusted' };

database('Session port of a Turn job (real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let conversations: ConversationRepository;
  let messages: MessageRepository;
  let agents: AgentRepository;
  let pending: PendingTurnRepository;
  let service: ConversationService;
  let failoverOn = false;
  let sequence = 0;
  const deps = (): ConversationRuntimePortDeps => ({ repository: conversations, service, jobs: agents, failoverEnabled: async () => failoverOn });
  const port = () => createConversationTurnsPort(deps());

  /** A queued Session with a Turn of the given messages and its job. */
  async function queuedTurn(count = 2): Promise<{ sessionId: string; turnId: string; jobId: string; chatId: string; messageIds: string[] }> {
    const chatId = `port-chat-${(sequence += 1)}`;
    await pool.query("INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ($1, 'direct', $2) ON CONFLICT DO NOTHING", [ACCOUNT, chatId]);
    let sessionId = '';
    let version = 0;
    for (let index = 0; index < count; index += 1) {
      const messageId = `${chatId}-m${index}`;
      await pool.query(
        `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, ingestion_source, occurred_at, raw)
         VALUES ($1, $2, $2, $3, 'direct', 'person', 'text', 'live', $4, '{}')`, [ACCOUNT, messageId, chatId, new Date(Date.now() + index)]);
      const received = await conversations.receiveMessage({ accountId: ACCOUNT, chatId, messageId, kind: 'text', occurredAt: new Date(Date.now() + index) });
      sessionId = received.session.sessionId;
      version = received.version;
    }
    const outcome = await conversations.withSessionLock(sessionId, async (client) => {
      const turn = (await conversations.createTurn(client, { sessionId, expectedVersion: version, stalled: false }))!;
      const admitted = await messages.admitTurnJob(client, { accountId: ACCOUNT, chatType: 'direct', chatId, turnId: turn.turnId, sourceMessageId: turn.messageIds[0]!,
        senderId: 'person', workerInstanceId: 'worker-1', controlEpoch: 1, decision: eligible });
      const jobId = (admitted as { jobId: string }).jobId;
      await conversations.setState(client, sessionId, 'queued', jobId);
      return { turnId: turn.turnId, jobId, messageIds: turn.messageIds };
    });
    return { sessionId, chatId, ...outcome };
  }
  const claim = async (chatId: string) => (await agents.claimNext({ accountId: ACCOUNT, chatType: 'direct', chatId }))!;
  const session = async (sessionId: string) => (await pool.query('SELECT state, active_job_id, active_turn_id FROM conversation_sessions WHERE session_id = $1', [sessionId])).rows[0] as
    { state: string; active_job_id: string | null; active_turn_id: string | null };
  const events = async (sessionId: string) => (await pool.query('SELECT type FROM conversation_events WHERE session_id = $1 ORDER BY created_at', [sessionId])).rows.map((row) => row.type as string);
  const turn = (jobId: string, t: { turnId: string; chatId: string }) => ({ jobId, turnId: t.turnId, accountId: ACCOUNT, chatId: t.chatId });
  const finish = (jobId: string, status: 'completed' | 'failed' | 'interrupted' | 'cancelled') =>
    pool.query('UPDATE agent_jobs SET status = $2, completed_at = now() WHERE job_id = $1', [jobId, status]);
  /** Makes the job a restart continuation (its prompt starts with the marker line) that a restart interrupted: it cannot rerun and gets no continuation, so the restart settle ends its Turn. */
  const markRerun = (jobId: string) => pool.query('UPDATE agent_jobs SET restart_rerun_count = 1, prompt = $2 WHERE job_id = $1', [jobId, `${RESTART_CONTINUATION_LINE}\nrest`]);
  /** The restart continuation job of an interrupted job (null when none was queued). */
  const continuationOf = async (jobId: string) => (await pool.query('SELECT job_id, status, prompt, turn_id FROM agent_jobs WHERE retry_of_job_id = $1', [jobId])).rows[0] as
    { job_id: string; status: string; prompt: string; turn_id: string } | undefined;

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    conversations = new ConversationRepository(pool);
    messages = new MessageRepository(pool);
    agents = new AgentRepository(pool);
    pending = new PendingTurnRepository(pool);
    service = new ConversationService({ repository: conversations, jobs: messages, judge: async () => 'unavailable', resolveAdmission: async () => null,
      activeBinding: async () => null, loadTurnMessages: async () => [], onJobQueued: () => undefined, log: () => undefined,
      timing: { quietMinMs: 600_000, quietMaxMs: 600_000, maxWaitMs: 600_000 } });
    const accounts = new AccountRepository(pool);
    await accounts.ensureAccount(ACCOUNT);
    await pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = $1", [ACCOUNT]);
    await accounts.activateControl(ACCOUNT, 1);
    await accounts.bindWorker({ accountId: ACCOUNT, workerInstanceId: 'worker-1', controlEpoch: 1 });
    await accounts.applyWorkerLogin({ accountId: ACCOUNT, workerInstanceId: 'worker-1', controlEpoch: 1 }, 'port-own-mid', 'Port account');
  });
  afterAll(async () => { service.dispose(); await close?.(); });

  it('the claim sets the Session to processing in its own transaction; claimed writes RESPONSE_STARTED once', async () => {
    const t = await queuedTurn();
    const claimed = await claim(t.chatId);
    expect(claimed.jobId).toBe(t.jobId);
    expect(await session(t.sessionId)).toMatchObject({ state: 'processing', active_job_id: t.jobId, active_turn_id: t.turnId });
    expect(await port().claimed(turn(t.jobId, t))).toEqual({ messageIds: t.messageIds });
    await port().claimed(turn(t.jobId, t));
    expect((await events(t.sessionId)).filter((type) => type === 'RESPONSE_STARTED')).toHaveLength(1);
  });

  it('the first confirmed segment moves PROCESSING to RESPONDING; each segment writes RESPONSE_STREAMING once; the Turn still ends', async () => {
    const t = await queuedTurn();
    await claim(t.chatId);
    await port().segmentSent(turn(t.jobId, t), 'interim:1');
    expect(await session(t.sessionId)).toMatchObject({ state: 'responding', active_job_id: t.jobId, active_turn_id: t.turnId });
    await port().segmentSent(turn(t.jobId, t), 'item:a');
    await port().segmentSent(turn(t.jobId, t), 'item:a');
    expect((await events(t.sessionId)).filter((type) => type === 'RESPONSE_STREAMING')).toHaveLength(2);
    const payload = (await pool.query("SELECT payload FROM conversation_events WHERE session_id = $1 AND type = 'RESPONSE_STREAMING' ORDER BY created_at", [t.sessionId])).rows[0]!.payload;
    expect(payload).toEqual({ turnId: t.turnId, segment: 'interim:1' });
    // A job that is not the active job of the Session changes nothing.
    await port().segmentSent({ ...turn(t.jobId, t), jobId: '00000000-0000-4000-8000-000000000000' }, 'interim:9');
    expect((await events(t.sessionId)).filter((type) => type === 'RESPONSE_STREAMING')).toHaveLength(2);
    await finish(t.jobId, 'completed');
    await port().ended({ ...turn(t.jobId, t), status: 'completed' });
    expect(await session(t.sessionId)).toMatchObject({ state: 'idle', active_job_id: null });
    // After the end of the Turn a late segment changes nothing.
    await port().segmentSent(turn(t.jobId, t), 'item:late');
    expect(await session(t.sessionId)).toMatchObject({ state: 'idle' });
  });

  it('a segment with initiated writes exactly one AGENT_INITIATED event (no text, no MID); a replay writes no second one', async () => {
    const t = await queuedTurn();
    await claim(t.chatId);
    await port().segmentSent(turn(t.jobId, t), 'item:plain');
    expect((await events(t.sessionId)).filter((type) => type === 'AGENT_INITIATED')).toHaveLength(0);
    await port().segmentSent(turn(t.jobId, t), 'item:topic', { initiated: true, itemSeq: 2 });
    await port().segmentSent(turn(t.jobId, t), 'item:topic', { initiated: true, itemSeq: 2 });
    expect((await events(t.sessionId)).filter((type) => type === 'AGENT_INITIATED')).toHaveLength(1);
    const payload = (await pool.query("SELECT payload FROM conversation_events WHERE session_id = $1 AND type = 'AGENT_INITIATED'", [t.sessionId])).rows[0]!.payload;
    expect(payload).toEqual({ turnId: t.turnId, itemSeq: 2 });
  });

  it('a stop of a QUEUED Turn detaches it (IDLE, no active Turn); a later message starts a new Turn; the late callback of the cancelled job changes nothing and wakes the tasks once (round 6, item 7)', async () => {
    const seen: EndedTurn[] = [];
    const hooked: ConversationRuntimePortDeps = { ...deps(), onTurnEnded: (ended) => { seen.push(ended); } };
    const t = await queuedTurn();
    // The stop cancels the job in the same transaction (this service has no cancelJobs dependency: the test cancels the row itself).
    expect(await service.stopForJob({ accountId: ACCOUNT, chatId: t.chatId }, t.jobId, t.turnId)).toEqual({ jobIds: [] });
    await finish(t.jobId, 'cancelled');
    expect(await session(t.sessionId)).toMatchObject({ state: 'idle', active_job_id: null, active_turn_id: null });
    // A later message cannot join the cancelled Turn: it is pending in the next Turn.
    const messageId = `${t.chatId}-later`;
    await pool.query(
      `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, ingestion_source, occurred_at, raw)
       VALUES ($1, $2, $2, $3, 'direct', 'person', 'text', 'live', now(), '{}')`, [ACCOUNT, messageId, t.chatId]);
    await conversations.receiveMessage({ accountId: ACCOUNT, chatId: t.chatId, messageId, kind: 'text', occurredAt: new Date() });
    expect(await session(t.sessionId)).toMatchObject({ state: 'collecting', active_turn_id: null });
    expect((await pool.query('SELECT state, turn_id FROM conversation_messages WHERE message_id = $1', [messageId])).rows[0]).toEqual({ state: 'pending', turn_id: null });
    // The late callback (endCancelledQueuedTurn): the Session is not changed; the tasks of the Turn wake once.
    await createConversationTurnsPort(hooked).ended({ ...turn(t.jobId, t), status: 'cancelled' });
    await createConversationTurnsPort(hooked).ended({ ...turn(t.jobId, t), status: 'cancelled' });
    expect(await session(t.sessionId)).toMatchObject({ state: 'collecting', active_job_id: null, active_turn_id: null });
    expect(seen).toEqual([{ sessionId: t.sessionId, turnId: t.turnId, jobId: t.jobId, accountId: ACCOUNT, chatId: t.chatId, status: 'cancelled' }]);
  });

  describe('generation of a Turn job and the steer echo (P2 S6a)', () => {
    const generationRow = async (id: string) => (await pool.query(
      'SELECT status, end_reason, base_version, absorbed_version FROM conversation_generations WHERE id = $1', [id])).rows[0] as
      { status: string; end_reason: string | null; base_version: number; absorbed_version: number };

    /** One more message in the open Session of the chat (state pending, the next version). */
    async function addPending(chatId: string, name: string): Promise<string> {
      const messageId = `${chatId}-${name}`;
      await pool.query(
        `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, ingestion_source, occurred_at, raw)
         VALUES ($1, $2, $2, $3, 'direct', 'person', 'text', 'live', now(), '{}')`, [ACCOUNT, messageId, chatId]);
      await conversations.receiveMessage({ accountId: ACCOUNT, chatId, messageId, kind: 'text', occurredAt: new Date() });
      return messageId;
    }
    const messageRow = async (messageId: string) => (await pool.query(
      'SELECT state, turn_id, mid_turn_verdict, version FROM conversation_messages WHERE message_id = $1', [messageId])).rows[0] as
      { state: string; turn_id: string | null; mid_turn_verdict: string | null; version: string };

    it('startGeneration: base_version is the highest in_turn version; a generation that a crash left is ended as failed; endGeneration ends once', async () => {
      const t = await queuedTurn(2);
      await claim(t.chatId);
      const first = (await port().startGeneration(turn(t.jobId, t)))!;
      expect(await generationRow(first.id)).toMatchObject({ status: 'active', base_version: 2, absorbed_version: 2, end_reason: null });
      // A restart rerun uses the same job id: the old active generation ends and a new one starts (the unique index allows one active).
      const second = (await port().startGeneration(turn(t.jobId, t)))!;
      expect(second.id).not.toBe(first.id);
      expect(await generationRow(first.id)).toMatchObject({ status: 'failed', end_reason: 'superseded' });
      expect(await generationRow(second.id)).toMatchObject({ status: 'active' });
      await port().endGeneration(second, 'completed', null);
      expect(await generationRow(second.id)).toMatchObject({ status: 'completed', end_reason: null });
      // A generation that is not active stays as it is.
      await port().endGeneration(second, 'failed', 'late');
      expect(await generationRow(second.id)).toMatchObject({ status: 'completed', end_reason: null });
      expect(await port().latestGeneration(t.jobId)).toMatchObject({ status: 'completed' });
      // A Turn that is not the active Turn of the Session gets no generation.
      await finish(t.jobId, 'completed');
      await port().ended({ ...turn(t.jobId, t), status: 'completed' });
      expect(await port().startGeneration(turn(t.jobId, t))).toBeNull();
    });

    it('steerEchoed: the steered messages become in_turn in the Turn, are recorded for the job, refresh the job prompt and raise absorbed_version; others stay pending', async () => {
      const t = await queuedTurn(2);
      await claim(t.chatId);
      const echoService = new ConversationService({ repository: conversations, jobs: messages, judge: async () => 'unavailable', resolveAdmission: async () => null,
        activeBinding: async () => null, loadTurnMessages: async (_account, ids) => ids.map((id) => ({ messageId: id, senderId: 'person', kind: 'text', text: `text of ${id}`, attachmentName: null })),
        onJobQueued: () => undefined, log: () => undefined, timing: { quietMinMs: 600_000, quietMaxMs: 600_000, maxWaitMs: 600_000 } });
      try {
        const echoPort = createConversationTurnsPort({ ...deps(), service: echoService });
        const generation = (await echoPort.startGeneration(turn(t.jobId, t)))!;
        const steered = await addPending(t.chatId, 'steer-a');
        const steeredToo = await addPending(t.chatId, 'steer-b');
        const other = await addPending(t.chatId, 'other');
        await echoPort.steerEchoed(turn(t.jobId, t), generation, [steered, steeredToo]);
        for (const id of [steered, steeredToo]) expect(await messageRow(id)).toMatchObject({ state: 'in_turn', turn_id: t.turnId });
        expect(await messageRow(other)).toMatchObject({ state: 'pending', turn_id: null });
        const supplied = (await pool.query('SELECT message_id FROM job_supplied_messages WHERE job_id = $1 AND message_id = ANY($2)', [t.jobId, [steered, steeredToo]])).rows;
        expect(supplied).toHaveLength(2);
        const prompt = (await pool.query('SELECT prompt FROM agent_jobs WHERE job_id = $1', [t.jobId])).rows[0].prompt as string;
        expect(prompt).toContain(`text of ${steered}`);
        expect(prompt).toContain(`text of ${steeredToo}`);
        expect(prompt).not.toContain(`text of ${other}`);
        expect((await generationRow(generation.id)).absorbed_version).toBe(Number((await messageRow(steeredToo)).version));
        // The same echo again changes nothing.
        await echoPort.steerEchoed(turn(t.jobId, t), generation, [steered, steeredToo]);
        expect((await pool.query('SELECT 1 FROM job_supplied_messages WHERE job_id = $1 AND message_id = $2', [t.jobId, steered])).rowCount).toBe(1);
        // A message that the Session ignored (a stop) never joins the Turn.
        const stopped = await addPending(t.chatId, 'stopped');
        await pool.query("UPDATE conversation_messages SET state = 'ignored' WHERE message_id = $1", [stopped]);
        await echoPort.steerEchoed(turn(t.jobId, t), generation, [stopped]);
        expect(await messageRow(stopped)).toMatchObject({ state: 'ignored', turn_id: null });
      } finally { echoService.dispose(); }
    });

    it('replanGeneration: INTERRUPTING becomes PROCESSING, the next generation starts at the highest in_turn version, the job prompt comes from the whole Turn, and the tool actions come back', async () => {
      const t = await queuedTurn(2);
      await claim(t.chatId);
      const replanService = new ConversationService({ repository: conversations, jobs: messages, judge: async () => 'unavailable', resolveAdmission: async () => null,
        activeBinding: async () => null, loadTurnMessages: async (_account, ids) => ids.map((id) => ({ messageId: id, senderId: 'person', kind: 'text', text: `text of ${id}`, attachmentName: null })),
        onJobQueued: () => undefined, log: () => undefined, timing: { quietMinMs: 600_000, quietMaxMs: 600_000, maxWaitMs: 600_000 } });
      try {
        const replanPort = createConversationTurnsPort({ ...deps(), service: replanService });
        const first = (await replanPort.startGeneration(turn(t.jobId, t)))!;
        // The Interrupt Controller transaction: the new message is in the Turn, the generation is replanned, the Session is INTERRUPTING.
        const redirect = await addPending(t.chatId, 'redirect');
        await conversations.withSessionLock(t.sessionId, async (client) => {
          await client.query("UPDATE conversation_messages SET state = 'in_turn', turn_id = $2 WHERE message_id = $1", [redirect, t.turnId]);
          await endGeneration(client, first.id, 'replanned', null);
          await conversations.setState(client, t.sessionId, 'interrupting');
        });
        await pool.query(
          `INSERT INTO mcp_agent_audit (principal_id, initiator, action, tool_name, disposition, result_count, job_id)
           VALUES ('principal', 'internal_agent', 'TOOL_CALLED', 'list_targets', 'ALLOWED', 3, $1)`, [t.jobId]);
        await pool.query(
          `INSERT INTO mcp_agent_audit (principal_id, initiator, action, tool_name, disposition, result_count, job_id)
           VALUES ('principal', 'internal_agent', 'TOOL_CALLED', 'query_target_messages', 'SCOPE_DENIED', NULL, $1)`, [t.jobId]);
        const next = (await replanPort.replanGeneration(turn(t.jobId, t)))!;
        expect(next.generation.id).not.toBe(first.id);
        expect(await generationRow(first.id)).toMatchObject({ status: 'replanned' });
        expect(await generationRow(next.generation.id)).toMatchObject({ status: 'active', base_version: Number((await messageRow(redirect)).version) });
        expect(await session(t.sessionId)).toMatchObject({ state: 'processing', active_job_id: t.jobId, active_turn_id: t.turnId });
        for (const id of [...t.messageIds, redirect]) expect(next.turnText).toContain(`text of ${id}`);
        expect((await pool.query('SELECT prompt FROM agent_jobs WHERE job_id = $1', [t.jobId])).rows[0].prompt).toBe(next.turnText);
        // Only the allowed call is listed; no argument or result text.
        expect(next.toolActions).toEqual(['list_targets (3 results)']);
        // The Session is not interrupting any more: a second call starts nothing.
        expect(await replanPort.replanGeneration(turn(t.jobId, t))).toBeNull();
      } finally { replanService.dispose(); }
    });

    it('steerNotEchoed: the verdict is queue and the messages stay pending (the next Turn)', async () => {
      const t = await queuedTurn(1);
      await claim(t.chatId);
      const late = await addPending(t.chatId, 'late');
      await port().steerNotEchoed(turn(t.jobId, t), [late]);
      expect(await messageRow(late)).toMatchObject({ state: 'pending', turn_id: null, mid_turn_verdict: 'queue' });
    });
  });

  it('the claim of a job whose Turn is not the active Turn leaves the Session as it is', async () => {
    const t = await queuedTurn();
    await conversations.withSessionLock(t.sessionId, (client) => conversations.setState(client, t.sessionId, 'idle', null));
    const claimed = await claim(t.chatId);
    expect(claimed.jobId).toBe(t.jobId);
    expect(await session(t.sessionId)).toMatchObject({ state: 'idle', active_job_id: null });
    expect(await events(t.sessionId)).not.toContain('RESPONSE_STARTED');
  });

  it('ended writes the event and ends the Turn in one locked step; a cancelled job writes RESPONSE_CANCELLED', async () => {
    const t = await queuedTurn();
    await claim(t.chatId);
    await finish(t.jobId, 'completed');
    await port().ended({ ...turn(t.jobId, t), status: 'completed' });
    expect(await events(t.sessionId)).toContain('RESPONSE_COMPLETED');
    expect(await session(t.sessionId)).toMatchObject({ state: 'idle', active_job_id: null, active_turn_id: null });
    const c = await queuedTurn();
    await claim(c.chatId);
    await finish(c.jobId, 'cancelled');
    await port().ended({ ...turn(c.jobId, c), status: 'cancelled' });
    expect(await events(c.sessionId)).toContain('RESPONSE_CANCELLED');
  });

  it('onTurnEnded runs once after the commit, from ended and from the settle step, with the final status; a throwing hook changes nothing', async () => {
    const seen: EndedTurn[] = [];
    const logs: string[] = [];
    const hooked: ConversationRuntimePortDeps = { ...deps(), onTurnEnded: (ended) => { seen.push(ended); }, log: (line) => { logs.push(line); } };
    const t = await queuedTurn();
    await claim(t.chatId);
    await finish(t.jobId, 'completed');
    await createConversationTurnsPort(hooked).ended({ ...turn(t.jobId, t), status: 'completed' });
    // The second call finds the Turn already ended: no second hook call.
    await createConversationTurnsPort(hooked).ended({ ...turn(t.jobId, t), status: 'completed' });
    expect(seen).toEqual([{ sessionId: t.sessionId, turnId: t.turnId, jobId: t.jobId, accountId: ACCOUNT, chatId: t.chatId, status: 'completed' }]);
    // The settle step ends the Turn of a final job that no pump holds.
    const s = await queuedTurn();
    await claim(s.chatId);
    await finish(s.jobId, 'failed');
    await settleConversationTurns(hooked, { restart: false });
    expect(seen.filter((ended) => ended.jobId === s.jobId)).toEqual([{ sessionId: s.sessionId, turnId: s.turnId, jobId: s.jobId, accountId: ACCOUNT, chatId: s.chatId, status: 'failed' }]);
    expect(await session(s.sessionId)).toMatchObject({ state: 'idle', active_job_id: null });
    // A hook that throws is one log line; the Turn is ended.
    const f = await queuedTurn();
    await claim(f.chatId);
    await finish(f.jobId, 'cancelled');
    await createConversationTurnsPort({ ...hooked, onTurnEnded: () => { throw new Error('wake failed'); } }).ended({ ...turn(f.jobId, f), status: 'cancelled' });
    expect(await session(f.sessionId)).toMatchObject({ state: 'idle', active_job_id: null });
    expect(logs.some((line) => line.includes('onTurnEnded failed'))).toBe(true);
  });

  it('YIELD: a Turn that ends with the suspend request leaves the Session suspended (the settle step does the same)', async () => {
    const t = await queuedTurn();
    await claim(t.chatId);
    await pool.query('UPDATE conversation_sessions SET suspend_requested = true WHERE session_id = $1', [t.sessionId]);
    await finish(t.jobId, 'completed');
    await port().ended({ ...turn(t.jobId, t), status: 'completed' });
    expect(await session(t.sessionId)).toMatchObject({ state: 'suspended', active_job_id: null, active_turn_id: null });
    const s = await queuedTurn();
    await claim(s.chatId);
    await pool.query('UPDATE conversation_sessions SET suspend_requested = true WHERE session_id = $1', [s.sessionId]);
    await finish(s.jobId, 'failed');
    await settleConversationTurns(deps(), { restart: false });
    expect(await session(s.sessionId)).toMatchObject({ state: 'suspended' });
    expect((await pool.query('SELECT suspend_requested FROM conversation_sessions WHERE session_id = $1', [s.sessionId])).rows[0].suspend_requested).toBe(false);
  });

  it('the restart settle never ends the Turn of a job that a pump of this process holds', async () => {
    const t = await queuedTurn();
    await claim(t.chatId);
    // The job is final but its pump has not ended the Turn yet (the follow-up step may still queue a continuation).
    await finish(t.jobId, 'completed');
    await settleConversationTurns({ ...deps(), isJobActive: (jobId) => jobId === t.jobId }, { restart: true });
    expect(await session(t.sessionId)).toMatchObject({ state: 'processing', active_job_id: t.jobId });
    expect(await events(t.sessionId)).not.toContain('RESPONSE_COMPLETED');
    // Without a pump the same pass ends the Turn.
    await settleConversationTurns(deps(), { restart: true });
    expect(await session(t.sessionId)).toMatchObject({ state: 'idle', active_job_id: null });
  });

  it('a failed restart settle is retried by the gate and then ends the Turn of the interrupted job', async () => {
    const t = await queuedTurn();
    await claim(t.chatId);
    await finish(t.jobId, 'interrupted');
    await markRerun(t.jobId);
    const open = vi.spyOn(conversations, 'listOpenSessions').mockRejectedValueOnce(new Error('database down'));
    try {
      let opened = false;
      const gate = createRestartGate({
        steps: [{ name: 'settle', run: () => settleConversationTurns(deps(), { restart: true }) }],
        onOpen: () => { opened = true; }, isClosing: () => false, log: () => undefined,
        schedule: (run) => { setTimeout(run, 0); } });
      await gate.run();
      // The first pass failed: the Session still waits and the gate is closed.
      expect(gate.isOpen()).toBe(false);
      expect(await session(t.sessionId)).toMatchObject({ state: 'processing', active_job_id: t.jobId });
      await vi.waitFor(() => expect(opened).toBe(true), { timeout: 5_000 });
      expect(await session(t.sessionId)).toMatchObject({ state: 'idle', active_job_id: null });
      expect(await events(t.sessionId)).toContain('RESPONSE_COMPLETED');
    } finally { open.mockRestore(); }
  });

  it('the settle branch for a Session without an active job also reads the suspend request', async () => {
    const t = await queuedTurn();
    await claim(t.chatId);
    await conversations.withSessionLock(t.sessionId, (client) => conversations.setState(client, t.sessionId, 'processing', null));
    await pool.query('UPDATE conversation_sessions SET suspend_requested = true WHERE session_id = $1', [t.sessionId]);
    await settleConversationTurns(deps(), { restart: true });
    expect(await session(t.sessionId)).toMatchObject({ state: 'suspended', active_job_id: null, active_turn_id: null });
    expect((await pool.query('SELECT suspend_requested FROM conversation_sessions WHERE session_id = $1', [t.sessionId])).rows[0].suspend_requested).toBe(false);
  });

  it('a continuation keeps the turn_id and the Turn open; its end ends the Turn', async () => {
    const t = await queuedTurn();
    await claim(t.chatId);
    await finish(t.jobId, 'failed');
    const continuation = (await agents.enqueueContinuation({ originJobId: t.jobId, prompt: 'again' }))!;
    expect((await pool.query('SELECT turn_id FROM agent_jobs WHERE job_id = $1', [continuation.jobId])).rows[0]?.turn_id).toBe(t.turnId);
    await port().ended({ ...turn(t.jobId, t), status: 'failed' });
    expect(await session(t.sessionId)).toMatchObject({ state: 'processing', active_job_id: t.jobId });
    expect(await events(t.sessionId)).not.toContain('RESPONSE_COMPLETED');
    await claim(t.chatId);
    expect(await session(t.sessionId)).toMatchObject({ state: 'processing', active_job_id: continuation.jobId });
    await finish(continuation.jobId, 'completed');
    await port().ended({ ...turn(continuation.jobId, t), status: 'completed' });
    expect(await session(t.sessionId)).toMatchObject({ state: 'idle', active_job_id: null });
  });

  it('keeps the Turn open while a pending failover row waits and ends it when the row is exhausted or expired', async () => {
    const t = await queuedTurn();
    await claim(t.chatId);
    await finish(t.jobId, 'failed');
    const row = (await pending.recordFailure({ originJobId: t.jobId, lineageKey: JSON.stringify(['line', 'direct', t.chatId]), userText: 'x', provider: 'claude',
      sourceId: null, hadToolActivity: false, hadEffectiveOutput: false, error: 'quota' })) as { pendingId: string };
    await port().ended({ ...turn(t.jobId, t), status: 'failed' });
    expect(await session(t.sessionId)).toMatchObject({ state: 'processing' });
    // The row expires: the Turn ends (here through the settle step that the app runs now and then).
    await pool.query("UPDATE agent_pending_turns SET updated_at = now() - ($2::double precision * interval '1 millisecond') WHERE pending_id = $1", [row.pendingId, FAILOVER_WAIT_WINDOW_MS + 1000]);
    expect(await settleConversationTurns(deps(), { restart: false })).toBeGreaterThan(0);
    expect(await session(t.sessionId)).toMatchObject({ state: 'idle' });
    const e = await queuedTurn();
    await claim(e.chatId);
    await finish(e.jobId, 'failed');
    const exhausted = (await pending.recordFailure({ originJobId: e.jobId, lineageKey: JSON.stringify(['line', 'direct', e.chatId]), userText: 'x', provider: 'claude',
      sourceId: null, hadToolActivity: false, hadEffectiveOutput: false, error: 'quota' })) as { pendingId: string };
    await pending.markExhausted(exhausted.pendingId);
    await port().ended({ ...turn(e.jobId, e), status: 'failed' });
    expect(await session(e.sessionId)).toMatchObject({ state: 'idle' });
  });

  it('keeps the Turn open after a rate-limit failure while the retry timer may fire (failover on), and not with failover off', async () => {
    const t = await queuedTurn();
    await claim(t.chatId);
    await agents.appendEvent(t.jobId, { type: 'failed', code: 'PROVIDER_RATE_LIMITED', message: 'limit', retryable: true });
    await finish(t.jobId, 'failed');
    failoverOn = false;
    const off = await queuedTurn();
    await claim(off.chatId);
    await agents.appendEvent(off.jobId, { type: 'failed', code: 'PROVIDER_RATE_LIMITED', message: 'limit', retryable: true });
    await finish(off.jobId, 'failed');
    await port().ended({ ...turn(off.jobId, off), status: 'failed' });
    expect(await session(off.sessionId)).toMatchObject({ state: 'idle' });
    failoverOn = true;
    await port().ended({ ...turn(t.jobId, t), status: 'failed' });
    expect(await session(t.sessionId)).toMatchObject({ state: 'processing' });
    // The timer fires later and makes the continuation: the Turn is still the active Turn and the continuation takes the Session over.
    const continuation = (await agents.enqueueContinuation({ originJobId: t.jobId, prompt: 'retry' }))!;
    await claim(t.chatId);
    expect(await session(t.sessionId)).toMatchObject({ state: 'processing', active_job_id: continuation.jobId });
    failoverOn = false;
  });

  it('changes no Session state for a job whose Turn is no longer active', async () => {
    const t = await queuedTurn();
    await claim(t.chatId);
    await conversations.withSessionLock(t.sessionId, (client) => conversations.setState(client, t.sessionId, 'idle', null));
    await finish(t.jobId, 'completed');
    await port().claimed(turn(t.jobId, t));
    await port().ended({ ...turn(t.jobId, t), status: 'completed' });
    expect(await session(t.sessionId)).toMatchObject({ state: 'idle', active_job_id: null });
    expect(await events(t.sessionId)).not.toContain('RESPONSE_COMPLETED');
  });

  it('the periodic settle never ends the Turn of a job that a pump holds (the gap before the follow-up job is queued)', async () => {
    const t = await queuedTurn();
    await claim(t.chatId);
    await finish(t.jobId, 'completed');
    // The job is completed and its follow-up is not queued yet: no continuation exists. The pump still holds the job.
    const held = { ...deps(), isJobActive: (jobId: string) => jobId === t.jobId };
    await settleConversationTurns(held, { restart: false });
    expect(await session(t.sessionId)).toMatchObject({ state: 'processing', active_job_id: t.jobId });
    // The pump ends the job: now the settle may end the Turn when nobody ended it.
    expect(await settleConversationTurns({ ...deps(), isJobActive: () => false }, { restart: false })).toBeGreaterThan(0);
    expect(await session(t.sessionId)).toMatchObject({ state: 'idle' });
  });

  it('the settle reads the active job again under the lock: a continuation that took the Session in between is never replaced by the older job', async () => {
    const t = await queuedTurn();
    await claim(t.chatId);
    await finish(t.jobId, 'failed');
    const b = (await agents.enqueueContinuation({ originJobId: t.jobId, prompt: 'again' }))!;
    // The pass lists the Session while A is active. Before the pass takes the lock, B is claimed and runs.
    const stale = Object.create(conversations) as ConversationRepository;
    stale.listOpenSessions = async (state) => {
      const list = await conversations.listOpenSessions(state);
      if (state === 'processing' && list.some((item) => item.sessionId === t.sessionId && item.activeJobId === t.jobId)) await claim(t.chatId);
      return list;
    };
    await settleConversationTurns({ ...deps(), repository: stale }, { restart: false });
    expect(await session(t.sessionId)).toMatchObject({ state: 'processing', active_job_id: b.jobId });
    expect(await events(t.sessionId)).not.toContain('RESPONSE_COMPLETED');
    // B completes and has a continuation C: the next pass follows the chain and keeps the Turn open.
    await finish(b.jobId, 'failed');
    const c = (await agents.enqueueContinuation({ originJobId: b.jobId, prompt: 'third' }))!;
    await settleConversationTurns(deps(), { restart: false });
    expect(await session(t.sessionId)).toMatchObject({ state: 'processing', active_job_id: b.jobId });
    expect(await events(t.sessionId)).not.toContain('RESPONSE_COMPLETED');
    // The pump of an older job (A) that ends late never ends the Turn and never makes A the active job again.
    await port().ended({ ...turn(t.jobId, t), status: 'failed' });
    expect(await session(t.sessionId)).toMatchObject({ state: 'processing', active_job_id: b.jobId });
    expect(c.jobId).not.toBe(b.jobId);
  });

  it('while the app runs an interrupted job keeps its Turn open; the restart ends it', async () => {
    const t = await queuedTurn();
    await claim(t.chatId);
    await finish(t.jobId, 'interrupted');
    await markRerun(t.jobId);
    await settleConversationTurns(deps(), { restart: false });
    expect(await session(t.sessionId)).toMatchObject({ state: 'processing', active_job_id: t.jobId });
    await settleConversationTurns(deps(), { restart: true });
    expect(await session(t.sessionId)).toMatchObject({ state: 'idle' });
  });

  describe('restart rerun of an interrupted Turn job', () => {
    const rerunsOf = async (jobId: string) => (await pool.query('SELECT status, turn_id, restart_rerun_count FROM agent_jobs WHERE job_id = $1', [jobId])).rows[0] as
      { status: string; turn_id: string; restart_rerun_count: number };
    const interrupted = async () => { const t = await queuedTurn(); await claim(t.chatId); await finish(t.jobId, 'interrupted'); return t; };

    it('a rerunnable job goes back to queued with the same job id and turn_id, and the Session is QUEUED', async () => {
      const t = await interrupted();
      await settleConversationTurns(deps(), { restart: true });
      expect(await rerunsOf(t.jobId)).toEqual({ status: 'queued', turn_id: t.turnId, restart_rerun_count: 1 });
      expect(await session(t.sessionId)).toMatchObject({ state: 'queued', active_job_id: t.jobId, active_turn_id: t.turnId });
      // The queued job is claimed as usual.
      expect((await claim(t.chatId)).jobId).toBe(t.jobId);
      expect(await session(t.sessionId)).toMatchObject({ state: 'processing', active_job_id: t.jobId });
    });

    it('a job with a send attempt does not rerun: one restart continuation job keeps the Turn (QUEUED), with the sent segments and completed tools listed', async () => {
      const t = await interrupted();
      const items = new ConversationReplyItemsRepository(pool);
      const [item] = await items.replacePlan({ jobId: t.jobId, accountId: ACCOUNT, chatId: t.chatId, texts: ['one'] });
      await items.markSendTried(item!.itemId);
      await agents.appendEvent(t.jobId, { type: 'interim_text', text: 'segment one' });
      await agents.appendEvent(t.jobId, { type: 'tool_started', toolName: 'Bash', toolUseId: 'tool-1' });
      await agents.appendEvent(t.jobId, { type: 'tool_completed', toolUseId: 'tool-1', summary: 'listed files' });
      await agents.appendEvent(t.jobId, { type: 'tool_started', toolName: 'Read', toolUseId: 'tool-2' });
      await settleConversationTurns(deps(), { restart: true });
      expect((await rerunsOf(t.jobId)).status).toBe('interrupted');
      const continuation = (await continuationOf(t.jobId))!;
      expect(continuation).toMatchObject({ status: 'queued', turn_id: t.turnId });
      expect(continuation.prompt.split('\n')[0]).toBe(RESTART_CONTINUATION_LINE);
      expect(continuation.prompt).toContain('1. segment one');
      expect(continuation.prompt).toContain('1. Bash: listed files');
      expect(continuation.prompt).not.toContain('Read');
      expect(await session(t.sessionId)).toMatchObject({ state: 'queued', active_job_id: continuation.job_id, active_turn_id: t.turnId });
      // A second restart pass queues no second continuation.
      await settleConversationTurns(deps(), { restart: true });
      expect((await pool.query('SELECT 1 FROM agent_jobs WHERE retry_of_job_id = $1', [t.jobId])).rowCount).toBe(1);
      // The continuation job is interrupted too and was rerun already: it is a restart continuation itself, so it gets none and the Turn ends.
      expect((await claim(t.chatId)).jobId).toBe(continuation.job_id);
      await finish(continuation.job_id, 'interrupted');
      await markRerun(continuation.job_id);
      await settleConversationTurns(deps(), { restart: true });
      expect(await continuationOf(continuation.job_id)).toBeUndefined();
      expect(await session(t.sessionId)).toMatchObject({ state: 'idle', active_job_id: null });
    });

    it('a job whose interim send was tried (the marker is set before the send) does not rerun, also when no interim_text event was stored', async () => {
      const t = await interrupted();
      await agents.markJobSendTried(t.jobId);
      await settleConversationTurns(deps(), { restart: true });
      expect((await rerunsOf(t.jobId)).status).toBe('interrupted');
      expect(await continuationOf(t.jobId)).toMatchObject({ status: 'queued' });
    });

    it('a job with an ALLOWED call of an outside-effect tool does not rerun; a read-only call does not block', async () => {
      const audit = (jobId: string, tool: string, disposition: string) => pool.query(
        `INSERT INTO mcp_agent_audit (principal_id, initiator, action, tool_name, disposition, job_id) VALUES ('internal:test', 'internal_agent', 'TOOL_CALLED', $2, $3, $1)`,
        [jobId, tool, disposition]);
      const effect = await interrupted();
      await audit(effect.jobId, 'save_memory', 'ALLOWED');
      const refused = await interrupted();
      await audit(refused.jobId, 'save_memory', 'PERMISSION_DENIED');
      const read = await interrupted();
      await audit(read.jobId, 'search_memory', 'ALLOWED');
      await settleConversationTurns(deps(), { restart: true });
      expect(await session(effect.sessionId)).toMatchObject({ state: 'queued', active_job_id: (await continuationOf(effect.jobId))!.job_id });
      expect((await rerunsOf(effect.jobId)).status).toBe('interrupted');
      expect((await rerunsOf(refused.jobId)).status).toBe('queued');
      expect((await rerunsOf(read.jobId)).status).toBe('queued');
    });

    it('a job whose newest generation is cancelled ends the Turn as cancelled and is not rerun; a replanned generation is rerun', async () => {
      const generationOf = async (t: { sessionId: string; turnId: string; jobId: string }, status: 'cancelled' | 'replanned') => {
        const client = await pool.connect();
        try {
          const id = await startGeneration(client, { sessionId: t.sessionId, jobId: t.jobId, turnId: t.turnId, baseVersion: 1 });
          await endGeneration(client, id, status, null);
        } finally { client.release(); }
      };
      const stopped = await interrupted();
      await generationOf(stopped, 'cancelled');
      const replanned = await interrupted();
      await generationOf(replanned, 'replanned');
      await settleConversationTurns(deps(), { restart: true });
      expect(await rerunsOf(stopped.jobId)).toMatchObject({ status: 'interrupted', restart_rerun_count: 0 });
      expect(await session(stopped.sessionId)).toMatchObject({ state: 'idle', active_job_id: null });
      expect(await events(stopped.sessionId)).toContain('RESPONSE_CANCELLED');
      expect((await rerunsOf(replanned.jobId)).status).toBe('queued');
    });

    it('a second interruption after a rerun is not rerun again: one restart continuation job keeps the Turn', async () => {
      const t = await interrupted();
      await settleConversationTurns(deps(), { restart: true });
      expect((await claim(t.chatId)).jobId).toBe(t.jobId);
      await finish(t.jobId, 'interrupted');
      await settleConversationTurns(deps(), { restart: true });
      expect(await rerunsOf(t.jobId)).toMatchObject({ status: 'interrupted', restart_rerun_count: 1 });
      expect(await session(t.sessionId)).toMatchObject({ state: 'queued', active_job_id: (await continuationOf(t.jobId))!.job_id });
    });
  });

  it('restart: an interrupted job that is not run again ends the Turn; a job that was queued again or has a queued continuation keeps it', async () => {
    const gone = await queuedTurn();
    await claim(gone.chatId);
    await finish(gone.jobId, 'interrupted');
    await markRerun(gone.jobId);
    const requeued = await queuedTurn();
    await claim(requeued.chatId);
    await pool.query("UPDATE agent_jobs SET status = 'queued', started_at = NULL, completed_at = NULL WHERE job_id = $1", [requeued.jobId]);
    const child = await queuedTurn();
    await claim(child.chatId);
    await finish(child.jobId, 'interrupted');
    const continuation = (await agents.enqueueContinuation({ originJobId: child.jobId, prompt: 'rerun' }))!;
    await settleConversationTurns(deps(), { restart: true });
    expect(await session(gone.sessionId)).toMatchObject({ state: 'idle', active_job_id: null });
    expect(await session(requeued.sessionId)).toMatchObject({ state: 'queued', active_job_id: requeued.jobId });
    expect(await session(child.sessionId)).toMatchObject({ state: 'queued', active_job_id: continuation.jobId, active_turn_id: child.turnId });
  });
});
