import type { Pool, PoolClient } from 'pg';
import { parseRoleScope, roleScope, type ProductRole } from './managed-mcp-scopes.js';

/**
 * Account references of the Agent layer (see docs/design/agent-role-binding.md).
 * A reference is "role:AGENT", "role:PRIMARY_ADMIN" or the raw id of an account that has no role.
 * An Agent-layer row never stores the id of a current or former Agent account. It stores a reference
 * and resolves it to a live account at the time of the LINE read or send.
 */
type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export type { ProductRole };
export type ParsedAccountRef = { kind: 'role'; role: ProductRole } | { kind: 'account'; accountId: string };

/** Chat types that the Agent can write to. Same list as SEND_CHAT_TYPES in message-repository.ts. */
const SEND_CHAT_TYPES: readonly string[] = ['direct', 'group', 'room', 'community'];
const LOCAL_AGENT_ROOM_ID = '__local_agent_room__';

/** Split a reference into a role or a raw account id. Reuses the role parser of managed-mcp-scopes.ts. */
export function parseAccountRef(ref: string): ParsedAccountRef {
  const role = parseRoleScope(ref);
  return role ? { kind: 'role', role } : { kind: 'account', accountId: ref };
}

/**
 * The id of the account that holds the role now, or null.
 * activeOnly skips a paused account (same filter as the MCP token resolution in mcp-token-repository.ts).
 */
export async function currentRoleAccountId(queryable: Queryable, role: ProductRole,
  options: { activeOnly?: boolean } = {}): Promise<string | null> {
  const result = await queryable.query<{ account_id: string }>(
    `SELECT account_id FROM line_accounts
     WHERE product_role = $1${options.activeOnly ? " AND mode <> 'PAUSED'" : ''}
     ORDER BY account_id ASC LIMIT 1`, [role]);
  return result.rows[0]?.account_id ?? null;
}

/** The current account id of a reference, or null. A raw id resolves to itself when the account exists. */
export async function resolveAccountRef(queryable: Queryable, ref: string,
  options: { activeOnly?: boolean } = {}): Promise<string | null> {
  const parsed = parseAccountRef(ref);
  if (parsed.kind === 'role') return currentRoleAccountId(queryable, parsed.role, options);
  const result = await queryable.query(
    `SELECT 1 FROM line_accounts WHERE account_id = $1${options.activeOnly ? " AND mode <> 'PAUSED'" : ''}`, [parsed.accountId]);
  return result.rowCount ? parsed.accountId : null;
}

/** Resolve many references. The map has one entry for each distinct input reference. */
export async function resolveAccountRefs(queryable: Queryable, refs: readonly string[],
  options: { activeOnly?: boolean } = {}): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (const ref of new Set(refs)) out.set(ref, await resolveAccountRef(queryable, ref, options));
  return out;
}

const refOf = (accountId: string, role: ProductRole | null, inLineage: boolean): string =>
  role === 'AGENT' || inLineage ? roleScope('AGENT')
    : role === 'PRIMARY_ADMIN' ? roleScope('PRIMARY_ADMIN') : accountId;

/**
 * The reference of a live account id. A role holder gives its role reference. A former Agent
 * (a row in agent_account_lineage) gives role:AGENT. Any other account gives its raw id.
 */
export async function toAccountRef(queryable: Queryable, accountId: string): Promise<string> {
  return (await toAccountRefs(queryable, [accountId])).get(accountId) ?? accountId;
}

/** Convert many account ids. The map has one entry for each distinct input id. */
export async function toAccountRefs(queryable: Queryable, accountIds: readonly string[]): Promise<Map<string, string>> {
  const ids = [...new Set(accountIds)];
  const out = new Map<string, string>(ids.map((id) => [id, id]));
  if (ids.length === 0) return out;
  const rows = await queryable.query<{ account_id: string; product_role: ProductRole | null; in_lineage: boolean }>(
    `SELECT a.account_id, a.product_role,
            EXISTS (SELECT 1 FROM agent_account_lineage l WHERE l.account_id = a.account_id) AS in_lineage
     FROM line_accounts a WHERE a.account_id = ANY($1::text[])`, [ids]);
  for (const row of rows.rows) out.set(row.account_id, refOf(row.account_id, row.product_role, row.in_lineage));
  return out;
}

/**
 * The reference under which a store keyed by account reference holds the rows of a live account, or null when the account has no
 * right to them. A role reference needs the account to hold the role now (a former Agent gives null). A raw id gives itself.
 * Use it on the read side and on the write side of such a store, so no caller compares a stored id with the current Agent id.
 */
export async function activeAccountRef(queryable: Queryable, accountId: string): Promise<string | null> {
  const ref = await toAccountRef(queryable, accountId);
  const parsed = parseAccountRef(ref);
  if (parsed.kind === 'account') return ref;
  return await isCurrentRoleAccount(queryable, accountId, parsed.role) ? ref : null;
}

/** True when the account holds the role now. This is the gate of a read of an Agent-only store on a live account. */
export async function isCurrentRoleAccount(queryable: Queryable, accountId: string, role: ProductRole): Promise<boolean> {
  const result = await queryable.query('SELECT 1 FROM line_accounts WHERE account_id = $1 AND product_role = $2', [accountId, role]);
  return (result.rowCount ?? 0) > 0;
}

/**
 * SQL condition (no leading keyword): the account in the bind parameter (for example "$1") holds the role now.
 * Put it in the WHERE of a read of an Agent-only store, so Primary Admin monitor traffic never uses Agent data.
 */
export function currentRoleAccountSql(param: string, role: ProductRole): string {
  if (!/^\$[1-9][0-9]*$/.test(param)) throw new Error('currentRoleAccountSql needs a bind parameter such as $1.');
  if (parseRoleScope(roleScope(role)) !== role) throw new Error('Unknown product role.');
  return `EXISTS (SELECT 1 FROM line_accounts ra WHERE ra.account_id = ${param} AND ra.product_role = '${role}')`;
}

/**
 * The live target of a stored send target (accountId is a reference). Returns null when the reference has no live account,
 * the account cannot write (role:AGENT needs connection_mode SYSTEM_LOGIN, as findAgentSendAccount) or the account has no such
 * chat (same check as getSendTarget). A null result means send_target_invalid.
 */
export async function resolveSendTarget(queryable: Queryable,
  target: { accountId: string; chatType: string; chatId: string }):
  Promise<{ accountId: string; chatType: 'direct' | 'group' | 'room'; chatId: string } | null> {
  const parsed = parseAccountRef(target.accountId);
  let accountId: string | null;
  if (parsed.kind === 'role' && parsed.role === 'AGENT') {
    const result = await queryable.query<{ account_id: string }>(
      "SELECT account_id FROM line_accounts WHERE product_role = 'AGENT' AND connection_mode = 'SYSTEM_LOGIN' LIMIT 1");
    accountId = result.rows[0]?.account_id ?? null;
  } else {
    accountId = await resolveAccountRef(queryable, target.accountId);
  }
  if (accountId === null) return null;
  if (!SEND_CHAT_TYPES.includes(target.chatType) || target.chatId === LOCAL_AGENT_ROOM_ID) return null;
  const chat = await queryable.query<{ chat_type: 'direct' | 'group' | 'room' }>(
    'SELECT chat_type FROM conversations WHERE account_id = $1 AND chat_type = $2 AND chat_id = $3',
    [accountId, target.chatType, target.chatId]);
  const row = chat.rows[0];
  return row ? { accountId, chatType: row.chat_type, chatId: target.chatId } : null;
}
