import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createTestDatabase } from './test-database.js';
import { RoomActivationRepository } from './room-activation-repository.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

database('primary administrator replacement', () => {
  let pool: Awaited<ReturnType<typeof createTestDatabase>>['pool'];
  let close: () => Promise<void>;
  let repository: RoomActivationRepository;
  const suffix = randomUUID();
  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    repository = new RoomActivationRepository(pool);
  });

  afterAll(async () => close?.());

  async function fixture() {
    const id = randomUUID();
    const scope = { accountId: `activation-${id}`, chatType: 'group' as const, chatId: `room-${id}` };
    const adminUserId = `admin-user-${id}`;
    // The binding and its version belong to the Agent role: each fixture account takes the role and starts the binding again.
    await pool.query("UPDATE line_accounts SET product_role = NULL WHERE product_role = 'AGENT'");
    await pool.query("INSERT INTO line_accounts(account_id, product_role) VALUES ($1, 'AGENT')", [scope.accountId]);
    await pool.query('DELETE FROM account_administrators');
    await pool.query('DELETE FROM account_administrator_versions');
    await pool.query("INSERT INTO conversations(account_id, chat_type, chat_id) VALUES ($1, 'group', $2)", [scope.accountId, scope.chatId]);
    await repository.setPrimaryAdministrator(scope.accountId, `admin-${id}`, adminUserId, null);
    return { scope, adminUserId };
  }

  it('keeps the administrator binding and its version when the Agent account is deleted', async () => {
    const f = await fixture();
    await pool.query('DELETE FROM line_accounts WHERE account_id = $1', [f.scope.accountId]);
    expect((await pool.query("SELECT count(*) FROM account_administrator_versions WHERE agent_role = 'AGENT'")).rows[0].count).toBe('1');
  });

  it('stops the free mode of the account in the same transaction as an administrator change', async () => {
    const f = await fixture();
    // The free mode belongs to the Agent role: the change stops it when the account holds the role now.
    await pool.query("UPDATE line_accounts SET product_role = NULL WHERE product_role = 'AGENT'");
    await pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = $1", [f.scope.accountId]);
    await pool.query(
      `INSERT INTO room_free_mode(chat_type, chat_id, enabled_by, expires_at)
       VALUES ('group', $1, $2, clock_timestamp() + interval '1 hour')`, [f.scope.chatId, f.adminUserId]);
    expect(await repository.setPrimaryAdministrator(f.scope.accountId, `new-admin-${suffix}`, `new-user-${suffix}`, 1)).toEqual(expect.any(Number));
    expect((await pool.query('SELECT count(*) FROM room_free_mode WHERE chat_id = $1', [f.scope.chatId])).rows[0].count).toBe('0');
  });

  it('refuses a stale administrator version and keeps the free mode', async () => {
    const f = await fixture();
    await pool.query("UPDATE line_accounts SET product_role = NULL WHERE product_role = 'AGENT'");
    await pool.query("UPDATE line_accounts SET product_role = 'AGENT' WHERE account_id = $1", [f.scope.accountId]);
    await pool.query(
      `INSERT INTO room_free_mode(chat_type, chat_id, enabled_by, expires_at)
       VALUES ('group', $1, $2, clock_timestamp() + interval '1 hour')`, [f.scope.chatId, f.adminUserId]);
    expect(await repository.setPrimaryAdministrator(f.scope.accountId, `new-admin-${suffix}`, `new-user-${suffix}`, 99)).toBeNull();
    expect((await pool.query('SELECT count(*) FROM room_free_mode WHERE chat_id = $1', [f.scope.chatId])).rows[0].count).toBe('1');
  });
});
