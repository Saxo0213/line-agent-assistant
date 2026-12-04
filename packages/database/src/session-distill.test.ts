import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccountRepository } from './account-repository.js';
import { AdminRepository } from './admin-repository.js';
import { memoryPrincipalId } from './agent-memory-actor.js';
import { ConversationRepository } from './conversation-repository.js';
import { claimDistillItems, claimDistillRunEnd, createDistillRun, DISTILL_MAX_ITEMS, isSessionDistillRequestId, sessionDistillRequestId, type DistillTarget } from './session-distill.js';
import { createTestDatabase } from './test-database.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const ACCOUNT = 'acc-distill';
const OTHER = 'acc-other';

database('distill claim (migration 152, real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let conversations: ConversationRepository;
  let sequence = 0;
  let clock = Date.parse('2026-11-01T00:00:00Z');

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    conversations = new ConversationRepository(pool);
    const accounts = new AccountRepository(pool);
    await accounts.ensureAccount(ACCOUNT);
    await accounts.setOwnMid(ACCOUNT, 'mid-agent');
    await pool.query("UPDATE line_accounts SET mode = 'ACTIVE_CONTROL', product_role = 'AGENT' WHERE account_id = $1", [ACCOUNT]);
    await new AdminRepository(pool).bindPrimary(ACCOUNT, 'chat-admin', 'mid-admin');
    await pool.query("INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ($1, 'direct', 'chat-admin') ON CONFLICT DO NOTHING", [ACCOUNT]);
    await accounts.ensureAccount(OTHER);
  });
  afterAll(async () => { await close?.(); });

  async function chat(account = ACCOUNT): Promise<string> {
    const chatId = `mid-chat-${(sequence += 1)}`;
    await pool.query("INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ($1, 'direct', $2) ON CONFLICT DO NOTHING", [account, chatId]);
    return chatId;
  }

  /** One Turn of the chat: the texts of the person, one job with its reply. `status` is the status of the job. */
  async function turn(chatId: string, options: { texts?: string[]; reply?: string | null; generation?: number; provider?: 'codex' | 'claude'; status?: string; account?: string } = {}): Promise<string> {
    const account = options.account ?? ACCOUNT;
    const texts = options.texts ?? [`question ${sequence += 1}`];
    const at = new Date((clock += 1000));
    await pool.query("INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ($1, 'direct', $2) ON CONFLICT DO NOTHING", [account, chatId]);
    const sessionId = (await conversations.getOrCreateActiveSession({ accountId: account, chatId })).sessionId;
    const turnId = (await pool.query<{ turn_id: string }>('INSERT INTO conversation_turns (session_id, created_at) VALUES ($1, $2) RETURNING turn_id', [sessionId, at])).rows[0]!.turn_id;
    let first = '';
    for (const [index, text] of texts.entries()) {
      const messageId = `${turnId}-m${index}`;
      first ||= messageId;
      await pool.query(
        `INSERT INTO messages (account_id, message_id, event_id, chat_id, chat_type, sender_id, kind, text_content, ingestion_source, occurred_at, raw)
         VALUES ($1, $2, $2, $3, 'direct', $3, 'text', $4, 'live', $5, '{}')`, [account, messageId, chatId, text, at]);
      await pool.query(
        `INSERT INTO conversation_messages (session_id, message_id, account_id, chat_id, kind, occurred_at, version, state, turn_id)
         VALUES ($1, $2, $3, $4, 'text', $5, $6, 'in_turn', $7)`, [sessionId, messageId, account, chatId, new Date(at.getTime() + index), index + 1, turnId]);
    }
    const jobId = randomUUID();
    await pool.query(
      `INSERT INTO agent_jobs (job_id, account_id, chat_type, chat_id, provider, source_type, source_message_id, prompt, workspace_path, generation, creation_epoch, status, turn_id)
       VALUES ($1, $2, 'direct', $3, $4, 'line', $5, 'x', 'C:\\w', $6, 1, $7, $8)`,
      [jobId, account, chatId, options.provider ?? 'claude', first, options.generation ?? 1, options.status ?? 'completed', turnId]);
    if (options.reply !== null) await pool.query('INSERT INTO agent_outputs (job_id, final_text) VALUES ($1, $2)', [jobId, options.reply ?? `answer to ${turnId.slice(0, 4)}`]);
    return turnId;
  }

  /** One job of the Agent room (source ui) with a reply. */
  async function roomJob(prompt: string, reply: string | null, generation = 1, status = 'completed'): Promise<string> {
    const jobId = randomUUID();
    clock += 1000;
    await pool.query(
      `INSERT INTO agent_jobs (job_id, provider, source_type, source_request_id, prompt, workspace_path, generation, status, created_at)
       VALUES ($1, 'claude', 'ui', $2, $3, 'C:\\w', $4, $5, $6)`, [jobId, `req-${jobId}`, prompt, generation, status, new Date(clock)]);
    if (reply !== null) await pool.query('INSERT INTO agent_outputs (job_id, final_text) VALUES ($1, $2)', [jobId, reply]);
    return jobId;
  }

  async function inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; } finally { client.release(); }
  }
  const claim = (target: DistillTarget) => inTransaction((client) => claimDistillItems(client, target));
  const target = (chatId: string, generation = 1, provider: 'codex' | 'claude' = 'claude'): DistillTarget => ({ kind: 'chat', chatId, provider, generation });
  const ids = (claims: Awaited<ReturnType<typeof claim>>, index = 0) => claims[index]!.items.map((item) => item.itemId);

  it('claims the new completed Turns oldest first with the texts of the person and the replies; each Turn is claimed once', async () => {
    const chatId = await chat();
    const first = await turn(chatId, { texts: ['I live in Kaohsiung', 'and I like tea'], reply: 'Noted.' });
    const second = await turn(chatId, { texts: ['I work on Fridays'], reply: 'Understood.' });
    const claims = await claim(target(chatId));
    expect(claims).toHaveLength(1);
    expect(claims[0]!.principalId).toBe(memoryPrincipalId(ACCOUNT, chatId));
    expect(ids(claims)).toEqual([first, second]);
    expect(claims[0]!.items[0]).toMatchObject({ userTexts: ['I live in Kaohsiung', 'and I like tea'], assistantText: 'Noted.' });
    expect(claims[0]!.items[1]).toMatchObject({ userTexts: ['I work on Fridays'], assistantText: 'Understood.' });
    // The same Turns are not claimed again; a later Turn is the only one.
    expect(await claim(target(chatId))).toEqual([]);
    const third = await turn(chatId, { texts: ['I moved to Tainan'], reply: 'Got it.' });
    expect(ids(await claim(target(chatId)))).toEqual([third]);
  });

  it('reads only the completed Turns of the provider and the generation of the target; a cancelled or failed job is not an item', async () => {
    const chatId = await chat();
    await turn(chatId, { generation: 0 });
    await turn(chatId, { provider: 'codex' });
    const running = await turn(chatId, { status: 'running', reply: null });
    const failed = await turn(chatId, { status: 'failed', reply: null });
    const cancelled = await turn(chatId, { status: 'cancelled', reply: null });
    const wanted = await turn(chatId);
    expect(ids(await claim(target(chatId)))).toEqual([wanted]);
    // The Turn that was running is claimed after its job completed; a failed or cancelled Turn is never claimed.
    await pool.query("UPDATE agent_jobs SET status = 'completed' WHERE turn_id = $1", [running]);
    expect(ids(await claim(target(chatId)))).toEqual([running]);
    expect(await claim(target(chatId))).toEqual([]);
    expect((await pool.query('SELECT 1 FROM conversation_distilled_items WHERE item_id = ANY($1::uuid[])', [[failed, cancelled]])).rowCount).toBe(0);
    // Another generation and another provider have their own Turns.
    expect(ids(await claim(target(chatId, 0)))).toHaveLength(1);
    expect(ids(await claim(target(chatId, 1, 'codex')))).toHaveLength(1);
  });

  it('marks every undistilled Turn as distilled and reads the newest 40', async () => {
    const chatId = await chat();
    const turns: string[] = [];
    for (let index = 0; index < DISTILL_MAX_ITEMS + 5; index += 1) turns.push(await turn(chatId, { texts: [`message ${index}`] }));
    const claims = await claim(target(chatId));
    expect(claims[0]!.items).toHaveLength(DISTILL_MAX_ITEMS);
    expect(claims[0]!.items[0]!.itemId).toBe(turns[5]);
    expect(claims[0]!.items.at(-1)!.itemId).toBe(turns.at(-1));
    // The five older Turns were not read and are not read later.
    expect((await pool.query('SELECT count(*)::int AS count FROM conversation_distilled_items WHERE item_id = ANY($1::uuid[])', [turns])).rows[0].count).toBe(turns.length);
    expect(await claim(target(chatId))).toEqual([]);
  });

  it('two claims at the same time give the Turns to one of them', async () => {
    const chatId = await chat();
    await turn(chatId);
    await turn(chatId);
    const results = await Promise.all([claim(target(chatId)), claim(target(chatId))]);
    expect(results.filter((result) => result.length > 0)).toHaveLength(1);
    expect(results.find((result) => result.length > 0)![0]!.items).toHaveLength(2);
  });

  it('a rolled back claim marks nothing', async () => {
    const chatId = await chat();
    const id = await turn(chatId);
    await expect(inTransaction(async (client) => { await claimDistillItems(client, target(chatId)); throw new Error('the run could not be made'); })).rejects.toThrow();
    expect(ids(await claim(target(chatId)))).toEqual([id]);
  });

  it('two accounts with the same person are two claims with their own principals: the Turns are never mixed', async () => {
    const chatId = await chat();
    const own = await turn(chatId, { texts: ['talk with the first account'], reply: 'a1' });
    const other = await turn(chatId, { texts: ['talk with the other account'], reply: 'b1', account: OTHER });
    const ownLater = await turn(chatId, { texts: ['more talk with the first account'], reply: 'a2' });
    const claims = await claim(target(chatId));
    expect(claims.map((entry) => entry.principalId)).toEqual([memoryPrincipalId(ACCOUNT, chatId), memoryPrincipalId(OTHER, chatId)].sort());
    const byPrincipal = new Map(claims.map((entry) => [entry.principalId, entry.items.map((item) => item.itemId)]));
    expect(byPrincipal.get(memoryPrincipalId(ACCOUNT, chatId))).toEqual([own, ownLater]);
    expect(byPrincipal.get(memoryPrincipalId(OTHER, chatId))).toEqual([other]);
    expect(await claim(target(chatId))).toEqual([]);
  });

  it('the Agent room jobs that ran on the resident of the shared admin chat are distilled with its Turns under the admin principal', async () => {
    const adminPrincipal = memoryPrincipalId(ACCOUNT, 'chat-admin');
    const generation = 7;
    const lineTurn = await turn('chat-admin', { texts: ['line message of the admin'], reply: 'line answer', generation });
    const one = await roomJob('room question one', 'room answer one', generation);
    await roomJob('no output', null, generation);
    await roomJob('old generation', 'x', generation - 1);
    await roomJob('failed job', 'y', generation, 'failed');
    const two = await roomJob('room question two', 'room answer two', generation);
    // The same MID under another account is another person for the memory: its own claim, no room job in it.
    const strangerTurn = await turn('chat-admin', { texts: ['same mid, other account'], reply: 'z', generation, account: OTHER });
    const claims = await claim(target('chat-admin', generation));
    expect(claims.map((entry) => entry.principalId)).toEqual([adminPrincipal, memoryPrincipalId(OTHER, 'chat-admin')].sort());
    const admin = claims.find((entry) => entry.principalId === adminPrincipal)!;
    // Turns and room jobs of the one resident, in the order of time.
    expect(admin.items.map((item) => item.itemId)).toEqual([lineTurn, one, two]);
    expect(admin.items[1]).toMatchObject({ userTexts: ['room question one'], assistantText: 'room answer one' });
    expect(claims.find((entry) => entry.principalId !== adminPrincipal)!.items.map((item) => item.itemId)).toEqual([strangerTurn]);
    expect(await claim(target('chat-admin', generation))).toEqual([]);
    // The room job is marked: the reap of the ['ui'] resident does not distill it again.
    expect(await claim({ kind: 'room', provider: 'claude', generation })).toEqual([]);
  });

  it('the resident of the Agent room (identity ui) reads the room jobs under the admin principal, and nothing without a shared admin chat', async () => {
    const generation = 9;
    const one = await roomJob('room question one', 'room answer one', generation);
    const saved = await pool.query('SELECT * FROM account_administrators');
    await pool.query('DELETE FROM account_administrators');
    try { expect(await claim({ kind: 'room', provider: 'claude', generation })).toEqual([]); } finally {
      for (const row of saved.rows) {
        await pool.query('INSERT INTO account_administrators (chat_type, chat_id, user_id, role, agent_role) VALUES ($1, $2, $3, $4, $5)',
          [row.chat_type, row.chat_id, row.user_id, row.role, row.agent_role]);
      }
    }
    // Nothing was marked while the room had no principal.
    const claims = await claim({ kind: 'room', provider: 'claude', generation });
    expect(claims).toHaveLength(1);
    expect(claims[0]!.principalId).toBe(memoryPrincipalId(ACCOUNT, 'chat-admin'));
    expect(ids(claims)).toEqual([one]);
  });

  it('a Turn of an ordinary chat gets no room job', async () => {
    const generation = 11;
    const chatId = await chat();
    await roomJob('a room job', 'its answer', generation);
    const own = await turn(chatId, { generation });
    const claims = await claim(target(chatId, generation));
    expect(claims).toHaveLength(1);
    expect(ids(claims)).toEqual([own]);
    expect(await claim({ kind: 'room', provider: 'claude', generation })).toHaveLength(1);
  });

  it('a distill run is a schedule job with the principal and the scope; its end is taken once', async () => {
    const principalId = memoryPrincipalId(ACCOUNT, 'mid-run');
    const jobId = await inTransaction((client) => createDistillRun(client, { provider: 'claude', workspacePath: 'C:\\workspace', prompt: 'the prompt', principalId, scope: 'general' }));
    const job = (await pool.query('SELECT source_type, source_request_id, provider, prompt, account_id, chat_id, generation FROM agent_jobs WHERE job_id = $1', [jobId])).rows[0];
    expect(job).toEqual({ source_type: 'schedule', source_request_id: sessionDistillRequestId(jobId), provider: 'claude', prompt: 'the prompt', account_id: null, chat_id: null, generation: 0 });
    expect(isSessionDistillRequestId(job.source_request_id)).toBe(true);
    expect(isSessionDistillRequestId('schedule:3b241101-e2bb-4255-8caf-4136c566a962:2026-11-01T00:00:00.000Z')).toBe(false);
    expect(await claimDistillRunEnd(pool, jobId)).toEqual({ principalId, scope: 'general' });
    expect(await claimDistillRunEnd(pool, jobId)).toBeNull();
    expect(await claimDistillRunEnd(pool, randomUUID())).toBeNull();
  });
});
