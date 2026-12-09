import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { AGENT_ROOM_KEY, AgentProviderSchema } from '@line-agent/contracts';
import { compareProviderLockOrder, PROVIDER_LOCK_ORDER } from './agent-sessions.js';
import { AgentRepository, type SessionKey } from './agent-repository.js';
import { AccountRepository } from './account-repository.js';
import { AccountSourceRepository } from './account-source-repository.js';
import { PendingTurnRepository, routeKeyFor } from './pending-turn-repository.js';
import { createTestDatabase } from './test-database.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

database('AgentRepository routes and continuations (real database)', () => {
  let pool: Pool;
  let close: () => Promise<void>;
  let agents: AgentRepository;
  let controlEpoch: number;
  let sequence = 0;

  const chatKey = (chatId: string) => ({ accountId: 'account-A', chatType: 'direct' as const, chatId });
  const sessionKey = (chatId: string, provider: 'claude' | 'codex'): SessionKey => ({ ...chatKey(chatId), provider, sourceType: 'line' });

  async function lineJob(chatId: string, overrides: { status?: string; provider?: string; generation?: number; foldedInto?: string; prompt?: string;
    grantId?: string; senderId?: string } = {}): Promise<string> {
    sequence += 1;
    const jobId = randomUUID();
    await pool.query(
      `INSERT INTO agent_jobs (job_id, account_id, chat_type, chat_id, provider, source_type, source_message_id, source_sender_id, prompt, workspace_path,
         generation, status, creation_epoch, folded_into, direct_friend_grant_id, direct_friend_grant_version, created_at)
       VALUES ($1, 'account-A', 'direct', $2, $3, 'line', $4, $5, $6, 'C:\\work', $7, $8, $9, $10, $11, $12, now() + ($13 || ' seconds')::interval)`,
      [jobId, chatId, overrides.provider ?? 'claude', `route-message-${sequence}`, overrides.senderId ?? null, overrides.prompt ?? `prompt ${sequence}`,
        overrides.generation ?? 0, overrides.status ?? 'running', controlEpoch, overrides.foldedInto ?? null, overrides.grantId ?? null,
        overrides.grantId ? 1 : null, String(sequence)]);
    return jobId;
  }

  async function chat(chatId: string): Promise<void> {
    await pool.query("INSERT INTO conversations (account_id, chat_type, chat_id) VALUES ('account-A', 'direct', $1) ON CONFLICT DO NOTHING", [chatId]);
  }

  async function sessionRow(chatId: string, provider: string) {
    return (await pool.query<{ generation: number; external_session_id: string | null; account_source_id: string | null }>(
      `SELECT generation, external_session_id, account_source_id FROM agent_sessions
       WHERE chat_type = 'direct' AND chat_id = $1 AND provider = $2 AND source_type = 'line'`, [chatId, provider])).rows[0];
  }

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    agents = new AgentRepository(pool);
    const accounts = new AccountRepository(pool);
    await accounts.ensureAccount('account-A');
    await pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = 'account-A'");
    controlEpoch = (await accounts.getControlState()).controlEpoch;
    await accounts.activateControl('account-A', controlEpoch);
  });
  afterAll(async () => { await close?.(); });

  it('binds the session to the source and refreshes the route without a switch', async () => {
    await agents.enqueueUiJob({ requestId: 'route-ui-1', provider: 'claude', prompt: 'hello', workspacePath: 'C:\\work' });
    const claimed = (await agents.claimNext(AGENT_ROOM_KEY))!;
    expect(claimed.sessionKey).toMatchObject({ provider: 'claude' });
    const applied = await agents.applyRoute({ jobId: claimed.jobId, sessionKey: claimed.sessionKey, sessionGeneration: claimed.sessionGeneration!,
      provider: 'claude', sourceId: 'claude' });
    expect(applied).toEqual({ switched: false, sessionKey: claimed.sessionKey, generation: claimed.sessionGeneration });
    expect((await pool.query("SELECT account_source_id FROM agent_sessions WHERE provider = 'claude' AND source_type = 'ui'")).rows[0].account_source_id).toBe('claude');
    expect(await agents.jobAccountSource(claimed.jobId)).toBe('claude');
    expect(await agents.getRoute(routeKeyFor(AGENT_ROOM_KEY))).toEqual({ provider: 'claude', sourceId: 'claude', generation: claimed.sessionGeneration,
      previousProvider: null, previousGeneration: null });
    // The same call again keeps the route.
    expect((await agents.applyRoute({ jobId: claimed.jobId, sessionKey: claimed.sessionKey, sessionGeneration: claimed.sessionGeneration!,
      provider: 'claude', sourceId: 'claude' })).switched).toBe(false);
    await pool.query("UPDATE agent_jobs SET status = 'completed' WHERE job_id = $1", [claimed.jobId]);
  });

  it('switches the provider: new generation, cleared provider session, job and follower moved, route remembers the previous run', async () => {
    const chatId = 'route-provider-switch';
    await chat(chatId);
    const lead = await lineJob(chatId);
    const follower = await lineJob(chatId, { status: 'queued', foldedInto: lead });
    await agents.bindSession({ ...sessionKey(chatId, 'claude'), externalSessionId: 'ext-claude', workspacePath: 'C:\\work', generation: 0 });
    await agents.bindSession({ ...sessionKey(chatId, 'codex'), externalSessionId: 'ext-codex', workspacePath: 'C:\\work', generation: 0 });
    const applied = await agents.applyRoute({ jobId: lead, sessionKey: sessionKey(chatId, 'claude'), sessionGeneration: 0, provider: 'codex', sourceId: 'codex' });
    expect(applied).toEqual({ switched: true, sessionKey: sessionKey(chatId, 'codex'), generation: 1, previous: { provider: 'claude', generation: 0 } });
    expect(await sessionRow(chatId, 'codex')).toEqual({ generation: 1, external_session_id: null, account_source_id: 'codex' });
    expect((await sessionRow(chatId, 'claude'))).toMatchObject({ generation: 0, external_session_id: 'ext-claude' });
    for (const jobId of [lead, follower]) {
      expect((await pool.query('SELECT provider, generation, account_source_id FROM agent_jobs WHERE job_id = $1', [jobId])).rows[0])
        .toEqual({ provider: 'codex', generation: 1, account_source_id: 'codex' });
    }
    expect(await agents.getRoute(routeKeyFor(chatKey(chatId)))).toEqual({ provider: 'codex', sourceId: 'codex', generation: 1,
      previousProvider: 'claude', previousGeneration: 0 });
  });

  it('keeps a route that the claimed provider does not match, and switches back only on a new decision', async () => {
    const chatId = 'route-repeat';
    await chat(chatId);
    const first = await lineJob(chatId);
    await agents.applyRoute({ jobId: first, sessionKey: sessionKey(chatId, 'claude'), sessionGeneration: 0, provider: 'codex', sourceId: 'codex' });
    await pool.query("UPDATE agent_jobs SET status = 'completed' WHERE job_id = $1", [first]);
    // The next job is enqueued with the chat preference (claude), but the router picks codex again.
    const second = await lineJob(chatId);
    expect(await agents.applyRoute({ jobId: second, sessionKey: sessionKey(chatId, 'claude'), sessionGeneration: 0, provider: 'codex', sourceId: 'codex' }))
      .toEqual({ switched: false, sessionKey: sessionKey(chatId, 'codex'), generation: 1 });
    expect((await pool.query('SELECT provider, generation, account_source_id FROM agent_jobs WHERE job_id = $1', [second])).rows[0])
      .toEqual({ provider: 'codex', generation: 1, account_source_id: 'codex' });
    expect((await sessionRow(chatId, 'codex')).generation).toBe(1);
    expect(await agents.getRoute(routeKeyFor(chatKey(chatId)))).toMatchObject({ provider: 'codex', generation: 1, previousProvider: 'claude', previousGeneration: 0 });
    await pool.query("UPDATE agent_jobs SET status = 'completed' WHERE job_id = $1", [second]);
    // After a recovery the router picks claude again: this is a switch with a new claude generation.
    const third = await lineJob(chatId);
    expect(await agents.applyRoute({ jobId: third, sessionKey: sessionKey(chatId, 'claude'), sessionGeneration: 0, provider: 'claude', sourceId: 'claude' }))
      .toEqual({ switched: true, sessionKey: sessionKey(chatId, 'claude'), generation: 1, previous: { provider: 'codex', generation: 1 } });
    expect(await agents.getRoute(routeKeyFor(chatKey(chatId)))).toEqual({ provider: 'claude', sourceId: 'claude', generation: 1,
      previousProvider: 'codex', previousGeneration: 1 });
  });

  it('switches the source inside one provider and starts a new generation', async () => {
    const chatId = 'route-source-switch';
    await chat(chatId);
    const managed = await new AccountSourceRepository(pool).add({ provider: 'claude', label: 'second claude' });
    const first = await lineJob(chatId);
    await agents.bindSession({ ...sessionKey(chatId, 'claude'), externalSessionId: 'ext-first', workspacePath: 'C:\\work', generation: 0 });
    expect(await agents.applyRoute({ jobId: first, sessionKey: sessionKey(chatId, 'claude'), sessionGeneration: 0, provider: 'claude', sourceId: 'claude' }))
      .toMatchObject({ switched: false, generation: 0 });
    await pool.query("UPDATE agent_jobs SET status = 'failed' WHERE job_id = $1", [first]);
    const second = await lineJob(chatId);
    const applied = await agents.applyRoute({ jobId: second, sessionKey: sessionKey(chatId, 'claude'), sessionGeneration: 0, provider: 'claude', sourceId: managed.sourceId });
    expect(applied).toEqual({ switched: true, sessionKey: sessionKey(chatId, 'claude'), generation: 1, previous: { provider: 'claude', generation: 0 } });
    expect(await sessionRow(chatId, 'claude')).toEqual({ generation: 1, external_session_id: null, account_source_id: managed.sourceId });
    expect(await agents.getRoute(routeKeyFor(chatKey(chatId)))).toEqual({ provider: 'claude', sourceId: managed.sourceId, generation: 1,
      previousProvider: 'claude', previousGeneration: 0 });
    // A stale claim generation is refused.
    await expect(agents.applyRoute({ jobId: second, sessionKey: sessionKey(chatId, 'claude'), sessionGeneration: 0, provider: 'claude', sourceId: 'claude' }))
      .rejects.toThrow('generation changed');
  });

  it('lists the earlier jobs of the previous provider and generation with `from`', async () => {
    const chatId = 'route-transcript';
    await chat(chatId);
    for (const [text, answer] of [['old one', 'old answer one'], ['old two', 'old answer two']] as const) {
      const jobId = await lineJob(chatId, { status: 'completed', prompt: text });
      await pool.query('INSERT INTO agent_outputs (job_id, final_text) VALUES ($1, $2)', [jobId, answer]);
    }
    const current = await lineJob(chatId, { provider: 'codex', generation: 1, prompt: 'new turn' });
    expect(await agents.listTranscriptEvents({ jobId: current, generation: 1 })).toEqual([]);
    expect(await agents.listTranscriptEvents({ jobId: current, generation: 1, from: { provider: 'claude', generation: 0 } })).toEqual([
      { role: 'user', text: 'old one' }, { role: 'assistant', text: 'old answer one' },
      { role: 'user', text: 'old two' }, { role: 'assistant', text: 'old answer two' },
    ]);
    expect(await agents.listTranscriptEvents({ jobId: current, generation: 1, from: { provider: 'claude', generation: 7 } })).toEqual([]);
  });

  describe('enqueueContinuation', () => {
    const workerId = 'route-worker';

    async function failedLineJob(chatId: string) {
      await chat(chatId);
      const senderId = `sender-${chatId}`;
      const grantId = randomUUID();
      await pool.query(`INSERT INTO line_friend_whitelist_grants (grant_id, target_mid, capability, version, state)
        VALUES ($1, $2, 'AGENT_USE', 1, 'ACTIVE')`, [grantId, senderId]);
      await pool.query('UPDATE line_accounts SET worker_instance_id = $2, worker_binding_epoch = $3 WHERE account_id = $1', ['account-A', workerId, controlEpoch]);
      return { jobId: await lineJob(chatId, { status: 'failed', grantId, senderId, prompt: 'original work' }), grantId, senderId };
    }

    it('copies the failed job into one queued continuation', async () => {
      const chatId = 'continuation-ok';
      const origin = await failedLineJob(chatId);
      const projection = await agents.enqueueContinuation({ originJobId: origin.jobId, prompt: 'continue work', workerInstanceId: workerId, controlEpoch });
      expect(projection).toMatchObject({ sourceType: 'line', status: 'queued', accountId: 'account-A', chatId });
      const copy = (await pool.query(
        `SELECT provider, prompt, retry_of_job_id, source_message_id, source_sender_id, workspace_path, creation_epoch::int AS creation_epoch,
           direct_friend_grant_id, direct_friend_grant_version::int AS direct_friend_grant_version, status FROM agent_jobs WHERE job_id = $1`, [projection!.jobId])).rows[0];
      const originRow = (await pool.query('SELECT source_message_id FROM agent_jobs WHERE job_id = $1', [origin.jobId])).rows[0];
      expect(copy).toEqual({ provider: 'claude', prompt: 'continue work', retry_of_job_id: origin.jobId, source_message_id: originRow.source_message_id,
        source_sender_id: origin.senderId, workspace_path: 'C:\\work', creation_epoch: controlEpoch, direct_friend_grant_id: origin.grantId,
        direct_friend_grant_version: 1, status: 'queued' });
      expect(await agents.enqueueContinuation({ originJobId: origin.jobId, prompt: 'again' })).toBeNull();
      // A UI job continues too, with its own request id.
      await agents.enqueueUiJob({ requestId: 'continuation-ui', provider: 'claude', prompt: 'ui work', workspacePath: 'C:\\work' });
      const uiJob = (await pool.query("SELECT job_id FROM agent_jobs WHERE source_request_id = 'continuation-ui'")).rows[0].job_id;
      await pool.query("UPDATE agent_jobs SET status = 'failed' WHERE job_id = $1", [uiJob]);
      expect(await agents.enqueueContinuation({ originJobId: uiJob, prompt: 'ui continue' })).toMatchObject({ sourceType: 'ui', status: 'queued' });
    });

    it('refuses a LINE continuation when the control epoch changed', async () => {
      const origin = await failedLineJob('continuation-epoch');
      await pool.query('UPDATE account_control SET control_epoch = control_epoch + 1 WHERE singleton = true');
      try {
        expect(await agents.enqueueContinuation({ originJobId: origin.jobId, prompt: 'continue' })).toBeNull();
        expect(await agents.enqueueContinuation({ originJobId: origin.jobId, prompt: 'continue', controlEpoch: controlEpoch + 1 })).toBeNull();
      } finally {
        await pool.query('UPDATE account_control SET control_epoch = $1 WHERE singleton = true', [controlEpoch]);
      }
      expect((await pool.query('SELECT 1 FROM agent_jobs WHERE retry_of_job_id = $1', [origin.jobId])).rowCount).toBe(0);
      expect(await agents.enqueueContinuation({ originJobId: origin.jobId, prompt: 'continue', controlEpoch })).not.toBeNull();
    });

    /** A failed job that waits for its rate-limit timer: failed, a PROVIDER_RATE_LIMITED event, ended now, no continuation. */
    async function rateLimitedLineJob(chatId: string, generation = 0) {
      const origin = await failedLineJob(chatId);
      await pool.query('UPDATE agent_jobs SET generation = $2, completed_at = now() WHERE job_id = $1', [origin.jobId, generation]);
      await pool.query(`INSERT INTO agent_events (job_id, event) VALUES ($1, '{"type":"failed","code":"PROVIDER_RATE_LIMITED","message":"m","retryable":true}'::jsonb)`, [origin.jobId]);
      return origin;
    }
    const statusOfJob = async (jobId: string) => (await pool.query('SELECT status FROM agent_jobs WHERE job_id = $1', [jobId])).rows[0].status as string;
    const waits = (jobId: string) => agents.hasFailoverWait(jobId, { rateLimit: true, windowMs: 300_000 });

    it('a /stop while a rate-limit retry waits cancels the failed origin; the timer then creates no job (round 8)', async () => {
      const origin = await rateLimitedLineJob('wait-stop');
      expect(await waits(origin.jobId)).toBe(true);
      const cancelled = await agents.cancelConversationJobs(chatKey('wait-stop'));
      expect(cancelled.map((item) => item.jobId)).toEqual([origin.jobId]);
      expect(await statusOfJob(origin.jobId)).toBe('cancelled');
      expect(await waits(origin.jobId)).toBe(false);
      expect(await agents.enqueueContinuation({ originJobId: origin.jobId, prompt: 'timer', workerInstanceId: workerId, controlEpoch })).toBeNull();
      expect((await pool.query('SELECT 1 FROM agent_jobs WHERE retry_of_job_id = $1', [origin.jobId])).rowCount).toBe(0);
    });

    it('a stop between the failure of the job and recordFailure: no pending row, no job, no code check (round 9)', async () => {
      // The job failed (no failed event and no pending row exist yet: the failure path writes them later).
      const origin = await failedLineJob('wait-race');
      await pool.query('UPDATE agent_jobs SET completed_at = now() WHERE job_id = $1', [origin.jobId]);
      const { PendingTurnRepository } = await import('./pending-turn-repository.js');
      const store = new PendingTurnRepository(pool);
      expect(await agents.cancelConversationJobs(chatKey('wait-race'))).toHaveLength(1);
      expect(await statusOfJob(origin.jobId)).toBe('cancelled');
      const lineageKey = routeKeyFor({ accountId: 'account-A', chatType: 'direct', chatId: 'wait-race', provider: 'claude', sourceType: 'line' });
      expect(await store.recordFailure({ originJobId: origin.jobId, lineageKey, userText: 'work', provider: 'claude', sourceId: 'claude',
        hadToolActivity: false, hadEffectiveOutput: false, error: 'limit' })).toBe('cancelled');
      expect((await pool.query('SELECT 1 FROM agent_pending_turns WHERE origin_job_id = $1', [origin.jobId])).rowCount).toBe(0);
      expect(await agents.enqueueContinuation({ originJobId: origin.jobId, prompt: 'replay', workerInstanceId: workerId, controlEpoch })).toBeNull();
      expect((await pool.query('SELECT 1 FROM agent_jobs WHERE retry_of_job_id = $1', [origin.jobId])).rowCount).toBe(0);
    });

    it('a /new while a rate-limit retry waits: the timer creates no job, not even one of the new generation (round 8)', async () => {
      const origin = await rateLimitedLineJob('wait-new');
      const reset = await agents.resetGeneration({ ...sessionKey('wait-new', 'claude') });
      expect(reset.generation).toBe(1);
      expect(reset.cancelledJobIds).toContain(origin.jobId);
      expect(await statusOfJob(origin.jobId)).toBe('cancelled');
      expect(await agents.enqueueContinuation({ originJobId: origin.jobId, prompt: 'timer', workerInstanceId: workerId, controlEpoch })).toBeNull();
      expect((await pool.query("SELECT 1 FROM agent_jobs WHERE chat_id = 'wait-new' AND status IN ('queued', 'running')")).rowCount).toBe(0);
    });

    it('a pending quota row of the chat becomes superseded by a stop; the replay entry refuses it and the row stays final (round 8)', async () => {
      const origin = await failedLineJob('wait-row');
      const { PendingTurnRepository } = await import('./pending-turn-repository.js');
      const store = new PendingTurnRepository(pool);
      const row = (await store.recordFailure({ originJobId: origin.jobId, lineageKey: routeKeyFor({ accountId: 'account-A', chatType: 'direct', chatId: 'wait-row', provider: 'claude', sourceType: 'line' }),
        userText: 'work', provider: 'claude', sourceId: 'claude', hadToolActivity: false, hadEffectiveOutput: false, error: 'limit' }))!;
      expect(await waits(origin.jobId)).toBe(true);
      await agents.cancelConversationJobs(chatKey('wait-row'));
      expect((await store.get(row.pendingId))!.status).toBe('superseded');
      expect(await waits(origin.jobId)).toBe(false);
      expect(await store.claimSafe(row.pendingId, 'codex')).toBeNull();
      expect(await agents.enqueueContinuation({ originJobId: origin.jobId, prompt: 'replay', workerInstanceId: workerId, controlEpoch })).toBeNull();
      expect(await store.markCompleted(row.pendingId)).toBe(false);
      expect(await store.requireConfirmation(row.pendingId, 'x')).toBe(false);
      expect((await store.get(row.pendingId))!.status).toBe('superseded');
    });

    it('the UI stop and the UI new session cancel a waiting Agent room job the same way (round 8)', async () => {
      await agents.enqueueUiJob({ requestId: 'wait-ui', provider: 'claude', prompt: 'ui work', workspacePath: 'C:\\work' });
      const uiJob = (await pool.query("SELECT job_id FROM agent_jobs WHERE source_request_id = 'wait-ui'")).rows[0].job_id as string;
      await pool.query("UPDATE agent_jobs SET status = 'failed', completed_at = now() WHERE job_id = $1", [uiJob]);
      await pool.query(`INSERT INTO agent_events (job_id, event) VALUES ($1, '{"type":"failed","code":"PROVIDER_RATE_LIMITED","message":"m","retryable":true}'::jsonb)`, [uiJob]);
      expect(await waits(uiJob)).toBe(true);
      const cancelled = await agents.cancelConversationJobs(AGENT_ROOM_KEY);
      expect(cancelled.map((item) => item.jobId)).toContain(uiJob);
      expect(await agents.enqueueContinuation({ originJobId: uiJob, prompt: 'timer' })).toBeNull();
      await agents.enqueueUiJob({ requestId: 'wait-ui-2', provider: 'claude', prompt: 'ui work 2', workspacePath: 'C:\\work' });
      const second = (await pool.query("SELECT job_id FROM agent_jobs WHERE source_request_id = 'wait-ui-2'")).rows[0].job_id as string;
      await pool.query("UPDATE agent_jobs SET status = 'failed', completed_at = now() WHERE job_id = $1", [second]);
      await pool.query(`INSERT INTO agent_events (job_id, event) VALUES ($1, '{"type":"failed","code":"PROVIDER_RATE_LIMITED","message":"m","retryable":true}'::jsonb)`, [second]);
      const reset = await agents.resetGeneration({ ...AGENT_ROOM_KEY, provider: 'claude', sourceType: 'ui' });
      expect(reset.cancelledJobIds).toContain(second);
      expect(await agents.enqueueContinuation({ originJobId: second, prompt: 'timer' })).toBeNull();
    });
  });

  describe('account source row first (round 11)', () => {
    it('applyRoute takes the source row before any provider session row: while the removal holds the source, applyRoute waits holding no session row, and then stops with the removed-source error (no deadlock)', async () => {
      const chatId = 'route-source-first';
      await chat(chatId);
      const managed = await new AccountSourceRepository(pool).add({ provider: 'claude', label: 'source first' });
      const job = await lineJob(chatId);
      await agents.bindSession({ ...sessionKey(chatId, 'claude'), externalSessionId: 'ext-first', workspacePath: 'C:\\work', generation: 0 });
      await pool.query('UPDATE agent_sessions SET account_source_id = $3 WHERE chat_type = $1 AND chat_id = $2', ['direct', chatId, managed.sourceId]);
      const removal = await pool.connect();
      const probe = await pool.connect();
      try {
        // The first statement of AccountSourceRepository.remove: the source row FOR UPDATE.
        await removal.query('BEGIN');
        await removal.query('SELECT 1 FROM agent_account_sources WHERE source_id = $1 FOR UPDATE', [managed.sourceId]);
        let settled = false;
        const routing = agents.applyRoute({ jobId: job, sessionKey: sessionKey(chatId, 'claude'), sessionGeneration: 0, provider: 'claude', sourceId: managed.sourceId })
          .then(() => 'applied', (error: Error) => error.message).finally(() => { settled = true; });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(settled).toBe(false);
        // applyRoute holds no provider session row yet: the removal can lock and clear it (the second step of remove).
        await probe.query('BEGIN');
        await expect(probe.query("SELECT 1 FROM agent_sessions WHERE chat_type = 'direct' AND chat_id = $1 AND provider = 'claude' FOR UPDATE NOWAIT", [chatId])).resolves.toBeDefined();
        await probe.query('ROLLBACK');
        await removal.query('UPDATE agent_sessions SET account_source_id = NULL, external_session_id = NULL WHERE account_source_id = $1', [managed.sourceId]);
        await removal.query('DELETE FROM agent_account_sources WHERE source_id = $1', [managed.sourceId]);
        await removal.query('COMMIT');
        expect(await routing).toBe('Agent account source was removed');
      } finally {
        await removal.query('ROLLBACK').catch(() => undefined);
        await probe.query('ROLLBACK').catch(() => undefined);
        removal.release(); probe.release();
      }
    });
  });

  describe('one provider lock order (round 10)', () => {
    it('the order helper is the AgentProviderSchema.options order and sorts providers in it', () => {
      expect([...PROVIDER_LOCK_ORDER]).toEqual([...AgentProviderSchema.options]);
      expect((['agy', 'claude', 'codex'] as const).slice().sort(compareProviderLockOrder)).toEqual([...AgentProviderSchema.options]);
    });

    it('lockChatProviderSessions takes the first provider of the order first: while another transaction holds it, the stop holds no other row; no deadlock when that transaction then takes the second row', async () => {
      const chatId = 'lock-order-chat';
      const first = PROVIDER_LOCK_ORDER[0]!;
      const second = PROVIDER_LOCK_ORDER[1]!;
      for (const provider of PROVIDER_LOCK_ORDER) {
        await pool.query("INSERT INTO agent_sessions (chat_type, chat_id, provider, source_type) VALUES ('direct', $1, $2, 'line') ON CONFLICT DO NOTHING", [chatId, provider]);
      }
      const rowSql = (provider: string, suffix: string) => `SELECT 1 FROM agent_sessions WHERE chat_type = 'direct' AND chat_id = '${chatId}' AND provider = '${provider}' AND source_type = 'line' ${suffix}`;
      // The routing of a job (applyRoute) takes the rows in the lock order: the first row now, the second one later.
      const routing = await pool.connect();
      const stopping = await pool.connect();
      const probe = await pool.connect();
      try {
        await routing.query('BEGIN');
        await routing.query(rowSql(first, 'FOR UPDATE'));
        await stopping.query('BEGIN');
        let stopDone = false;
        const stop = agents.lockChatProviderSessions(stopping, { chatType: 'direct', chatId }).then(() => { stopDone = true; });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(stopDone).toBe(false);
        // The stop waits on the FIRST row and holds nothing else: the second row is free.
        await probe.query('BEGIN');
        await expect(probe.query(rowSql(second, 'FOR UPDATE NOWAIT'))).resolves.toBeDefined();
        await probe.query('ROLLBACK');
        // The routing takes the second row: no cycle, no deadlock error.
        await routing.query(rowSql(second, 'FOR UPDATE'));
        await routing.query('COMMIT');
        await stop;
        expect(stopDone).toBe(true);
        await stopping.query('COMMIT');
      } finally {
        await routing.query('ROLLBACK').catch(() => undefined);
        await stopping.query('ROLLBACK').catch(() => undefined);
        await probe.query('ROLLBACK').catch(() => undefined);
        routing.release(); stopping.release(); probe.release();
      }
    });
  });

  describe('each lock waits before it takes the next row (round 12)', () => {
    const first = PROVIDER_LOCK_ORDER[0]!;
    const second = PROVIDER_LOCK_ORDER[1]!;
    const wait = () => new Promise((resolve) => setTimeout(resolve, 300));

    it('applyRoute ensures and locks each provider row in turn: while another transaction holds the first row, the missing second row is not inserted yet', async () => {
      const chatId = 'route-ensure-then-lock';
      await chat(chatId);
      await pool.query("INSERT INTO agent_sessions (chat_type, chat_id, provider, source_type) VALUES ('direct', $1, $2, 'line')", [chatId, first]);
      const managed = await new AccountSourceRepository(pool).add({ provider: second, label: 'ensure then lock' });
      const job = await lineJob(chatId, { provider: first });
      const holder = await pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query("SELECT 1 FROM agent_sessions WHERE chat_type = 'direct' AND chat_id = $1 AND provider = $2 AND source_type = 'line' FOR UPDATE", [chatId, first]);
        let settled = false;
        const routing = agents.applyRoute({ jobId: job, sessionKey: sessionKey(chatId, first), sessionGeneration: 0, provider: second, sourceId: managed.sourceId })
          .finally(() => { settled = true; });
        await wait();
        expect(settled).toBe(false);
        expect(await sessionRow(chatId, second)).toBeUndefined();
        await holder.query('COMMIT');
        expect((await routing).switched).toBe(true);
        expect(await sessionRow(chatId, second)).toBeDefined();
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        holder.release();
      }
    });

    it('setJobAccountSource takes the source row before the job row', async () => {
      const chatId = 'job-source-first';
      await chat(chatId);
      const managed = await new AccountSourceRepository(pool).add({ provider: first, label: 'job source first' });
      const job = await lineJob(chatId, { provider: first });
      const removal = await pool.connect();
      const probe = await pool.connect();
      try {
        await removal.query('BEGIN');
        await removal.query('SELECT 1 FROM agent_account_sources WHERE source_id = $1 FOR UPDATE', [managed.sourceId]);
        let settled = false;
        const setting = agents.setJobAccountSource(job, managed.sourceId).finally(() => { settled = true; });
        await wait();
        expect(settled).toBe(false);
        await probe.query('BEGIN');
        await expect(probe.query('SELECT 1 FROM agent_jobs WHERE job_id = $1 FOR UPDATE NOWAIT', [job])).resolves.toBeDefined();
        await probe.query('ROLLBACK');
        await removal.query('ROLLBACK');
        await setting;
        expect(await agents.jobAccountSource(job)).toBe(managed.sourceId);
      } finally {
        await removal.query('ROLLBACK').catch(() => undefined);
        await probe.query('ROLLBACK').catch(() => undefined);
        removal.release(); probe.release();
      }
    });

    it('bindActiveJob takes the new job row before the pending row', async () => {
      const chatId = 'pending-bind-job-first';
      await chat(chatId);
      const origin = await lineJob(chatId, { provider: first });
      const next = await lineJob(chatId, { provider: first, status: 'queued' });
      const pendingId = randomUUID();
      await pool.query(
        `INSERT INTO agent_pending_turns (pending_id, origin_job_id, active_job_id, lineage_key, user_text, origin_provider, last_provider, status,
           had_tool_activity, had_effective_output, attempted_source_ids, attempt_count)
         VALUES ($1, $2, $2, $3, 'text', $4, $4, 'pending', false, false, '{}'::text[], 0)`, [pendingId, origin, `lineage-${pendingId}`, first]);
      const holder = await pool.connect();
      const probe = await pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM agent_jobs WHERE job_id = $1 FOR UPDATE', [next]);
        let settled = false;
        const binding = new PendingTurnRepository(pool).bindActiveJob(pendingId, next).finally(() => { settled = true; });
        await wait();
        expect(settled).toBe(false);
        await probe.query('BEGIN');
        await expect(probe.query('SELECT 1 FROM agent_pending_turns WHERE pending_id = $1 FOR UPDATE NOWAIT', [pendingId])).resolves.toBeDefined();
        await probe.query('ROLLBACK');
        await holder.query('ROLLBACK');
        expect(await binding).toBe(true);
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await probe.query('ROLLBACK').catch(() => undefined);
        holder.release(); probe.release();
      }
    });

    it('lockChatProviderSessions without the create option creates no row, even when the key has an account id (the stop path)', async () => {
      const chatId = 'stop-creates-no-rows';
      await chat(chatId);
      const stopping = await pool.connect();
      try {
        await stopping.query('BEGIN');
        await agents.lockChatProviderSessions(stopping, { accountId: 'account-A', chatType: 'direct', chatId } as { chatType: string; chatId: string });
        await stopping.query('COMMIT');
        for (const provider of PROVIDER_LOCK_ORDER) expect(await sessionRow(chatId, provider)).toBeUndefined();
      } finally {
        await stopping.query('ROLLBACK').catch(() => undefined);
        stopping.release();
      }
    });

    it('lockChatProviderSessions with the create option creates and locks every missing provider row (the close path)', async () => {
      const chatId = 'close-ensure-rows';
      await chat(chatId);
      const closing = await pool.connect();
      try {
        await closing.query('BEGIN');
        await agents.lockChatProviderSessions(closing, { chatType: 'direct', chatId }, { create: { accountId: 'account-A' } });
        for (const provider of PROVIDER_LOCK_ORDER) expect(await sessionRow(chatId, provider)).toBeUndefined();
        const own = await closing.query("SELECT provider FROM agent_sessions WHERE chat_type = 'direct' AND chat_id = $1 AND source_type = 'line'", [chatId]);
        expect(own.rows.map((row: { provider: string }) => row.provider).sort()).toEqual([...PROVIDER_LOCK_ORDER].sort());
        await closing.query('COMMIT');
        for (const provider of PROVIDER_LOCK_ORDER) expect(await sessionRow(chatId, provider)).toBeDefined();
      } finally {
        await closing.query('ROLLBACK').catch(() => undefined);
        closing.release();
      }
    });
  });
});
