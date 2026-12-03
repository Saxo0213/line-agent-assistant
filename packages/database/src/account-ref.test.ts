import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createTestDatabase } from './test-database.js';
import {
  currentRoleAccountId, currentRoleAccountSql, isCurrentRoleAccount, parseAccountRef, resolveAccountRef, resolveAccountRefs,
  resolveSendTarget, toAccountRef, toAccountRefs,
} from './account-ref.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

describe('parseAccountRef', () => {
  it('splits a role reference from a raw account id', () => {
    expect(parseAccountRef('role:AGENT')).toEqual({ kind: 'role', role: 'AGENT' });
    expect(parseAccountRef('role:PRIMARY_ADMIN')).toEqual({ kind: 'role', role: 'PRIMARY_ADMIN' });
    expect(parseAccountRef('role:OTHER')).toEqual({ kind: 'account', accountId: 'role:OTHER' });
    expect(parseAccountRef('acc-1')).toEqual({ kind: 'account', accountId: 'acc-1' });
  });

  it('accepts only a bind parameter in the role gate', () => {
    expect(currentRoleAccountSql('$2', 'AGENT')).toContain('ra.account_id = $2');
    expect(() => currentRoleAccountSql('1; DROP TABLE x', 'AGENT')).toThrow();
  });
});

database('account references (real database)', () => {
  let pool: Awaited<ReturnType<typeof createTestDatabase>>['pool'];
  let close: () => Promise<void>;
  const id = randomUUID().slice(0, 8);
  const agent = `ref-agent-${id}`;
  const formerAgent = `ref-former-${id}`;
  const admin = `ref-admin-${id}`;
  const plain = `ref-plain-${id}`;

  beforeAll(async () => {
    ({ pool, close } = await createTestDatabase());
    await pool.query("INSERT INTO line_accounts(account_id,product_role) VALUES ($1,'AGENT'), ($2,'PRIMARY_ADMIN')", [agent, admin]);
    await pool.query('INSERT INTO line_accounts(account_id) VALUES ($1), ($2)', [formerAgent, plain]);
    await pool.query(`INSERT INTO agent_account_lineage(account_id, sequence, retired_at)
      VALUES ($1, (SELECT COALESCE(max(sequence), 0) + 1 FROM agent_account_lineage), clock_timestamp())`, [formerAgent]);
    await pool.query("INSERT INTO conversations(account_id, chat_type, chat_id) VALUES ($1,'group','group-1'), ($2,'group','group-2'), ($1,'direct','peer-1')",
      [agent, plain]);
  });
  afterAll(async () => close?.());

  it('finds the account that holds a role, and skips a paused account with activeOnly', async () => {
    expect(await currentRoleAccountId(pool, 'AGENT')).toBe(agent);
    expect(await currentRoleAccountId(pool, 'PRIMARY_ADMIN')).toBe(admin);
    await pool.query("UPDATE line_accounts SET mode='PAUSED' WHERE account_id=$1", [admin]);
    expect(await currentRoleAccountId(pool, 'PRIMARY_ADMIN')).toBe(admin);
    expect(await currentRoleAccountId(pool, 'PRIMARY_ADMIN', { activeOnly: true })).toBeNull();
    await pool.query("UPDATE line_accounts SET mode=DEFAULT WHERE account_id=$1", [admin]);
  });

  it('resolves a reference to the current account id', async () => {
    expect(await resolveAccountRef(pool, 'role:AGENT')).toBe(agent);
    expect(await resolveAccountRef(pool, plain)).toBe(plain);
    expect(await resolveAccountRef(pool, `missing-${id}`)).toBeNull();
    expect(Object.fromEntries(await resolveAccountRefs(pool, ['role:AGENT', 'role:PRIMARY_ADMIN', `missing-${id}`]))).toEqual({
      'role:AGENT': agent, 'role:PRIMARY_ADMIN': admin, [`missing-${id}`]: null });
  });

  it('converts a live account id to its reference, and a former Agent id to role:AGENT', async () => {
    expect(await toAccountRef(pool, agent)).toBe('role:AGENT');
    expect(await toAccountRef(pool, formerAgent)).toBe('role:AGENT');
    expect(await toAccountRef(pool, admin)).toBe('role:PRIMARY_ADMIN');
    expect(await toAccountRef(pool, plain)).toBe(plain);
    expect(await toAccountRef(pool, `missing-${id}`)).toBe(`missing-${id}`);
    expect(Object.fromEntries(await toAccountRefs(pool, [agent, formerAgent, plain]))).toEqual({
      [agent]: 'role:AGENT', [formerAgent]: 'role:AGENT', [plain]: plain });
    // The database function gives the same reference as the code.
    const sql = await pool.query<{ ref: string }>('SELECT linejs_account_ref($1) AS ref', [formerAgent]);
    expect(sql.rows[0]?.ref).toBe('role:AGENT');
  });

  it('gates a live account by its current role', async () => {
    expect(await isCurrentRoleAccount(pool, agent, 'AGENT')).toBe(true);
    expect(await isCurrentRoleAccount(pool, formerAgent, 'AGENT')).toBe(false);
    expect(await isCurrentRoleAccount(pool, admin, 'AGENT')).toBe(false);
    const gate = (account: string) => pool.query(`SELECT 1 WHERE ${currentRoleAccountSql('$1', 'AGENT')}`, [account]);
    expect((await gate(agent)).rowCount).toBe(1);
    expect((await gate(admin)).rowCount).toBe(0);
  });

  it('resolves a stored send target to the live account that has the chat', async () => {
    expect(await resolveSendTarget(pool, { accountId: 'role:AGENT', chatType: 'group', chatId: 'group-1' }))
      .toEqual({ accountId: agent, chatType: 'group', chatId: 'group-1' });
    expect(await resolveSendTarget(pool, { accountId: 'role:AGENT', chatType: 'direct', chatId: 'peer-1' }))
      .toEqual({ accountId: agent, chatType: 'direct', chatId: 'peer-1' });
    expect(await resolveSendTarget(pool, { accountId: plain, chatType: 'group', chatId: 'group-2' }))
      .toEqual({ accountId: plain, chatType: 'group', chatId: 'group-2' });
    // A missing chat, the chat of another account, a local room and an unknown chat type give null.
    expect(await resolveSendTarget(pool, { accountId: 'role:AGENT', chatType: 'group', chatId: 'no-such-chat' })).toBeNull();
    expect(await resolveSendTarget(pool, { accountId: 'role:AGENT', chatType: 'group', chatId: 'group-2' })).toBeNull();
    expect(await resolveSendTarget(pool, { accountId: 'role:AGENT', chatType: 'group', chatId: '__local_agent_room__' })).toBeNull();
    expect(await resolveSendTarget(pool, { accountId: 'role:AGENT', chatType: 'square', chatId: 'group-1' })).toBeNull();
    expect(await resolveSendTarget(pool, { accountId: `missing-${id}`, chatType: 'group', chatId: 'group-1' })).toBeNull();
  });

  it('refuses a send target of role:AGENT when the Agent account cannot write', async () => {
    await pool.query("UPDATE line_accounts SET connection_mode='OFFLINE' WHERE account_id=$1", [agent]);
    try {
      expect(await resolveSendTarget(pool, { accountId: 'role:AGENT', chatType: 'group', chatId: 'group-1' })).toBeNull();
    } finally { await pool.query('UPDATE line_accounts SET connection_mode=DEFAULT WHERE account_id=$1', [agent]); }
  });
});
