import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { AgentRepository } from './agent-repository.js';
import { AccountRepository } from './account-repository.js';
import { ConversationReplyItemsRepository } from './conversation-reply-items-repository.js';
import { createTestDatabase } from './test-database.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

database('reply plan items and the follow-up turn (migration 137, real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let agents: AgentRepository;
  let items: ConversationReplyItemsRepository;
  let controlEpoch: number;
  let sequence = 0;

  async function lineJob(overrides: { status?: string; chatType?: string; freeMode?: boolean } = {}): Promise<{ jobId: string; senderId: string; grantId: string }> {
    sequence += 1;
    const jobId = randomUUID();
    const senderId = `reply-sender-${sequence}`;
    const grantId = randomUUID();
    const chatType = overrides.chatType ?? 'direct';
    await pool.query('INSERT INTO conversations (account_id, chat_type, chat_id) VALUES (\'account-R\', $1, $2)', [chatType, `reply-chat-${sequence}`]);
    await pool.query(`INSERT INTO line_friend_whitelist_grants (grant_id, target_mid, capability, version, state)
      VALUES ($1, $2, 'AGENT_USE', 1, 'ACTIVE')`, [grantId, senderId]);
    await pool.query(
      `INSERT INTO agent_jobs (job_id, account_id, chat_type, chat_id, provider, source_type, source_message_id, source_sender_id, prompt, workspace_path,
         generation, status, creation_epoch, direct_friend_grant_id, direct_friend_grant_version, free_mode)
       VALUES ($1, 'account-R', $2, $3, 'claude', 'line', $4, $5, 'prompt', 'C:\\work', 0, $6, $7, $8, 1, $9)`,
      [jobId, chatType, `reply-chat-${sequence}`, `reply-message-${sequence}`, senderId, overrides.status ?? 'running', controlEpoch, grantId, overrides.freeMode ?? false]);
    return { jobId, senderId, grantId };
  }

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    agents = new AgentRepository(pool);
    items = new ConversationReplyItemsRepository(pool);
    const accounts = new AccountRepository(pool);
    await accounts.ensureAccount('account-R');
    await pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = 'account-R'");
    controlEpoch = (await accounts.getControlState()).controlEpoch;
    await accounts.activateControl('account-R', controlEpoch);
  });
  afterAll(async () => { await close?.(); });

  it('replaces the open points and keeps the answered ones, with the next sequence numbers', async () => {
    const { jobId } = await lineJob();
    const first = await items.replacePlan({ jobId, accountId: 'account-R', chatId: 'c', texts: ['一', '二', '三'] });
    expect(first.map((row) => [row.seq, row.text, row.status])).toEqual([[1, '一', 'open'], [2, '二', 'open'], [3, '三', 'open']]);
    expect(await items.markSendTried(first[0]!.itemId)).toBe(true);
    expect(await items.markAnswered(first[0]!.itemId)).toBe(true);
    expect(await items.markSkipped(first[1]!.itemId, '不需要')).toBe(true);
    expect(await items.markAnswered(first[1]!.itemId)).toBe(false);
    const second = await items.replacePlan({ jobId, accountId: 'account-R', chatId: 'c', texts: ['四'] });
    expect(second.map((row) => [row.seq, row.text, row.status])).toEqual([[1, '一', 'answered'], [2, '二', 'skipped'], [3, '四', 'open']]);
    expect(await items.countSendTried(jobId)).toBe(1);
    expect(await items.markCarried([jobId])).toBe(1);
    expect((await items.list([jobId])).map((row) => row.status)).toEqual(['answered', 'skipped', 'carried']);
  });

  it('markDropped sets an open point to dropped and clears its send marker; a point that is not open is refused', async () => {
    const { jobId } = await lineJob();
    const [one, two] = await items.replacePlan({ jobId, accountId: 'account-R', chatId: 'c', texts: ['一', '二'] });
    expect(await items.markSendTried(one!.itemId)).toBe(true);
    expect(await items.markSendTried(two!.itemId)).toBe(true);
    expect(await items.countSendTried(jobId)).toBe(2);
    expect(await items.markDropped(one!.itemId)).toBe(true);
    expect(await items.get(one!.itemId)).toMatchObject({ status: 'dropped', sendTriedAt: null });
    expect(await items.countSendTried(jobId)).toBe(1);
    expect(await items.markDropped(one!.itemId)).toBe(false);
    expect(await items.markAnswered(two!.itemId)).toBe(true);
    expect(await items.markDropped(two!.itemId)).toBe(false);
    expect(await items.get(two!.itemId)).toMatchObject({ status: 'answered' });
    expect(await items.get(two!.itemId).then((row) => row!.sendTriedAt)).not.toBeNull();
  });

  it('queues one follow-up for a completed direct job and refuses every other origin', async () => {
    const origin = await lineJob({ status: 'completed' });
    const projection = await agents.enqueueContinuation({ originJobId: origin.jobId, prompt: '[LINEJS: follow-up]', followUp: true });
    expect(projection).toMatchObject({ sourceType: 'line', status: 'queued' });
    const copy = (await pool.query('SELECT prompt, retry_of_job_id, source_sender_id, direct_friend_grant_id, free_mode FROM agent_jobs WHERE job_id = $1', [projection!.jobId])).rows[0];
    expect(copy).toEqual({ prompt: '[LINEJS: follow-up]', retry_of_job_id: origin.jobId, source_sender_id: origin.senderId, direct_friend_grant_id: origin.grantId, free_mode: false });
    expect(await items.scopeJobIds(projection!.jobId)).toEqual([projection!.jobId, origin.jobId]);
    expect(await items.isContinuation(projection!.jobId)).toBe(true);
    expect(await items.isContinuation(origin.jobId)).toBe(false);
    // One follow-up for each origin; the follow-up itself is not completed, so it makes none.
    expect(await agents.enqueueContinuation({ originJobId: origin.jobId, prompt: 'again', followUp: true })).toBeNull();
    expect(await agents.enqueueContinuation({ originJobId: projection!.jobId, prompt: 'chain', followUp: true })).toBeNull();
    // A running origin, a group origin and a failover continuation of a completed job are refused.
    const running = await lineJob({ status: 'running' });
    expect(await agents.enqueueContinuation({ originJobId: running.jobId, prompt: 'x', followUp: true })).toBeNull();
    const group = await lineJob({ status: 'completed', chatType: 'group' });
    expect(await agents.enqueueContinuation({ originJobId: group.jobId, prompt: 'x', followUp: true })).toBeNull();
    const completed = await lineJob({ status: 'completed' });
    expect(await agents.enqueueContinuation({ originJobId: completed.jobId, prompt: 'x' })).toBeNull();
  });
});
