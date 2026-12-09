import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { AccountRepository, AgentMemoryRepository, AgentRepository, ConversationRepository, MessageRepository, memoryPrincipalId } from '@line-agent/database';
import { createTestDatabase } from '../../../../../../packages/database/src/test-database.js';
import { ConversationService } from './conversation-service.js';
import { SessionDistillService } from './session-distill.js';
import { DISTILL_CARD_LINE } from './distill-prompt.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const ACCOUNT = 'distill-account';
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

database('Session distill (real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let conversations: ConversationRepository;
  let messages: MessageRepository;
  let agents: AgentRepository;
  let memories: AgentMemoryRepository;
  let sequence = 0;
  let clock = Date.parse('2026-11-01T00:00:00Z');
  let kicks = 0;
  let prepareFails = false;
  const audits: string[] = [];
  const logs: string[] = [];
  const services: ConversationService[] = [];

  const distiller = () => new SessionDistillService({
    pool, provider: async () => { if (prepareFails) throw new Error('no provider'); return 'claude'; }, workspace: { current: async () => 'C:\\workspace' },
    kick: () => { kicks += 1; }, audit: (line) => { audits.push(line); }, log: (line) => { logs.push(line); } });

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    conversations = new ConversationRepository(pool);
    messages = new MessageRepository(pool);
    agents = new AgentRepository(pool);
    memories = new AgentMemoryRepository(pool);
    const accounts = new AccountRepository(pool);
    await accounts.ensureAccount(ACCOUNT);
    await pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = $1", [ACCOUNT]);
    // The reset of `/new` needs the authority of the account (ACTIVE_CONTROL and the control epoch of the command route).
    await accounts.activateControl(ACCOUNT, (await accounts.getControlState()).controlEpoch);
  });
  afterAll(async () => { for (const created of services) created.dispose(); await close?.(); });

  async function chat(): Promise<string> {
    const chatId = `mid-d-${(sequence += 1)}`;
    await pool.query("INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ($1, 'direct', $2) ON CONFLICT DO NOTHING", [ACCOUNT, chatId]);
    return chatId;
  }

  /** One completed Turn of the chat: the texts of the person and the reply of its job. */
  async function turn(chatId: string, texts: string[], reply: string | null, generation = 1, status = 'completed'): Promise<string> {
    const at = new Date((clock += 1000));
    const sessionId = (await conversations.getOrCreateActiveSession({ accountId: ACCOUNT, chatId })).sessionId;
    const turnId = (await pool.query<{ turn_id: string }>('INSERT INTO conversation_turns (session_id, created_at) VALUES ($1, $2) RETURNING turn_id', [sessionId, at])).rows[0]!.turn_id;
    let first = '';
    for (const [index, text] of texts.entries()) {
      const messageId = `${turnId}-m${index}`;
      first ||= messageId;
      await pool.query(
        `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, text_content, ingestion_source, occurred_at, raw)
         VALUES ($1, $2, $2, $3, 'direct', $3, 'text', $4, 'live', $5, '{}')`, [ACCOUNT, messageId, chatId, text, at]);
      await pool.query(
        `INSERT INTO conversation_messages (session_id, message_id, account_id, chat_id, kind, occurred_at, version, state, turn_id)
         VALUES ($1, $2, $3, $4, 'text', $5, $6, 'in_turn', $7)`, [sessionId, messageId, ACCOUNT, chatId, new Date(at.getTime() + index), index + 1, turnId]);
    }
    const jobId = randomUUID();
    await pool.query(
      `INSERT INTO agent_jobs (job_id, account_id, chat_type, chat_id, provider, source_type, source_message_id, prompt, workspace_path, generation, creation_epoch, status, turn_id)
       VALUES ($1, $2, 'direct', $3, 'claude', 'line', $4, 'x', 'C:\\w', $5, 1, $7, $6)`, [jobId, ACCOUNT, chatId, first, generation, turnId, status]);
    if (reply !== null) await pool.query('INSERT INTO agent_outputs (job_id, final_text) VALUES ($1, $2)', [jobId, reply]);
    return turnId;
  }
  /** The job of a Turn (the helper makes one job for each Turn). */
  const jobOfTurn = async (turnId: string): Promise<string> => (await pool.query<{ job_id: string }>('SELECT job_id FROM agent_jobs WHERE turn_id = $1', [turnId])).rows[0]!.job_id;

  const runsOf = async (chatId: string) => (await pool.query<{ job_id: string; principal_id: string; prompt: string; source_type: string; account_id: string | null; created_at: Date }>(
    `SELECT r.job_id, r.principal_id, j.prompt, j.source_type, j.account_id, j.created_at FROM conversation_distill_runs r JOIN agent_jobs j ON j.job_id = r.job_id
      WHERE r.principal_id = $1 ORDER BY j.created_at, j.job_id`, [memoryPrincipalId(ACCOUNT, chatId)])).rows;
  const generation = async (chatId: string): Promise<number> => (await pool.query(
    "SELECT generation FROM agent_sessions WHERE chat_type = 'direct' AND chat_id = $1 AND provider = 'claude' AND source_type = 'line'", [chatId])).rows[0]?.generation ?? 0;
  const target = (chatId: string, generationNumber = 1) => ({ kind: 'chat' as const, chatId, provider: 'claude' as const, generation: generationNumber });

  describe('distill of the Turns that were not distilled yet (reap, /new)', () => {
    it('queues one background run for the new Turns; a second distill finds nothing; a later Turn gives a run with only that Turn', async () => {
      const service = distiller();
      const chatId = await chat();
      await turn(chatId, ['I live in Kaohsiung', 'I like black tea'], 'Noted, Kaohsiung and tea.');
      await turn(chatId, ['I work on Fridays'], 'Understood.');
      kicks = 0;
      expect(await service.distill(target(chatId))).toBe('queued');
      expect(kicks).toBe(1);
      const [run] = await runsOf(chatId);
      // A schedule-queue job without a LINE account or chat: no reply and no reaction can belong to it. It has no MCP tool (AgentService).
      expect(run).toMatchObject({ source_type: 'schedule', account_id: null, principal_id: memoryPrincipalId(ACCOUNT, chatId) });
      expect(run!.prompt.split('\n')[0]).toBe(DISTILL_CARD_LINE);
      expect(run!.prompt).toContain('USER: I live in Kaohsiung\nI like black tea');
      expect(run!.prompt).toContain('ASSISTANT: Noted, Kaohsiung and tea.');
      expect(run!.prompt).toContain('USER: I work on Fridays');
      expect(run!.prompt).toContain('耐久事實');
      expect(await service.distill(target(chatId))).toBe('nothing');
      expect(await runsOf(chatId)).toHaveLength(1);
      await turn(chatId, ['I moved to Tainan'], 'Got it.');
      expect(await service.distill(target(chatId))).toBe('queued');
      const runs = await runsOf(chatId);
      expect(runs).toHaveLength(2);
      expect(runs[1]!.prompt).toContain('USER: I moved to Tainan');
      expect(runs[1]!.prompt).not.toContain('Kaohsiung');
      expect(runs[1]!.prompt).not.toContain('Fridays');
    });

    it('makes no run for Turns without text, and the Turns are not read again', async () => {
      const service = distiller();
      const chatId = await chat();
      await turn(chatId, ['   '], '');
      expect(await service.distill(target(chatId))).toBe('nothing');
      expect(await runsOf(chatId)).toHaveLength(0);
      await turn(chatId, ['real text'], 'real reply');
      expect(await service.distill(target(chatId))).toBe('queued');
      expect((await runsOf(chatId))[0]!.prompt).not.toContain('   ');
    });

    it('leaves the Turns undistilled when the run cannot be prepared, and distills them at the next reap', async () => {
      const service = distiller();
      const chatId = await chat();
      await turn(chatId, ['keep this'], 'ok');
      prepareFails = true;
      try { expect(await service.distill(target(chatId))).toBe('skipped'); } finally { prepareFails = false; }
      expect(await runsOf(chatId)).toHaveLength(0);
      expect(await service.distill(target(chatId))).toBe('queued');
    });

    it('does not distill the Turns of another generation', async () => {
      const service = distiller();
      const chatId = await chat();
      await turn(chatId, ['old session'], 'old', 0);
      expect(await service.distill(target(chatId, 1))).toBe('nothing');
      expect(await service.distill(target(chatId, 0))).toBe('queued');
    });
  });

  describe('the end of a distill run: the app saves the facts', () => {
    async function queuedRun(chatId: string): Promise<string> {
      await turn(chatId, [`fact source ${sequence}`], 'reply');
      await distiller().distill(target(chatId));
      return (await runsOf(chatId)).at(-1)!.job_id;
    }

    it('saves the parsed facts with source session-distill, trust 0.5, the tags, the principal and the scope of the run; the duplicate check works', async () => {
      const service = distiller();
      const chatId = await chat();
      const jobId = await queuedRun(chatId);
      const output = '- 使用者住在高雄 #住所 #residence\n2. 使用者偏好黑咖啡 #偏好 #preference\n耐久事實：\n使用者住在高雄 #other';
      await service.handleEvent(jobId, { type: 'completed', finalText: output });
      const stored = await memories.list({ principalId: memoryPrincipalId(ACCOUNT, chatId) });
      expect(stored.map((memory) => memory.text).sort()).toEqual(['使用者住在高雄', '使用者偏好黑咖啡']);
      expect(stored.every((memory) => memory.source === 'session-distill' && memory.trustScore === 0.5 && memory.scope === 'general')).toBe(true);
      expect(stored.find((memory) => memory.text === '使用者住在高雄')!.tags).toEqual(['住所', 'residence']);
      // The same facts in a later run are duplicates: nothing new is saved.
      const second = await queuedRun(chatId);
      await service.handleEvent(second, { type: 'completed', finalText: '使用者住在高雄 #住所\n使用者偏好黑咖啡' });
      expect(await memories.list({ principalId: memoryPrincipalId(ACCOUNT, chatId) })).toHaveLength(2);
    });

    it('drain waits for a save in progress; after drain no new run end starts', async () => {
      let release: () => void = () => undefined;
      let embedCalls = 0;
      const embedder = { model: 'test-model', embed: () => { embedCalls += 1; return new Promise<null>((resolve) => { release = () => resolve(null); }); } };
      const service = new SessionDistillService({
        pool, embedder, provider: async () => 'claude', workspace: { current: async () => 'C:\\workspace' },
        kick: () => { kicks += 1; }, audit: (line) => { audits.push(line); }, log: (line) => { logs.push(line); } });
      const chatId = await chat();
      await turn(chatId, [`drain source ${sequence}`], 'reply');
      await service.distill(target(chatId));
      const jobId = (await runsOf(chatId)).at(-1)!.job_id;
      const handled = service.handleEvent(jobId, { type: 'completed', finalText: 'drain fact one' });
      while (embedCalls === 0) await sleep(10);
      let drained = false;
      const draining = service.drain().then(() => { drained = true; });
      await sleep(50);
      expect(drained).toBe(false);
      release();
      await handled;
      await draining;
      expect(drained).toBe(true);
      expect((await memories.list({ principalId: memoryPrincipalId(ACCOUNT, chatId) })).map((memory) => memory.text)).toEqual(['drain fact one']);
      // After drain: a new run end saves nothing and logs.
      await turn(chatId, [`drain source ${sequence}`], 'reply');
      await service.distill(target(chatId));
      const second = (await runsOf(chatId)).at(-1)!.job_id;
      await service.handleEvent(second, { type: 'completed', finalText: 'drain fact two' });
      expect((await memories.list({ principalId: memoryPrincipalId(ACCOUNT, chatId) })).map((memory) => memory.text)).toEqual(['drain fact one']);
    });

    it('saves at most 12 facts from a long output', async () => {
      const service = distiller();
      const chatId = await chat();
      const jobId = await queuedRun(chatId);
      // Facts that share no bigram, so the duplicate check of the save keeps every one of them.
      const output = Array.from({ length: 30 }, (_, index) => `- ${Array.from({ length: 6 }, (_, step) => String.fromCharCode(0x4e00 + index * 50 + step * 7)).join('')}`).join('\n');
      await service.handleEvent(jobId, { type: 'completed', finalText: output });
      expect(await memories.list({ principalId: memoryPrincipalId(ACCOUNT, chatId) })).toHaveLength(12);
    });

    it('handles the end of a run once: a second event saves nothing', async () => {
      const service = distiller();
      const chatId = await chat();
      const jobId = await queuedRun(chatId);
      await service.handleEvent(jobId, { type: 'completed', finalText: 'first run fact one\nfirst run fact two' });
      await service.handleEvent(jobId, { type: 'completed', finalText: 'another fact that must not be saved' });
      expect(await memories.list({ principalId: memoryPrincipalId(ACCOUNT, chatId) })).toHaveLength(2);
    });

    it('a failed or cancelled run is audited once and never retried: no second run, nothing saved', async () => {
      const service = distiller();
      for (const event of [{ type: 'failed' as const, code: 'TIMEOUT', message: 'timeout', retryable: true }, { type: 'cancelled' as const }]) {
        const chatId = await chat();
        const jobId = await queuedRun(chatId);
        audits.length = 0;
        await service.handleEvent(jobId, event);
        await service.handleEvent(jobId, event);
        expect(audits).toEqual([`distill_failed:${event.type === 'failed' ? 'TIMEOUT' : 'cancelled'}`]);
        expect(await memories.list({ principalId: memoryPrincipalId(ACCOUNT, chatId) })).toHaveLength(0);
        // The Turns stay marked: a new distill finds nothing and makes no run.
        expect(await service.distill(target(chatId))).toBe('nothing');
        expect(await runsOf(chatId)).toHaveLength(1);
      }
    });

    it('an output with no fact saves nothing, and an event of another job changes nothing', async () => {
      const service = distiller();
      const chatId = await chat();
      const jobId = await queuedRun(chatId);
      audits.length = 0;
      await service.handleEvent(jobId, { type: 'completed', finalText: '(none)' });
      await service.handleEvent(randomUUID(), { type: 'completed', finalText: 'a fact of nobody' });
      await service.handleEvent(jobId, { type: 'text_delta', text: 'x' });
      expect(await memories.list({ principalId: memoryPrincipalId(ACCOUNT, chatId) })).toHaveLength(0);
      // (none) and an empty output are valid answers: no audit.
      expect(audits).toEqual([]);
    });

    it('an output that is not empty, not (none) and gives 0 facts is audited as a parse failure and not retried', async () => {
      const service = distiller();
      for (const output of ['。。。\n---', '(none)', '   ']) {
        const chatId = await chat();
        const jobId = await queuedRun(chatId);
        audits.length = 0;
        await service.handleEvent(jobId, { type: 'completed', finalText: output });
        expect(audits).toEqual(output === '。。。\n---' ? ['distill_failed:unparsed'] : []);
        expect(await runsOf(chatId)).toHaveLength(1);
      }
    });
  });

  describe('/new: close and generation + 1, then the reset, then the distill of the old generation', () => {
    function makeService(options: { distillFails?: boolean; bumpFails?: boolean } = {}): ConversationService {
      const distill = distiller();
      const created = new ConversationService({
        repository: conversations, jobs: messages, judge: async () => 'unavailable', resolveAdmission: async () => null, activeBinding: async () => null,
        loadTurnMessages: async () => [], onJobQueued: () => undefined, log: (line) => { logs.push(line); },
        timing: { quietMinMs: 600_000, quietMaxMs: 600_000, maxWaitMs: 600_000 },
        distillRetired: async (key, retired) => {
          if (options.distillFails) throw new Error('distill failed');
          for (const provider of ['claude', 'codex'] as const) {
            const old = retired[provider];
            if (old !== undefined) await distill.distill({ kind: 'chat', chatId: key.chatId, provider, generation: old });
          }
        },
        // The jobs of the chat are cancelled in the application transaction of the command (with the Session close and the generation).
        cancelJobs: async (client, key) => (await agents.cancelConversationJobs({ accountId: key.accountId, chatType: 'direct', chatId: key.chatId }, client)).map((item) => item.jobId),
        bumpGeneration: async (client, key, commandMessageId) => {
          if (options.bumpFails) throw new Error('bump failed');
          return agents.bumpConversationGeneration(client, key, commandMessageId);
        } });
      services.push(created);
      return created;
    }
    const sessionRow = async (chatId: string) => (await pool.query('SELECT session_id, state, closed_at FROM conversation_sessions WHERE account_id = $1 AND chat_id = $2 ORDER BY created_at DESC', [ACCOUNT, chatId])).rows[0];
    const statusOf = async (jobId: string) => (await pool.query('SELECT status FROM agent_jobs WHERE job_id = $1', [jobId])).rows[0].status as string;

    /** The command message of `/new` with its route (the route is what the reset reads), as the ingest path makes them. */
    async function command(chatId: string): Promise<string> {
      const messageId = `cmd-${(sequence += 1)}`;
      await pool.query(
        `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, text_content, ingestion_source, occurred_at, raw)
         VALUES ($1, $2, $2, $3, 'direct', $3, 'text', '/new', 'live', now(), '{}')`, [ACCOUNT, messageId, chatId]);
      await pool.query("INSERT INTO message_routes (account_id, message_id, action, creation_epoch) VALUES ($1, $2, 'new', (SELECT control_epoch FROM account_control))", [ACCOUNT, messageId]);
      return messageId;
    }
    /** The command handler of LineService, in its order: close, reset (the Agent service), distill of the old generation. */
    async function runNew(service: ConversationService, chatId: string, afterClose?: () => Promise<void>) {
      const messageId = await command(chatId);
      const closed = await service.close({ accountId: ACCOUNT, chatId }, messageId);
      await afterClose?.();
      const reset = await agents.resetConversationForMessage({ accountId: ACCOUNT, chatType: 'direct', chatId }, messageId);
      if (closed) await service.distillRetired(closed);
      return { closed, reset, messageId };
    }

    it('closes the Session with one generation increment, then distills the Turns of the old generation', async () => {
      const service = makeService();
      const chatId = await chat();
      await turn(chatId, ['I prefer short answers'], 'Will do.', 0);
      expect(await generation(chatId)).toBe(0);
      const { closed } = await runNew(service, chatId);
      expect(closed).toEqual({ key: { accountId: ACCOUNT, chatId }, retired: { claude: 0, codex: 0, agy: 0 } });
      expect((await sessionRow(chatId)).closed_at).not.toBeNull();
      const runs = await runsOf(chatId);
      expect(runs).toHaveLength(1);
      expect(runs[0]!.prompt).toContain('USER: I prefer short answers');
      expect(await generation(chatId)).toBe(1);
    });

    it('one /new is one generation increment: the close marks the route, the reset does not raise the generation again and can run twice', async () => {
      const service = makeService();
      const chatId = await chat();
      await turn(chatId, ['one increment please'], 'ok', 0);
      const { reset, messageId } = await runNew(service, chatId);
      expect(reset.result).toBe('already_applied');
      expect(await generation(chatId)).toBe(1);
      expect((await pool.query('SELECT generation_applied_at FROM message_routes WHERE account_id = $1 AND message_id = $2', [ACCOUNT, messageId])).rows[0].generation_applied_at).not.toBeNull();
      // A retry of the command (the reply failed) changes nothing.
      expect((await agents.resetConversationForMessage({ accountId: ACCOUNT, chatType: 'direct', chatId }, messageId)).result).toBe('already_applied');
      expect(await service.close({ accountId: ACCOUNT, chatId }, messageId)).toBeNull();
      expect(await generation(chatId)).toBe(1);
    });

    it('the reset cancels the queued and running jobs of the old generation and never a job of the new Session', async () => {
      const service = makeService();
      const chatId = await chat();
      const oldRunning = await jobOfTurn(await turn(chatId, ['old running'], null, 0, 'running'));
      const oldQueued = await jobOfTurn(await turn(chatId, ['old queued'], null, 0, 'queued'));
      const messageId = await command(chatId);
      await service.close({ accountId: ACCOUNT, chatId }, messageId);
      // A message after the close opens a new Session: its job has the new generation (1).
      const fresh = await jobOfTurn(await turn(chatId, ['new session'], null, 1, 'queued'));
      const reset = await agents.resetConversationForMessage({ accountId: ACCOUNT, chatType: 'direct', chatId }, messageId);
      // The close cancelled the old jobs in its transaction and recorded them; the reset only returns the record, for the physical stop.
      expect(reset).toMatchObject({ result: 'already_applied', recorded: true });
      expect(reset.cancelledJobIds.sort()).toEqual([oldRunning, oldQueued].sort());
      expect(await statusOf(oldRunning)).toBe('cancelled');
      expect(await statusOf(oldQueued)).toBe('cancelled');
      expect(await statusOf(fresh)).toBe('queued');
      // A second reset (a retry) returns the same record, cancels nothing in the database, and the job of the new Session stays.
      expect((await agents.resetConversationForMessage({ accountId: ACCOUNT, chatType: 'direct', chatId }, messageId)).cancelledJobIds.sort()).toEqual([oldRunning, oldQueued].sort());
      expect(await statusOf(fresh)).toBe('queued');
    });

    it('a job that completes during the reset is distilled (old generation); a job that the reset cancelled is not', async () => {
      const service = makeService();
      const chatId = await chat();
      await turn(chatId, ['finished before the command'], 'done early', 0);
      const finishing = await turn(chatId, ['finishes during the reset'], null, 0, 'running');
      const killed = await turn(chatId, ['killed by the reset'], null, 0, 'queued');
      await runNew(service, chatId, async () => {
        // After the close and before the reset: the running job completes; the queued one is still waiting and the reset cancels it.
        const jobId = await jobOfTurn(finishing);
        await pool.query("UPDATE agent_jobs SET status = 'completed' WHERE job_id = $1", [jobId]);
        await pool.query('INSERT INTO agent_outputs (job_id, final_text) VALUES ($1, $2)', [jobId, 'answer that came during the reset']);
      });
      const runs = await runsOf(chatId);
      expect(runs).toHaveLength(1);
      expect(runs[0]!.prompt).toContain('finished before the command');
      expect(runs[0]!.prompt).toContain('finishes during the reset');
      expect(runs[0]!.prompt).toContain('ASSISTANT: answer that came during the reset');
      expect(runs[0]!.prompt).not.toContain('killed by the reset');
      expect(await statusOf(await jobOfTurn(killed))).toBe('cancelled');
    });

    it('does not distill the Turns that a reap distilled already, and distills a Turn of another generation only for its own generation', async () => {
      const service = makeService();
      const chatId = await chat();
      await turn(chatId, ['already distilled by the reap'], 'ok', 0);
      await distiller().distill(target(chatId, 0));
      await turn(chatId, ['new after the reap'], 'ok', 0);
      await runNew(service, chatId);
      const runs = await runsOf(chatId);
      expect(runs).toHaveLength(2);
      expect(runs[1]!.prompt).toContain('new after the reap');
      expect(runs[1]!.prompt).not.toContain('already distilled by the reap');
    });

    it('a failed distill does not block the command', async () => {
      const service = makeService({ distillFails: true });
      const chatId = await chat();
      await turn(chatId, ['text'], 'reply', 0);
      const { closed } = await runNew(service, chatId);
      expect(closed).not.toBeNull();
      expect((await sessionRow(chatId)).closed_at).not.toBeNull();
    });

    it('the close is one unit: when the generation cannot be raised the Session stays open and the route is not marked', async () => {
      const service = makeService({ bumpFails: true });
      const chatId = await chat();
      await turn(chatId, ['text'], 'reply', 0);
      const messageId = await command(chatId);
      await expect(service.close({ accountId: ACCOUNT, chatId }, messageId)).rejects.toThrow('bump failed');
      expect((await sessionRow(chatId)).closed_at).toBeNull();
      expect(await generation(chatId)).toBe(0);
      expect((await pool.query('SELECT generation_applied_at FROM message_routes WHERE account_id = $1 AND message_id = $2', [ACCOUNT, messageId])).rows[0].generation_applied_at).toBeNull();
    });

    it('the reset of a route that nobody marked (no Session close) still raises the generation once and cancels the chat jobs', async () => {
      const chatId = await chat();
      const job = await jobOfTurn(await turn(chatId, ['no session service'], null, 0, 'queued'));
      const messageId = await command(chatId);
      const reset = await agents.resetConversationForMessage({ accountId: ACCOUNT, chatType: 'direct', chatId }, messageId);
      expect(reset.result).toBe('applied');
      expect(await generation(chatId)).toBe(1);
      expect(await statusOf(job)).toBe('cancelled');
      expect((await agents.resetConversationForMessage({ accountId: ACCOUNT, chatType: 'direct', chatId }, messageId)).result).toBe('already_applied');
      expect(await generation(chatId)).toBe(1);
    });
  });

  describe('lock order: queue advisory lock, Session row, provider session rows, job rows', () => {
    const queueLock = (chatId: string) => JSON.stringify([ACCOUNT, 'direct', chatId]);
    const closeService = () => {
      const created = new ConversationService({
        repository: conversations, jobs: messages, judge: async () => 'unavailable', resolveAdmission: async () => null, activeBinding: async () => null,
        loadTurnMessages: async () => [], onJobQueued: () => undefined, log: () => undefined,
        timing: { quietMinMs: 600_000, quietMaxMs: 600_000, maxWaitMs: 600_000 },
        bumpGeneration: (client, key) => agents.bumpConversationGeneration(client, key) });
      services.push(created);
      return created;
    };

    it('/new waits for the queue lock before it takes the Session row, so a claim that holds the queue lock and wants the Session row finishes', async () => {
      const service = closeService();
      const chatId = await chat();
      await turn(chatId, ['a chat that is claimed while it closes'], 'ok');
      const sessionId = (await conversations.getOrCreateActiveSession({ accountId: ACCOUNT, chatId })).sessionId;
      // This transaction does what claimNext does: queue lock first, then the Session row.
      const claim = await pool.connect();
      await claim.query('BEGIN');
      await claim.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [queueLock(chatId)]);
      const closing = service.close({ accountId: ACCOUNT, chatId });
      await sleep(400);
      // With the old order /new would hold the Session row now and wait for the queue lock: a deadlock, and PostgreSQL would abort one of the two.
      await claim.query('SELECT session_id FROM conversation_sessions WHERE session_id = $1 FOR UPDATE', [sessionId]);
      await claim.query('COMMIT');
      claim.release();
      await closing;
      expect((await pool.query('SELECT closed_at FROM conversation_sessions WHERE session_id = $1', [sessionId])).rows[0].closed_at).not.toBeNull();
    });

    it('/new and a real claimNext that overlap both finish, many times', async () => {
      const service = closeService();
      for (let round = 0; round < 6; round += 1) {
        const chatId = await chat();
        await turn(chatId, [`overlap round ${round}`], 'ok');
        const results = await Promise.allSettled([
          service.close({ accountId: ACCOUNT, chatId }),
          agents.claimNext({ accountId: ACCOUNT, chatType: 'direct', chatId }),
        ]);
        expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
      }
    });
  });
});
