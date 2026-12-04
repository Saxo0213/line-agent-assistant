import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { AccountRepository } from './account-repository.js';
import { AgentRepository } from './agent-repository.js';
import { ConversationRepository } from './conversation-repository.js';
import { createTestDatabase } from './test-database.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const ACCOUNT = 'claim-account';
const CHAT = 'claim-chat';

database('claim of Turn jobs (real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let agents: AgentRepository;
  let conversations: ConversationRepository;
  let sessionId = '';

  async function insertJob(messageId: string, turnId: string | null, offsetMs: number): Promise<string> {
    const jobId = randomUUID();
    await pool.query(
      `INSERT INTO agent_jobs(job_id,account_id,chat_type,chat_id,provider,source_type,source_message_id,source_sender_id,prompt,workspace_path,generation,
         creation_epoch,status,created_at,turn_id)
       VALUES ($1,$2,'direct',$3,'claude','line',$4,'person','hello','C:\\w',0,1,'queued',$5,$6)`,
      [jobId, ACCOUNT, CHAT, messageId, new Date(Date.now() + offsetMs), turnId]);
    return jobId;
  }
  async function turnId(): Promise<string> {
    return (await pool.query<{ turn_id: string }>('INSERT INTO conversation_turns (session_id) VALUES ($1) RETURNING turn_id', [sessionId])).rows[0]!.turn_id;
  }

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    agents = new AgentRepository(pool);
    conversations = new ConversationRepository(pool);
    const accounts = new AccountRepository(pool);
    await accounts.ensureAccount(ACCOUNT);
    await pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = $1", [ACCOUNT]);
    await accounts.activateControl(ACCOUNT, 1);
    await accounts.bindWorker({ accountId: ACCOUNT, workerInstanceId: 'worker-1', controlEpoch: 1 });
    await accounts.applyWorkerLogin({ accountId: ACCOUNT, workerInstanceId: 'worker-1', controlEpoch: 1 }, 'claim-own-mid', 'Claim account');
    await pool.query("INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ($1, 'direct', $2)", [ACCOUNT, CHAT]);
    sessionId = (await conversations.getOrCreateActiveSession({ accountId: ACCOUNT, chatId: CHAT })).sessionId;
  });
  afterAll(async () => { await close?.(); });

  it('claims a Turn job alone: no queued follower folds into it, with or without foldQueued', async () => {
    const first = await insertJob('c-m1', await turnId(), 0);
    const second = await insertJob('c-m2', await turnId(), 10);
    const key = { accountId: ACCOUNT, chatType: 'direct' as const, chatId: CHAT };
    const claimed = (await agents.claimNext(key, { foldQueued: true }))!;
    expect(claimed.jobId).toBe(first);
    expect(claimed.foldedJobs).toBeUndefined();
    expect(claimed.turnId).toBeTruthy();
    const row = (await pool.query('SELECT status, folded_into FROM agent_jobs WHERE job_id = $1', [second])).rows[0];
    expect(row).toEqual({ status: 'queued', folded_into: null });
  });

  it('a job without a turn_id keeps the old fold rule', async () => {
    await pool.query("UPDATE agent_jobs SET status = 'completed', completed_at = now() WHERE account_id = $1", [ACCOUNT]);
    const lead = await insertJob('c-m3', null, 0);
    const follower = await insertJob('c-m4', null, 10);
    const key = { accountId: ACCOUNT, chatType: 'direct' as const, chatId: CHAT };
    const claimed = (await agents.claimNext(key, { foldQueued: true }))!;
    expect(claimed.jobId).toBe(lead);
    expect(claimed.foldedJobs?.map((item) => item.jobId)).toEqual([follower]);
  });
});
