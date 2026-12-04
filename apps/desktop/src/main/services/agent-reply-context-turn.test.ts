import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { AccountRepository } from '@line-agent/database';
import { createTestDatabase } from '../../../../../packages/database/src/test-database.js';
import { createReplyContextResolver, EARLIER_TURN_LIMITS } from './agent-reply-context.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const CHAT = 'turn-direct';

database('reply context of a Turn job (real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let accountId = '';
  let workspace = '';
  let store = '';
  let sessionId = '';
  let clock = 0;
  const paths = new Map<string, string>();
  const resolver = () => createReplyContextResolver({ database: pool, downloadWaitMs: 50, attachments: { resolveReadyPath: async (id) => paths.get(id) ?? null } });

  /** A Turn of the Session with its messages. `at` orders the Turns. Returns the turn id and the message ids. */
  async function makeTurn(messages: Array<{ kind?: string; text?: string | null; file?: 'ready' | 'queued' }>): Promise<{ turnId: string; ids: string[] }> {
    clock += 1000;
    const turnId = randomUUID();
    await pool.query('INSERT INTO conversation_turns (turn_id, session_id, created_at) VALUES ($1, $2, $3)', [turnId, sessionId, new Date(Date.UTC(2026, 10, 5, 1, 0, 0) + clock)]);
    const ids: string[] = [];
    for (const [index, spec] of messages.entries()) {
      const messageId = `m-${turnId.slice(0, 8)}-${index}`;
      const kind = spec.kind ?? 'text';
      const at = new Date(Date.UTC(2026, 10, 5, 1, 0, 0) + clock + index);
      await pool.query(`INSERT INTO messages(account_id,message_id,event_id,chat_type,chat_id,sender_id,kind,text_content,mention_ids,mention_ranges,ingestion_source,occurred_at,raw)
        VALUES ($1,$2,$2,'direct',$3,'person',$4,$5,'[]','[]','live',$6,'{}')`, [accountId, messageId, CHAT, kind, spec.text ?? null, at]);
      await pool.query(`INSERT INTO conversation_messages(session_id,message_id,account_id,chat_id,kind,occurred_at,version,state,turn_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'in_turn',$8)`, [sessionId, messageId, accountId, CHAT, kind, at, clock + index, turnId]);
      if (spec.file) {
        const id = randomUUID();
        const ready = spec.file === 'ready';
        if (ready) { const file = join(store, id); await writeFile(file, PNG); paths.set(id, file); }
        await pool.query(`INSERT INTO attachments(attachment_id,external_attachment_id,account_id,chat_type,chat_id,message_id,kind,name,size_bytes,status,relative_path,sha256,created_at)
          VALUES ($1::uuid,$2,$3,'direct',$4,$5,$6,$7,$8,$9,$10,$11,now())`,
        [id, `ext-${id}`, accountId, CHAT, messageId, kind, `${kind}-${index}.png`, PNG.byteLength, spec.file, ready ? `managed/${id}` : null, ready ? sha(PNG) : null]);
      }
      ids.push(messageId);
    }
    return { turnId, ids };
  }
  const input = (turn: { turnId: string; ids: string[] }, mode: { attachCurrent: boolean; earlier: boolean }) => ({ jobId: randomUUID(), accountId, chatType: 'direct',
    chatId: CHAT, messageId: turn.ids[0]!, workspacePath: workspace, provider: 'claude' as const, turn: { turnId: turn.turnId, ...mode } });

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    const accounts = new AccountRepository(pool);
    accountId = (await accounts.reserveAccountSlot()).accountId;
    const epoch = (await accounts.getControlState()).controlEpoch;
    await accounts.activateControl(accountId, epoch);
    await accounts.bindWorker({ accountId, workerInstanceId: 'w1', controlEpoch: epoch });
    await accounts.applyWorkerLogin({ accountId, workerInstanceId: 'w1', controlEpoch: epoch }, `u${'a'.repeat(32)}`, 'AgentDemo');
    await pool.query("INSERT INTO conversations(account_id,chat_type,chat_id) VALUES ($1,'direct',$2)", [accountId, CHAT]);
  });
  afterAll(async () => { await close?.(); });
  beforeEach(async () => {
    workspace = await realpath(await mkdtemp(join(tmpdir(), 'linejs-turn-ws-')));
    store = await realpath(await mkdtemp(join(tmpdir(), 'linejs-turn-store-')));
    paths.clear();
    await pool.query('DELETE FROM conversation_sessions WHERE account_id = $1', [accountId]);
    await pool.query('DELETE FROM attachments');
    await pool.query('DELETE FROM messages');
    sessionId = (await pool.query<{ session_id: string }>('INSERT INTO conversation_sessions (account_id, chat_id) VALUES ($1, $2) RETURNING session_id', [accountId, CHAT])).rows[0]!.session_id;
  });
  afterEach(async () => { await rm(workspace, { recursive: true, force: true }); await rm(store, { recursive: true, force: true }); });

  it('attaches the image of any message of the Turn and marks a file that is not ready at its message position', async () => {
    const turn = await makeTurn([{ text: '請看' }, { kind: 'image', file: 'ready' }, { kind: 'file', file: 'queued' }]);
    const result = (await resolver()(input(turn, { attachCurrent: true, earlier: false })))!;
    expect(result.files).toHaveLength(1);
    expect(result.files[0]).toMatchObject({ kind: 'image', size: PNG.byteLength });
    expect(await readFile(result.files[0]!.absolutePath)).toEqual(PNG);
    expect(result.section).toContain('第 2 則 [圖片] image-1.png（12 B）已附上');
    expect(result.section).toContain('第 3 則 [檔案] file-2.png（12 B）未附上：尚未下載');
    expect(result.section).not.toContain('請看');
  });

  it('adds nothing for a Turn of text only and for a continuation that resumes a live session', async () => {
    const turn = await makeTurn([{ text: 'a' }, { text: 'b' }]);
    expect(await resolver()(input(turn, { attachCurrent: true, earlier: false }))).toBeNull();
    expect(await resolver()(input(turn, { attachCurrent: false, earlier: false }))).toBeNull();
  });

  it('a continuation attaches only the Turn messages that no earlier job of the provider session supplied, also a delayed one (no time comparison)', async () => {
    const turn = await makeTurn([{ kind: 'image', file: 'ready' }, { text: 'later' }, { kind: 'image', file: 'ready' }]);
    // The third message is a delayed image: its LINE time is older than every other message of the Turn.
    await pool.query('UPDATE conversation_messages SET occurred_at = $2 WHERE message_id = $1', [turn.ids[2], new Date('2020-01-01T00:00:00Z')]);
    let sourceIndex = -1;
    const insertJob = async (generation: number, providedIds: string[]): Promise<string> => {
      const jobId = randomUUID();
      // One job for each source message (a unique index): the source message of each job is another message of the Turn.
      sourceIndex += 1;
      await pool.query(
        `INSERT INTO agent_jobs (job_id, account_id, chat_type, chat_id, provider, source_type, source_message_id, prompt, workspace_path, generation, creation_epoch, status, turn_id)
         VALUES ($1, $2, 'direct', $3, 'claude', 'line', $4, 'p', 'C:\\workspace', $5, 1, 'completed', $6)`,
        [jobId, accountId, CHAT, turn.ids[sourceIndex], generation, turn.turnId]);
      for (const id of providedIds) {
        await pool.query('INSERT INTO job_supplied_messages (job_id, message_id, version) SELECT $1, message_id, version FROM conversation_messages WHERE message_id = $2', [jobId, id]);
      }
      return jobId;
    };
    // The origin job A supplied the first two messages. The delayed image joined afterwards.
    await insertJob(1, [turn.ids[0]!, turn.ids[1]!]);
    const continuation = { ...input(turn, { attachCurrent: false, earlier: false }),
      turn: { turnId: turn.turnId, attachCurrent: false, earlier: false, onlyUnsupplied: { provider: 'claude', generation: 1 } } };
    const result = (await resolver()(continuation))!;
    expect(result.files).toHaveLength(1);
    expect(result.section).toContain('image-2.png');
    expect(result.section).not.toContain('image-0.png');
    // A job on another generation is another provider session: it supplied nothing to this one, so both images are attached.
    expect((await resolver()({ ...continuation, turn: { ...continuation.turn, onlyUnsupplied: { provider: 'claude', generation: 2 } } }))!.files).toHaveLength(2);
    // When every message was supplied, nothing is added.
    await insertJob(1, [turn.ids[2]!]);
    expect(await resolver()(continuation)).toBeNull();
  });

  it('adds at most 12 earlier Turns, newest kept, oldest first', async () => {
    const label = (index: number) => `Q${String(index).padStart(2, '0')}x`;
    for (let index = 1; index <= 15; index += 1) await makeTurn([{ text: label(index) }]);
    const current = await makeTurn([{ text: 'now' }]);
    const section = (await resolver()(input(current, { attachCurrent: true, earlier: true })))!.section;
    expect(section).toContain('先前的對話');
    // The 12 newest earlier Turns (4 to 15) stay; the 3 oldest (1 to 3) go.
    for (const dropped of [1, 2, 3]) expect(section).not.toContain(label(dropped));
    for (const kept of [4, 9, 15]) expect(section).toContain(label(kept));
    expect(section.indexOf(label(4))).toBeLessThan(section.indexOf(label(5)));
    expect(section.indexOf(label(14))).toBeLessThan(section.indexOf(label(15)));
    expect(section).not.toContain('now');
    expect(EARLIER_TURN_LIMITS).toEqual({ turns: 12, characters: 6000, files: 10 });
  });

  it('keeps the earlier text within 6000 characters and drops the older Turn first', async () => {
    await makeTurn([{ text: 'O'.repeat(2400) }]);
    await makeTurn([{ text: 'M'.repeat(2400) }]);
    await makeTurn([{ text: 'N'.repeat(2400) }]);
    const current = await makeTurn([{ text: 'now' }]);
    const section = (await resolver()(input(current, { attachCurrent: true, earlier: true })))!.section;
    expect(section).toContain('N'.repeat(2400));
    expect(section).toContain('M'.repeat(2400));
    expect(section).not.toContain('O');
    // The whole section (heading, separators, messages) is within the limit.
    expect(section.length).toBeLessThanOrEqual(6000);
  });

  it('counts the replies and the file lines in the 6000 characters, and drops the older Turn that does not fit', async () => {
    const old = await makeTurn([{ text: 'old question' }, { kind: 'image', file: 'ready' }]);
    const newer = await makeTurn([{ text: 'new question' }]);
    const reply = async (t: { turnId: string; ids: string[] }, text: string) => {
      const jobId = randomUUID();
      await pool.query(`INSERT INTO agent_jobs(job_id,account_id,chat_type,chat_id,provider,source_type,source_message_id,prompt,workspace_path,generation,creation_epoch,status,completed_at,turn_id)
        VALUES ($1,$2,'direct',$3,'claude','line',$4,'x','C:\\w',0,1,'completed',now(),$5)`, [jobId, accountId, CHAT, t.ids[0], t.turnId]);
      await pool.query('INSERT INTO agent_outputs(job_id, final_text) VALUES ($1, $2)', [jobId, text]);
    };
    await reply(old, 'old answer');
    await reply(newer, 'R'.repeat(5900));
    const current = await makeTurn([{ text: 'now' }]);
    const section = (await resolver()(input(current, { attachCurrent: true, earlier: true })))!.section;
    // The newer Turn with a long reply leaves no room for the older Turn and its file.
    expect(section).toContain('new question');
    expect(section).toContain('回覆：RRR');
    expect(section).not.toContain('old question');
    expect(section.length).toBeLessThanOrEqual(6000);
  });

  it('shows the earlier Turn with its message, file line and reply when it fits', async () => {
    const turnWithFile = await makeTurn([{ text: 'old question' }, { kind: 'image', file: 'ready' }]);
    const jobId = randomUUID();
    await pool.query(`INSERT INTO agent_jobs(job_id,account_id,chat_type,chat_id,provider,source_type,source_message_id,prompt,workspace_path,generation,creation_epoch,status,completed_at,turn_id)
      VALUES ($1,$2,'direct',$3,'claude','line',$4,'x','C:\\w',0,1,'completed',now(),$5)`, [jobId, accountId, CHAT, turnWithFile.ids[0], turnWithFile.turnId]);
    await pool.query('INSERT INTO agent_outputs(job_id, final_text) VALUES ($1, $2)', [jobId, 'old answer']);
    const current = await makeTurn([{ text: 'now' }]);
    const result = (await resolver()(input(current, { attachCurrent: true, earlier: true })))!;
    expect(result.files).toHaveLength(1);
    expect(result.section).toMatch(/先前的對話：\nold question\n\[圖片\]\n\[圖片\] image-1\.png（12 B）已附上\n回覆：old answer/);
  });

  it('removes the /agent <provider> prefix from the text of the earlier Turns and of the current Turn', async () => {
    const earlier = await makeTurn([{ text: '/agent codex old question' }]);
    const current = await makeTurn([{ text: '/agent claude now' }, { text: '/agent codex' }]);
    const turn = { turnId: current.turnId, attachCurrent: true, earlier: true, includeText: true };
    const section = (await resolver()({ ...input(current, { attachCurrent: true, earlier: true }), turn }))!.section;
    expect(earlier.turnId).not.toBe(current.turnId);
    expect(section).toContain('old question');
    expect(section).toContain('now');
    expect(section).not.toContain('/agent');
  });

  it('gives the sent segments of an earlier job that has no final text, without repeating what a final text holds', async () => {
    const earlier = await makeTurn([{ text: 'q1' }, { text: 'q2' }]);
    const failedJob = randomUUID();
    const doneJob = randomUUID();
    const insert = (jobId: string, messageId: string, status: string, at: string) => pool.query(
      `INSERT INTO agent_jobs(job_id,account_id,chat_type,chat_id,provider,source_type,source_message_id,prompt,workspace_path,generation,creation_epoch,status,completed_at,created_at,turn_id)
       VALUES ($1,$2,'direct',$3,'claude','line',$4,'x','C:\\w',0,1,$5,now(),$6,$7)`, [jobId, accountId, CHAT, messageId, status, at, earlier.turnId]);
    await insert(failedJob, earlier.ids[0]!, 'failed', '2026-11-05T01:00:00Z');
    await insert(doneJob, earlier.ids[1]!, 'completed', '2026-11-05T01:00:05Z');
    for (const text of ['第一段已送出', '第二段已送出']) {
      await pool.query("INSERT INTO agent_events(job_id, event) VALUES ($1, $2::jsonb)", [failedJob, JSON.stringify({ type: 'interim_text', text })]);
    }
    await pool.query('INSERT INTO agent_outputs(job_id, final_text) VALUES ($1, $2)', [doneJob, '第二段已送出，另外補充結論']);
    const current = await makeTurn([{ text: 'now' }]);
    const section = (await resolver()(input(current, { attachCurrent: true, earlier: true })))!.section;
    expect(section).toContain('回覆：第一段已送出 第二段已送出，另外補充結論');
    expect(section.match(/第二段已送出/g)).toHaveLength(1);
  });

  it('adds the stored text of the Turn for a continuation job (includeText) next to its files', async () => {
    const turn = await makeTurn([{ text: '請看這張' }, { kind: 'image', file: 'ready' }]);
    const result = (await resolver()({ ...input(turn, { attachCurrent: true, earlier: false }), turn: { turnId: turn.turnId, attachCurrent: true, earlier: false, includeText: true } }))!;
    expect(result.section).toContain('這一輪對方傳的訊息');
    expect(result.section).toContain('請看這張\n[圖片]');
    expect(result.files).toHaveLength(1);
  });

  it('attaches at most 10 earlier files and says so for the rest', async () => {
    await makeTurn(Array.from({ length: 12 }, () => ({ kind: 'image', file: 'ready' as const })));
    const current = await makeTurn([{ text: 'now' }]);
    const result = (await resolver()(input(current, { attachCurrent: true, earlier: true })))!;
    expect(result.files).toHaveLength(10);
    expect(result.section.match(/未附上：超過先前對話的附件上限/g)).toHaveLength(2);
  });

  it('lists the carried points of the previous Turn only', async () => {
    const first = await makeTurn([{ text: 'p' }]);
    const second = await makeTurn([{ text: 'o' }]);
    const current = await makeTurn([{ text: 'now' }]);
    // Both earlier Turns have a job with a carried point; only the Turn right before the current one counts (`second`).
    const job = async (turnId: string, messageId: string, text: string) => {
      const jobId = randomUUID();
      await pool.query(`INSERT INTO agent_jobs(job_id,account_id,chat_type,chat_id,provider,source_type,source_message_id,prompt,workspace_path,generation,creation_epoch,status,completed_at,turn_id)
        VALUES ($1,$2,'direct',$3,'claude','line',$4,'x','C:\\w',0,1,'completed',now(),$5)`, [jobId, accountId, CHAT, messageId, turnId]);
      await pool.query("INSERT INTO conversation_reply_items(job_id,account_id,chat_id,seq,text,status) VALUES ($1,$2,$3,1,$4,'carried')", [jobId, accountId, CHAT, text]);
    };
    await job(first.turnId, first.ids[0]!, '更早的要點');
    await job(second.turnId, second.ids[0]!, '改會勘時間');
    const section = (await resolver()(input(current, { attachCurrent: true, earlier: false })))!.section;
    expect(section).toContain('未完成項目');
    expect(section).toContain('改會勘時間');
    expect(section).not.toContain('更早的要點');
  });
});
