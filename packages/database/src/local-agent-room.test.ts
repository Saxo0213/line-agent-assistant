import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOCAL_AGENT_ROOM_CHAT_ID } from '@line-agent/contracts';
import { AccountRepository } from './account-repository.js';
import { SettingsRepository } from './settings-repository.js';
import { createTestDatabase, type TestDatabase } from './test-database.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

database('local Agent room invariant', () => {
  let db: TestDatabase;
  beforeAll(async () => { db = await createTestDatabase(); });
  afterAll(async () => { await db?.close(); });

  it('creates the reserved local-only conversation with every account', async () => {
    await new AccountRepository(db.pool).ensureAccount('account-a', 'Account A');
    const result = await db.pool.query<{ title: string }>(
      `SELECT title FROM conversations
       WHERE account_id=$1 AND chat_type='direct' AND chat_id=$2`,
      ['account-a', LOCAL_AGENT_ROOM_CHAT_ID],
    );
    expect(result.rows).toEqual([{ title: 'Agent 室' }]);
    // The room is on by default for the Agent role (agent_chat_settings has no row for it).
    await db.pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = 'account-a'");
    expect(await new SettingsRepository(db.pool).getConversationAgent({ accountId: 'account-a', chatType: 'direct', chatId: LOCAL_AGENT_ROOM_CHAT_ID }))
      .toEqual({ enabled: true, provider: null });
  });
});
