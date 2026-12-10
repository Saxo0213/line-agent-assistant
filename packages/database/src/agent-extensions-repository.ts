import { randomUUID } from 'node:crypto';
import {
  AGENT_MCP_MAX_CHATS_PER_SERVER, AGENT_MCP_MAX_SERVERS, AGENT_MCP_SECRET_MASK, AgentExtensionToolsSchema, AgentMcpServerChatSchema,
  AgentMcpServerDefinitionSchema, AgentMcpServerInputSchema, DEFAULT_AGENT_EXTENSION_TOOLS, SaveMcpServerToolInputSchema,
  type AgentExtensionScope, type AgentExtensionTools, type AgentMcpAuth, type AgentMcpOAuthStatus, type AgentMcpImportSource, type AgentMcpServerChat, type AgentMcpServerDefinition,
  type AgentMcpServerInput, type AgentMcpServerOverview, type AgentMcpServerSummary, type AgentMcpSource, type AgentRunExtensions,
} from '@line-agent/contracts';
import type { Pool } from 'pg';
import { withBoundedTransaction, type BoundedTransactionClient } from './bounded-transaction.js';

export const AGENT_EXTENSION_TOOLS_KEY = 'agent_extension_tools';

/** Seals and opens secret text. Main supplies an OS-bound implementation (Windows DPAPI); tests supply a fake. */
export interface SecretCodec {
  seal(plain: string): Promise<string>;
  open(sealed: string): Promise<string>;
}

export type AgentExtensionsErrorCode = 'NAME_TAKEN' | 'NOT_FOUND' | 'LIMIT' | 'INVALID' | 'AWAITING_CONFIRMATION' | 'CONFLICT';
export class AgentExtensionsError extends Error {
  constructor(public readonly code: AgentExtensionsErrorCode, message: string) { super(message); this.name = 'AgentExtensionsError'; }
}

/** Thrown inside the write transaction of `changeOAuth` when `shouldApply` turns false: the transaction rolls back and the call returns null. */
class OAuthWriteSkipped extends Error { constructor() { super('The OAuth write was skipped.'); this.name = 'OAuthWriteSkipped'; } }

interface Row {
  id: string; name: string; transport: 'stdio' | 'http'; command: string | null; args: string[]; url: string | null;
  env_keys: string[]; header_keys: string[]; secrets_cipher: string | null; enabled: boolean; source: AgentMcpSource; providers: ('claude' | 'codex')[];
  awaiting_confirmation: boolean; auth: AgentMcpAuth;
}

/** What Main learned about the authorization server of an `oauth` server. Kept so a refresh and a revoke need no new discovery. */
export interface McpOAuthServerMetadata { issuer: string; tokenEndpoint: string; revocationEndpoint?: string }
/** The public client that dynamic registration returned, with the redirect URI it was registered for. */
export interface McpOAuthRegistration { issuer: string; clientId: string; redirectUri: string }
export interface McpOAuthTokens { accessToken: string; refreshToken?: string; /** Epoch milliseconds. */ expiresAt?: number; scope?: string }
/**
 * Everything of one OAuth login. It lives only inside `secrets_cipher` (sealed). `needsRelogin`: the refresh failed for good.
 * `notified`: the Primary Admin got the 1:1 notice for the present problem, so no second notice is sent.
 */
export interface McpOAuthState {
  /** Changes with every login. A token write of a refresh applies only to the revision that the refresh started from. */
  revision?: string;
  authorizationServer?: McpOAuthServerMetadata;
  registration?: McpOAuthRegistration;
  /** The resource (RFC 8707) that the tokens are for. */
  resource?: string;
  tokens?: McpOAuthTokens;
  needsRelogin?: boolean;
  notified?: boolean;
}
/** The server that the OAuth client works on, as a hook of `resolveForRun` receives it. */
export interface McpOAuthServerRef { id: string; name: string; url: string }
/** An access token with the MCP URL that it belongs to. The job loads the server only when that URL is still the URL of the row it read. */
export interface McpOAuthTokenGrant { accessToken: string; url: string }
/** Returns the access token of the server (refreshed when needed), or null when the server must not load. */
export type McpOAuthTokenProvider = (server: McpOAuthServerRef) => Promise<McpOAuthTokenGrant | null>;
/** The deleted `oauth` server, as it was before the delete (for the revocation). */
export interface DeletedOAuthServer extends McpOAuthServerRef { oauth: McpOAuthState }

/** An access token is refreshed when it expires within this time. */
export const OAUTH_REFRESH_MARGIN_MS = 5 * 60 * 1000;
/**
 * The one rule for "this `oauth` server can load in a run": a token is stored, the state is not "relogin", and the token is either still
 * good for more than the refresh margin or can be refreshed (a refresh token exists). Job preparation and `chatServerNames` both use it.
 */
export function oauthCanLoad(state: McpOAuthState | undefined, nowMs: number): boolean {
  const tokens = state?.tokens;
  if (!tokens || state?.needsRelogin) return false;
  return tokens.expiresAt === undefined || tokens.expiresAt - nowMs > OAUTH_REFRESH_MARGIN_MS || Boolean(tokens.refreshToken);
}

const oauthStatusOf =(state: McpOAuthState | undefined): AgentMcpOAuthStatus =>
  state?.needsRelogin ? 'relogin_required' : state?.tokens ? 'logged_in' : 'login_required';
const isAuthorizationHeader = (key: string): boolean => key.toLowerCase() === 'authorization';

interface Secrets { env: Record<string, string>; headers: Record<string, string>; oauth?: McpOAuthState }
/** A secrets map without a prototype, so a key such as `constructor` or `__proto__` is never read from an inherited property. */
const nullProto = (values?: Record<string, string>): Record<string, string> => Object.assign(Object.create(null) as Record<string, string>, values ?? {});
/** Tries of one edit when the row changes between the read and the locked write. */
const UPDATE_ATTEMPTS = 3;
/** Who saves for the Agent and from which chat. */
interface AgentWriteContext { actor: string; chat: AgentMcpRequestChat | null }
const COLUMNS = 'id, name, transport, command, args, url, env_keys, header_keys, secrets_cipher, enabled, source, providers, awaiting_confirmation, auth';

const mask = (keys: string[]): Record<string, typeof AGENT_MCP_SECRET_MASK> => Object.fromEntries(keys.map((key) => [key, AGENT_MCP_SECRET_MASK]));
function summarize(row: Row, keysToFill: string[] = [], oauth?: McpOAuthState): AgentMcpServerSummary {
  return {
    id: row.id, name: row.name, transport: row.transport, ...(row.command === null ? {} : { command: row.command }), args: row.args,
    env: mask(row.env_keys), ...(row.url === null ? {} : { url: row.url }), headers: mask(row.header_keys), auth: row.auth,
    ...(row.auth === 'oauth' ? { oauthStatus: oauthStatusOf(oauth) } : {}),
    enabled: row.enabled, source: row.source, providers: row.providers, awaitingConfirmation: row.awaiting_confirmation, keysToFill,
  };
}

/** The chat that an Agent job came from. Only a LINE chat job has one. */
export interface AgentMcpRequestChat { accountId: string; chatType: 'direct' | 'group' | 'room' | 'community'; chatId: string }
/** What happened to the chat binding of a saved server: bound now, already bound, no chat, a community chat, or the 512 limit. */
export type AgentMcpBindOutcome = 'bound' | 'already_bound' | 'no_chat' | 'community' | 'limit';
/** The result of confirming one server. `needs_secrets` lists the key names that still have no value. */
export type AgentMcpConfirmOutcome =
  | { outcome: 'not_found' }
  | { outcome: 'not_awaiting'; name: string }
  | { outcome: 'needs_secrets'; name: string; keys: string[] }
  | { outcome: 'needs_login'; name: string }
  | { outcome: 'changed'; name: string }
  | { outcome: 'confirmed'; server: AgentMcpServerSummary };

const AUDIT_NO_ACCOUNT = 'system';
/** Writes one MCP_EXTENSION audit row. The detail holds names and key names only: never a secret value. */
async function auditExtension(client: BoundedTransactionClient, actor: string, accountId: string | null, detail: Record<string, unknown>): Promise<void> {
  await client.query(
    `INSERT INTO agent_permission_audit (account_id, subject_kind, subject_mid, permission, new_version, actor, audit_kind, detail)
     VALUES ($1, 'EVERYONE', NULL, 'mcp_extension', 1, $2, 'MCP_EXTENSION', $3::jsonb)`,
    [accountId ?? AUDIT_NO_ACCOUNT, actor, JSON.stringify(detail)]);
}
const chatDetail = (chat: AgentMcpRequestChat | null): Record<string, unknown> => chat ? { chatType: chat.chatType, chatId: chat.chatId } : {};

/**
 * Serializes every path that creates a server (manual save, local import, startup detection, Agent proposal approval), so the
 * 32-server count and the insert are one step. A transaction-level advisory lock: it ends with the transaction.
 */
export async function lockServerCreation(client: BoundedTransactionClient): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('agent_mcp_servers:create'))`);
}

/** The chat that a /extension command or a run works in. */
export interface AgentMcpChatKey { accountId: string; chatType: string; chatId: string }
/** An enabled server, with the flag that says whether the chat loads it. */
export interface AgentMcpChatServer { id: string; name: string; loaded: boolean }

interface ChatRow { account_id: string; chat_type: AgentMcpServerChat['chatType']; chat_id: string }
const toChat = (row: ChatRow): AgentMcpServerChat => ({ accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id });
const chatKeyText = (key: AgentMcpChatKey): string => JSON.stringify([key.accountId, key.chatType, key.chatId]);

type BindingAuditAction = 'bind' | 'unbind' | 'unbind_all';
/** Writes one MCP_EXTENSION audit row. System actors keep the chat inside `detail` because the chat columns need a USER subject. */
async function auditBinding(client: BoundedTransactionClient, key: AgentMcpChatKey, actor: string, action: BindingAuditAction,
  serverName: string): Promise<void> {
  const userActor = !actor.startsWith('system:');
  await client.query(
    `INSERT INTO agent_permission_audit (account_id, subject_kind, subject_mid, chat_type, chat_id, permission, new_version, actor, audit_kind, detail)
     VALUES ($1, $2, $3, $4, $5, 'mcp_extension', 1, $6, 'MCP_EXTENSION', $7::jsonb)`,
    [key.accountId, userActor ? 'USER' : 'EVERYONE', userActor ? actor : null, userActor ? key.chatType : null, userActor ? key.chatId : null,
      actor, JSON.stringify({ action, server: serverName, chatType: key.chatType, chatId: key.chatId })]);
}

export class AgentExtensionsRepository {
  constructor(private readonly pool: Pool, private readonly codec: SecretCodec) {}

  async list(): Promise<AgentMcpServerSummary[]> {
    const result = await this.pool.query<Row>(`SELECT ${COLUMNS} FROM agent_mcp_servers ORDER BY name`);
    return Promise.all(result.rows.map((row) => this.toSummary(row)));
  }

  /** The key names that have no sealed value. Only a server that waits for confirmation can have them; an unreadable seal counts as all keys. */
  private fillKeys(row: Row, secrets: Secrets | null): string[] {
    if (!row.awaiting_confirmation) return [];
    if (!secrets) return [...row.env_keys, ...row.header_keys];
    return [...row.env_keys.filter((key) => !Object.hasOwn(secrets.env, key)), ...row.header_keys.filter((key) => !Object.hasOwn(secrets.headers, key))];
  }

  /** The opened secrets, or null when the row has no use for them or they cannot be opened. Only a waiting server or an `oauth` server needs them for a summary. */
  private async secretsForView(row: Row): Promise<Secrets | null> {
    if (!row.awaiting_confirmation && row.auth !== 'oauth') return null;
    try { return await this.open(row); } catch { return null; }
  }

  private async keysToFill(row: Row): Promise<string[]> { return this.fillKeys(row, await this.secretsForView(row)); }

  private async toSummary(row: Row): Promise<AgentMcpServerSummary> {
    const secrets = await this.secretsForView(row);
    return summarize(row, this.fillKeys(row, secrets), secrets?.oauth);
  }

  /** The stored servers as the Agent tools show them: key names, the number of bound chats, no value. */
  async listOverview(): Promise<AgentMcpServerOverview[]> {
    const result = await this.pool.query<Row & { chat_count: string }>(
      `SELECT ${COLUMNS.split(', ').map((column) => `s.${column}`).join(', ')},
         (SELECT count(*) FROM agent_mcp_server_chats c WHERE c.server_id = s.id) AS chat_count
       FROM agent_mcp_servers s ORDER BY s.name`);
    return Promise.all(result.rows.map((row) => this.toOverview(row, Number(row.chat_count))));
  }

  private async toOverview(row: Row, chatCount: number): Promise<AgentMcpServerOverview> {
    return {
      name: row.name, transport: row.transport, ...(row.command === null ? {} : { command: row.command }), args: row.args,
      ...(row.url === null ? {} : { url: row.url }), providers: row.providers, enabled: row.enabled, source: row.source,
      envKeys: row.env_keys, headerKeys: row.header_keys, auth: row.auth, chatCount, awaitingConfirmation: row.awaiting_confirmation,
      keysToFill: await this.keysToFill(row),
    };
  }

  async names(): Promise<Set<string>> {
    const result = await this.pool.query<{ name: string }>('SELECT name FROM agent_mcp_servers');
    return new Set(result.rows.map((row) => row.name));
  }

  /** Creates a server (no `id`) or edits one (`id`). On edit, an empty env/header value keeps the stored value. */
  async save(rawInput: AgentMcpServerInput, source: AgentMcpSource = 'manual'): Promise<AgentMcpServerSummary> {
    const parsed = AgentMcpServerInputSchema.safeParse(rawInput);
    if (!parsed.success) throw new AgentExtensionsError('INVALID', 'The MCP server definition is invalid.');
    return (await this.write(parsed.data, source, null)).server;
  }

  /**
   * The one write path of a manual save and of an Agent save. `agent` set: the server is written disabled and awaiting confirmation, a key
   * with an empty value (and no stored value) is kept as "to fill" (its name is stored, its value is not), a key that the input omits keeps its
   * name and value, and the server write, the chat binding and the save audit commit in one transaction. The secrets are sealed before the transaction.
   */
  private async write(input: AgentMcpServerInput, source: AgentMcpSource, agent: AgentWriteContext | null):
    Promise<{ server: AgentMcpServerSummary; created: boolean; binding: AgentMcpBindOutcome }> {
    if (input.id) return this.update(input.id, input, source, agent);
    const filled = (values: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== ''));
    const cipher = await this.seal({ env: filled(input.env), headers: filled(input.headers) });
    return withBoundedTransaction(this.pool, async (client) => {
      await lockServerCreation(client);
      await this.assertRoom(client);
      const server = await this.insert(client, input, source, cipher, agent !== null);
      return { server, created: true, binding: agent ? await this.finishAgentWrite(client, server, agent, true) : 'no_chat' as const };
    });
  }

  /** Inside the write transaction of an Agent save: binds the request chat, then writes the save audit row. */
  private async finishAgentWrite(client: BoundedTransactionClient, server: AgentMcpServerSummary, agent: AgentWriteContext, created: boolean): Promise<AgentMcpBindOutcome> {
    const binding = agent.chat ? await this.bindRequestChat(client, server, agent.chat, agent.actor) : 'no_chat';
    await auditExtension(client, agent.actor, agent.chat?.accountId ?? null, {
      action: created ? 'create' : 'update', server: server.name, transport: server.transport, envKeys: Object.keys(server.env),
      headerKeys: Object.keys(server.headers), keysToFill: server.keysToFill, binding, ...chatDetail(agent.chat) });
    return binding;
  }

  /**
   * An Agent save (section "Agent 登記"): the name finds the server, a new name creates one. The server is written disabled with
   * `awaiting_confirmation` and source 'agent'; the request chat gets a binding (direct, group, room; 512 per server). One audit row
   * for the save and one for a new binding, with names and key names only. Throws AgentExtensionsError (INVALID, NAME_TAKEN, LIMIT, NOT_FOUND).
   */
  async saveFromAgent(raw: unknown, actor: string, chat: AgentMcpRequestChat | null):
    Promise<{ server: AgentMcpServerSummary; created: boolean; binding: AgentMcpBindOutcome }> {
    const parsed = SaveMcpServerToolInputSchema.safeParse(raw);
    if (!parsed.success) throw new AgentExtensionsError('INVALID', 'The MCP server definition is invalid.');
    const existing = (await this.pool.query<{ id: string; auth: AgentMcpAuth }>('SELECT id, auth FROM agent_mcp_servers WHERE name = $1', [parsed.data.name])).rows[0];
    // A value that the Agent leaves out keeps the stored value: an http server that is already `oauth` stays `oauth`.
    const auth: AgentMcpAuth = parsed.data.auth ?? (parsed.data.transport === 'http' && existing ? existing.auth : 'headers');
    return this.write({ ...parsed.data, auth, ...(existing ? { id: existing.id } : {}), enabled: false }, 'agent', { actor, chat });
  }

  /** Binds the request chat inside the caller's transaction (the server row is already locked or new). */
  private async bindRequestChat(client: BoundedTransactionClient, server: AgentMcpServerSummary, chat: AgentMcpRequestChat, actor: string): Promise<AgentMcpBindOutcome> {
    if (chat.chatType === 'community') return 'community';
    const bound = await client.query(
      'SELECT 1 FROM agent_mcp_server_chats WHERE server_id = $1 AND account_id = $2 AND chat_type = $3 AND chat_id = $4',
      [server.id, chat.accountId, chat.chatType, chat.chatId]);
    if ((bound.rowCount ?? 0) > 0) return 'already_bound';
    const count = Number((await client.query<{ count: string }>('SELECT count(*) FROM agent_mcp_server_chats WHERE server_id = $1', [server.id])).rows[0]?.count ?? 0);
    if (count >= AGENT_MCP_MAX_CHATS_PER_SERVER) return 'limit';
    await client.query('INSERT INTO agent_mcp_server_chats (server_id, account_id, chat_type, chat_id, created_by) VALUES ($1, $2, $3, $4, $5)',
      [server.id, chat.accountId, chat.chatType, chat.chatId, actor]);
    await auditExtension(client, actor, chat.accountId, { action: 'bind', server: server.name, chatType: chat.chatType, chatId: chat.chatId });
    return 'bound';
  }

  /**
   * Creates a server from a local import and records its source entry as seen, in one transaction: both rows exist or neither.
   * The input must not carry an `id`. Returns null when `shouldStop` became true before the insert (nothing is written).
   */
  async saveImported(rawInput: AgentMcpServerInput, source: AgentMcpImportSource, sourceName: string,
    shouldStop?: () => boolean): Promise<AgentMcpServerSummary | null> {
    const parsed = AgentMcpServerInputSchema.safeParse(rawInput);
    if (!parsed.success || parsed.data.id) throw new AgentExtensionsError('INVALID', 'The MCP server definition is invalid.');
    const input = parsed.data;
    // The secrets are sealed before the transaction starts, so the sealing time does not use the transaction deadline.
    const cipher = await this.seal({ env: input.env, headers: input.headers });
    // `shouldStop` is checked after the seal and again inside the transaction. When it is true nothing is written and the result is null.
    if (shouldStop?.()) return null;
    return withBoundedTransaction(this.pool, async (client) => {
      await lockServerCreation(client);
      await this.assertRoom(client);
      // The last statement before the first insert: nothing that can wait follows it.
      if (shouldStop?.()) return null;
      const summary = await this.insert(client, input, source, cipher);
      await client.query(
        'INSERT INTO agent_mcp_import_seen (source, source_name) VALUES ($1, $2) ON CONFLICT (source, source_name) DO NOTHING', [source, sourceName]);
      return summary;
    });
  }

  /** Throws LIMIT when the server table is full. */
  private async assertRoom(runner: BoundedTransactionClient): Promise<void> {
    const count = Number((await runner.query<{ count: string }>('SELECT count(*) FROM agent_mcp_servers')).rows[0]?.count ?? 0);
    if (count >= AGENT_MCP_MAX_SERVERS) throw new AgentExtensionsError('LIMIT', 'Too many MCP servers.');
  }

  private async insert(runner: BoundedTransactionClient, input: AgentMcpServerInput, source: AgentMcpSource, cipher: string | null,
    awaiting = false): Promise<AgentMcpServerSummary> {
    try {
      const result = await runner.query<Row>(
        `INSERT INTO agent_mcp_servers (id, name, transport, command, args, url, env_keys, header_keys, secrets_cipher, enabled, source, providers, awaiting_confirmation, auth)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8::jsonb, $9, $10, $11, $12::jsonb, $13, $14) RETURNING ${COLUMNS}`,
        [randomUUID(), input.name, input.transport, input.command ?? null, JSON.stringify(input.args), input.url ?? null,
          JSON.stringify(Object.keys(input.env)), JSON.stringify(Object.keys(input.headers)), cipher, awaiting ? false : input.enabled, source,
          JSON.stringify(input.providers), awaiting, input.auth]);
      // A new server holds no sealed value for an empty key, so the keys to fill come from the input (no decryption inside the transaction).
      const empty = (values: Record<string, string>): string[] => Object.entries(values).filter(([, value]) => value === '').map(([key]) => key);
      return summarize(result.rows[0]!, awaiting ? [...empty(input.env), ...empty(input.headers)] : []);
    } catch (error) { throw this.translate(error); }
  }

  /**
   * Edits one server. An empty value keeps the stored value. A key that has no stored value stays "to fill" when the Agent saves it
   * or when the server already waits for confirmation with that key to fill; any other empty new key is INVALID.
   * A server that waits for confirmation stays disabled and waiting; an Agent save puts the server in that state and sets its source to 'agent'.
   */
  private async update(id: string, input: AgentMcpServerInput, source: AgentMcpSource, agent: AgentWriteContext | null):
    Promise<{ server: AgentMcpServerSummary; created: boolean; binding: AgentMcpBindOutcome }> {
    // Read, open and seal outside the transaction; the transaction then locks the row and writes only when the row is unchanged since the read.
    // The awaiting and enabled values come from the locked row. A changed row means a retry from the read.
    for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt += 1) {
      const current = (await this.pool.query<Row & { stamp: string }>(`SELECT ${COLUMNS}, updated_at::text AS stamp FROM agent_mcp_servers WHERE id = $1`, [id])).rows[0];
      if (!current) throw new AgentExtensionsError('NOT_FOUND', 'The MCP server no longer exists.');
      const stored = await this.open(current).catch((error: unknown) => {
        // Unreadable secrets: the edit goes on only when the input gives a non-empty value for every key that the result keeps
        // (the stored key names too for an Agent save). Otherwise nothing is written and the decryption error goes up.
        const kept = (next: Record<string, string>, storedKeys: string[], used: boolean): string[] =>
          !used ? [] : agent ? [...new Set([...storedKeys, ...Object.keys(next)])] : Object.keys(next);
        const given = (next: Record<string, string>, keys: string[]): boolean => keys.every((key) => Object.hasOwn(next, key) && next[key] !== '');
        if (given(input.env, kept(input.env, current.env_keys, input.transport === 'stdio'))
          && given(input.headers, kept(input.headers, current.header_keys, input.transport === 'http'))) return { env: nullProto(), headers: nullProto() } as Secrets;
        throw error;
      });
      const env = this.mergeSecrets(input.env, stored.env, current.env_keys, input.transport === 'stdio', current, agent !== null);
      const merged = this.mergeSecrets(input.headers, stored.headers, current.header_keys, input.transport === 'http', current, agent !== null);
      // An `oauth` server has no Authorization header: a header that an earlier `headers` login left behind is dropped.
      const headers = input.auth === 'oauth'
        ? { keys: merged.keys.filter((key) => !isAuthorizationHeader(key)), toFill: merged.toFill.filter((key) => !isAuthorizationHeader(key)),
          values: nullProto(Object.fromEntries(Object.entries(merged.values).filter(([key]) => !isAuthorizationHeader(key)))) }
        : merged;
      // The login stays only while the server is still an `oauth` server of the same URL: the tokens are for that resource.
      const oauth = input.auth === 'oauth' && current.auth === 'oauth' && (input.url ?? null) === current.url ? stored.oauth : undefined;
      const cipher = await this.seal({ env: env.values, headers: headers.values, ...(oauth ? { oauth } : {}) });
      try {
        const done = await withBoundedTransaction(this.pool, async (client) => {
          const locked = (await client.query<Row & { stamp: string }>(
            `SELECT ${COLUMNS}, updated_at::text AS stamp FROM agent_mcp_servers WHERE id = $1 FOR UPDATE`, [id])).rows[0];
          if (!locked) throw new AgentExtensionsError('NOT_FOUND', 'The MCP server no longer exists.');
          if (locked.stamp !== current.stamp) return null;
          const awaiting = agent !== null || locked.awaiting_confirmation;
          const result = await client.query<Row>(
            `UPDATE agent_mcp_servers SET name = $2, transport = $3, command = $4, args = $5::jsonb, url = $6, env_keys = $7::jsonb, header_keys = $8::jsonb,
               secrets_cipher = $9, enabled = $10, providers = $11::jsonb, awaiting_confirmation = $12, source = $13, auth = $14, updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`,
            [id, input.name, input.transport, input.command ?? null, JSON.stringify(input.args), input.url ?? null,
              JSON.stringify(env.keys), JSON.stringify(headers.keys), cipher, awaiting ? false : input.enabled,
              JSON.stringify(input.providers), awaiting, agent ? source : locked.source, input.auth]);
          // The keys to fill come from the merge result, so no decryption runs inside the transaction.
          const server = summarize(result.rows[0]!, awaiting ? [...env.toFill, ...headers.toFill] : [], oauth);
          return { server, created: false, binding: agent ? await this.finishAgentWrite(client, server, agent, false) : 'no_chat' as const };
        });
        if (done) return done;
      } catch (error) { throw this.translate(error); }
    }
    throw new AgentExtensionsError('CONFLICT', 'The MCP server changed while it was saved. Try again.');
  }

  /**
   * The new key list, the values to seal and the keys to fill of one field (env or headers). A Settings edit (`agent` false) replaces the key
   * list: an empty value keeps the stored value, and an empty new key is INVALID unless it is a key of a waiting server that is already to fill.
   * An Agent save keeps every stored key with its value; a key that the input gives with a value changes, and an empty value for a key
   * without a stored value is a key to fill. A field that the transport does not use is emptied. Reads use own-property checks.
   */
  private mergeSecrets(next: Record<string, string>, previous: Record<string, string>, storedKeys: string[], used: boolean, current: Row, agent: boolean):
    { keys: string[]; values: Record<string, string>; toFill: string[] } {
    const values = nullProto();
    const keys: string[] = [];
    if (!used) return { keys, values, toFill: [] };
    if (agent) {
      for (const key of storedKeys) { keys.push(key); if (Object.hasOwn(previous, key)) values[key] = previous[key]!; }
    }
    for (const [key, value] of Object.entries(next)) {
      if (!keys.includes(key)) keys.push(key);
      if (value !== '') values[key] = value;
      else if (Object.hasOwn(previous, key)) values[key] = previous[key]!;
      else if (!(agent || (current.awaiting_confirmation && storedKeys.includes(key)))) throw new AgentExtensionsError('INVALID', 'A value is required for a new key.');
    }
    return { keys, values, toFill: keys.filter((key) => !Object.hasOwn(values, key)) };
  }

  /** Sets `enabled` of the server found by `where`. Enabling a server that waits for confirmation is refused with AWAITING_CONFIRMATION. */
  private async applyEnabled(where: { id: string } | { name: string }, enabled: boolean, audit?: { actor: string; chat: AgentMcpRequestChat | null }): Promise<AgentMcpServerSummary> {
    const row = await withBoundedTransaction(this.pool, async (client) => {
      const found = ('id' in where
        ? await client.query<Row>(`SELECT ${COLUMNS} FROM agent_mcp_servers WHERE id = $1 FOR UPDATE`, [where.id])
        : await client.query<Row>(`SELECT ${COLUMNS} FROM agent_mcp_servers WHERE name = $1 FOR UPDATE`, [where.name])).rows[0];
      if (!found) throw new AgentExtensionsError('NOT_FOUND', 'The MCP server no longer exists.');
      if (enabled && found.awaiting_confirmation) throw new AgentExtensionsError('AWAITING_CONFIRMATION', 'The Primary Admin has not confirmed this MCP server.');
      const result = await client.query<Row>(`UPDATE agent_mcp_servers SET enabled = $2, updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`, [found.id, enabled]);
      if (audit) {
        await auditExtension(client, audit.actor, audit.chat?.accountId ?? null, { action: enabled ? 'enable' : 'disable', server: found.name,
          wasEnabled: found.enabled, ...chatDetail(audit.chat) });
      }
      return result.rows[0]!;
    });
    return this.toSummary(row);
  }

  async setEnabled(id: string, enabled: boolean): Promise<AgentMcpServerSummary> { return this.applyEnabled({ id }, enabled); }

  /** The Agent tool: disable always, enable only a confirmed server. Audited. */
  setEnabledByName(name: string, enabled: boolean, actor: string, chat: AgentMcpRequestChat | null): Promise<AgentMcpServerSummary> {
    return this.applyEnabled({ name }, enabled, { actor, chat });
  }

  /**
   * Deletes one server. For an `oauth` server the logout is audited in the same transaction, and `onOAuthDeleted` gets the login state as it
   * was (after the commit; an error of the callback is ignored), so the caller can revoke the refresh token. The delete never waits for it.
   */
  async delete(id: string, onOAuthDeleted?: (deleted: DeletedOAuthServer) => void): Promise<void> {
    const removed = await withBoundedTransaction(this.pool, async (client) => {
      const result = await client.query<Row>(`DELETE FROM agent_mcp_servers WHERE id = $1 RETURNING ${COLUMNS}`, [id]);
      const row = result.rows[0];
      if (row?.auth === 'oauth') await auditExtension(client, 'operator', null, { action: 'oauth_logout', server: row.name });
      return row;
    });
    if (!removed) throw new AgentExtensionsError('NOT_FOUND', 'The MCP server no longer exists.');
    await this.handOffDeletedOAuth(removed, onOAuthDeleted);
  }

  /** The Agent tool: deletes the server and its chat bindings. Returns false when no server has this name. Audited. */
  async deleteByName(name: string, actor: string, chat: AgentMcpRequestChat | null, onOAuthDeleted?: (deleted: DeletedOAuthServer) => void): Promise<boolean> {
    const removed = await withBoundedTransaction(this.pool, async (client) => {
      const result = await client.query<Row>(`DELETE FROM agent_mcp_servers WHERE name = $1 RETURNING ${COLUMNS}`, [name]);
      const row = result.rows[0];
      if (!row) return null;
      await auditExtension(client, actor, chat?.accountId ?? null, { action: 'delete', server: name, wasEnabled: row.enabled, ...chatDetail(chat) });
      if (row.auth === 'oauth') await auditExtension(client, actor, chat?.accountId ?? null, { action: 'oauth_logout', server: name });
      return row;
    });
    if (!removed) return false;
    await this.handOffDeletedOAuth(removed, onOAuthDeleted);
    return true;
  }

  private async handOffDeletedOAuth(row: Row, callback: ((deleted: DeletedOAuthServer) => void) | undefined): Promise<void> {
    if (row.auth !== 'oauth' || !callback || row.url === null) return;
    try {
      const oauth = (await this.open(row)).oauth;
      if (oauth) callback({ id: row.id, name: row.name, url: row.url, oauth });
    } catch { /* unreadable seal or a failing callback: the delete is done and the revocation is best effort */ }
  }

  /**
   * The Primary Admin confirms a server that the Agent saved: `awaiting_confirmation = false`, `enabled = true`. A server with a key to fill
   * is not confirmed (`needs_secrets` lists the key names). The check reads the sealed values before the transaction; the update runs only
   * when the row is unchanged since that read. Audited.
   */
  async confirm(ref: { id: string } | { name: string }, actor: string): Promise<AgentMcpConfirmOutcome> {
    const read = 'id' in ref
      ? await this.pool.query<Row & { stamp: string }>(`SELECT ${COLUMNS}, updated_at::text AS stamp FROM agent_mcp_servers WHERE id = $1`, [ref.id])
      : await this.pool.query<Row & { stamp: string }>(`SELECT ${COLUMNS}, updated_at::text AS stamp FROM agent_mcp_servers WHERE name = $1`, [ref.name]);
    const row = read.rows[0];
    if (!row) return { outcome: 'not_found' };
    if (!row.awaiting_confirmation) return { outcome: 'not_awaiting', name: row.name };
    const secrets = await this.secretsForView(row);
    const keys = this.fillKeys(row, secrets);
    if (keys.length > 0) return { outcome: 'needs_secrets', name: row.name, keys };
    // An `oauth` server loads only with a token: the login is its confirmation, so a confirm without a login is refused.
    if (row.auth === 'oauth' && !secrets?.oauth?.tokens) return { outcome: 'needs_login', name: row.name };
    const confirmed = await withBoundedTransaction(this.pool, async (client) => {
      const result = await client.query<Row>(
        `UPDATE agent_mcp_servers SET awaiting_confirmation = false, enabled = true, updated_at = now()
         WHERE id = $1 AND awaiting_confirmation AND updated_at = $2::timestamptz RETURNING ${COLUMNS}`, [row.id, row.stamp]);
      if (!result.rows[0]) return null;
      await auditExtension(client, actor, null, { action: 'confirm', server: row.name, envKeys: row.env_keys, headerKeys: row.header_keys });
      return result.rows[0];
    });
    return confirmed ? { outcome: 'confirmed', server: summarize(confirmed, [], secrets?.oauth) } : { outcome: 'changed', name: row.name };
  }

  async getTools(): Promise<AgentExtensionTools> {
    const row = (await this.pool.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [AGENT_EXTENSION_TOOLS_KEY])).rows[0];
    const parsed = AgentExtensionToolsSchema.safeParse(row?.value);
    return parsed.success ? parsed.data : { ...DEFAULT_AGENT_EXTENSION_TOOLS };
  }

  async setTools(tools: AgentExtensionTools): Promise<AgentExtensionTools> {
    const value = AgentExtensionToolsSchema.parse(tools);
    await this.pool.query(
      'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      [AGENT_EXTENSION_TOOLS_KEY, JSON.stringify(value)]);
    return value;
  }

  /** Fills `name` from the conversation catalog with one query. A chat that is not in the catalog has no name. */
  private async withNames(chats: AgentMcpServerChat[]): Promise<AgentMcpServerChat[]> {
    if (chats.length === 0) return [];
    const rows = (await this.pool.query<{ account_id: string; chat_type: string; chat_id: string; title: string }>(
      `SELECT c.account_id, c.chat_type, c.chat_id, c.title
         FROM conversations c
         JOIN unnest($1::text[], $2::text[], $3::text[]) AS k(account_id, chat_type, chat_id)
           ON c.account_id = k.account_id AND c.chat_type = k.chat_type AND c.chat_id = k.chat_id`,
      [chats.map((chat) => chat.accountId), chats.map((chat) => chat.chatType), chats.map((chat) => chat.chatId)])).rows;
    const titles = new Map(rows.map((row) => [chatKeyText({ accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id }), row.title]));
    return chats.map((chat) => {
      const title = titles.get(chatKeyText(chat));
      return title ? { accountId: chat.accountId, chatType: chat.chatType, chatId: chat.chatId, name: title.slice(0, 256) } : chat;
    });
  }

  /** The chats that one server is bound to, with display names. */
  async listChats(serverId: string): Promise<AgentMcpServerChat[]> {
    const exists = await this.pool.query('SELECT 1 FROM agent_mcp_servers WHERE id = $1', [serverId]);
    if (exists.rowCount === 0) throw new AgentExtensionsError('NOT_FOUND', 'The MCP server no longer exists.');
    const result = await this.pool.query<ChatRow>(
      'SELECT account_id, chat_type, chat_id FROM agent_mcp_server_chats WHERE server_id = $1 ORDER BY created_at, account_id, chat_type, chat_id', [serverId]);
    return this.withNames(result.rows.map(toChat));
  }

  /**
   * Replaces the chats of one server. Inserts the added chats, deletes the removed chats and writes one audit row for each change,
   * all in one transaction. Throws NOT_FOUND when the server does not exist.
   */
  async replaceChats(serverId: string, chats: AgentMcpServerChat[], actor: string): Promise<AgentMcpServerChat[]> {
    const wanted = new Map<string, AgentMcpServerChat>();
    for (const chat of chats) {
      const parsed = AgentMcpServerChatSchema.safeParse(chat);
      if (!parsed.success) throw new AgentExtensionsError('INVALID', 'The chat binding is invalid.');
      wanted.set(chatKeyText(parsed.data), { accountId: parsed.data.accountId, chatType: parsed.data.chatType, chatId: parsed.data.chatId });
    }
    if (wanted.size > AGENT_MCP_MAX_CHATS_PER_SERVER) throw new AgentExtensionsError('LIMIT', 'Too many chats for one MCP server.');
    const bound = await withBoundedTransaction(this.pool, async (client) => {
      const server = (await client.query<{ name: string }>('SELECT name FROM agent_mcp_servers WHERE id = $1 FOR UPDATE', [serverId])).rows[0];
      if (!server) throw new AgentExtensionsError('NOT_FOUND', 'The MCP server no longer exists.');
      const stored = (await client.query<ChatRow>(
        'SELECT account_id, chat_type, chat_id FROM agent_mcp_server_chats WHERE server_id = $1', [serverId])).rows.map(toChat);
      const storedKeys = new Set(stored.map(chatKeyText));
      for (const chat of stored) {
        if (wanted.has(chatKeyText(chat))) continue;
        const deleted = await client.query(
          'DELETE FROM agent_mcp_server_chats WHERE server_id = $1 AND account_id = $2 AND chat_type = $3 AND chat_id = $4',
          [serverId, chat.accountId, chat.chatType, chat.chatId]);
        if (deleted.rowCount === 1) await auditBinding(client, chat, actor, 'unbind', server.name);
      }
      for (const [text, chat] of wanted) {
        if (storedKeys.has(text)) continue;
        const inserted = await client.query(
          `INSERT INTO agent_mcp_server_chats (server_id, account_id, chat_type, chat_id, created_by) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT DO NOTHING`,
          [serverId, chat.accountId, chat.chatType, chat.chatId, actor]);
        if (inserted.rowCount === 1) await auditBinding(client, chat, actor, 'bind', server.name);
      }
      return [...wanted.values()];
    });
    return this.withNames(bound);
  }

  /** Enabled servers sorted by name, each flagged with whether it is bound to the chat. */
  async chatServers(key: AgentMcpChatKey): Promise<AgentMcpChatServer[]> {
    const result = await this.pool.query<{ id: string; name: string; loaded: boolean }>(
      `SELECT s.id, s.name, EXISTS (
         SELECT 1 FROM agent_mcp_server_chats c
         WHERE c.server_id = s.id AND c.account_id = $1 AND c.chat_type = $2 AND c.chat_id = $3) AS loaded
       FROM agent_mcp_servers s WHERE s.enabled ORDER BY s.name`,
      [key.accountId, key.chatType, key.chatId]);
    return result.rows;
  }

  /** Names of the enabled servers bound to the chat, sorted. The same set as `resolveForRun({ kind: 'chat' })` selects (a name with `__` or a name that ends with `_` is left out); secrets are not opened. */
  async chatServerNames(key: AgentMcpChatKey): Promise<string[]> {
    const result = await this.pool.query<Row>(
      `SELECT ${COLUMNS.split(', ').map((column) => `s.${column}`).join(', ')} FROM agent_mcp_servers s
       WHERE s.enabled AND strpos(s.name, '__') = 0 AND right(s.name, 1) <> '_' AND EXISTS (
         SELECT 1 FROM agent_mcp_server_chats c
         WHERE c.server_id = s.id AND c.account_id = $1 AND c.chat_type = $2 AND c.chat_id = $3) ORDER BY s.name`,
      [key.accountId, key.chatType, key.chatId]);
    const names: string[] = [];
    for (const row of result.rows) {
      // An `oauth` server without a token, or with a failed refresh, does not load in a run, so it is not listed.
      if (row.auth === 'oauth') {
        const oauth = (await this.open(row).catch(() => null))?.oauth;
        if (!oauthCanLoad(oauth, Date.now())) continue;
      }
      names.push(row.name);
    }
    return names;
  }

  /** Binds the server to the chat, or removes the binding when it exists. Returns true when the server is bound afterwards. */
  async toggleChat(key: AgentMcpChatKey, serverId: string, actor: string): Promise<boolean> {
    return withBoundedTransaction(this.pool, async (client) => {
      const server = (await client.query<{ name: string }>('SELECT name FROM agent_mcp_servers WHERE id = $1 FOR UPDATE', [serverId])).rows[0];
      if (!server) throw new AgentExtensionsError('NOT_FOUND', 'The MCP server no longer exists.');
      const removed = await client.query(
        'DELETE FROM agent_mcp_server_chats WHERE server_id = $1 AND account_id = $2 AND chat_type = $3 AND chat_id = $4',
        [serverId, key.accountId, key.chatType, key.chatId]);
      if ((removed.rowCount ?? 0) > 0) {
        await auditBinding(client, key, actor, 'unbind', server.name);
        return false;
      }
      const count = Number((await client.query<{ count: string }>(
        'SELECT count(*) FROM agent_mcp_server_chats WHERE server_id = $1', [serverId])).rows[0]?.count ?? 0);
      if (count >= AGENT_MCP_MAX_CHATS_PER_SERVER) throw new AgentExtensionsError('LIMIT', 'Too many chats for one MCP server.');
      const inserted = await client.query(
        `INSERT INTO agent_mcp_server_chats (server_id, account_id, chat_type, chat_id, created_by) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT DO NOTHING`,
        [serverId, key.accountId, key.chatType, key.chatId, actor]);
      if (inserted.rowCount === 1) await auditBinding(client, key, actor, 'bind', server.name);
      return true;
    });
  }

  /** Removes every binding of the chat and returns the names of the servers that were bound. */
  async clearChat(key: AgentMcpChatKey, actor: string): Promise<string[]> {
    return withBoundedTransaction(this.pool, async (client) => {
      // Lock the servers first, in id order, as replaceChats and toggleChat do. Then delete and audit only the rows that this DELETE removed.
      await client.query(
        `SELECT s.id, s.name FROM agent_mcp_servers s JOIN agent_mcp_server_chats c ON c.server_id = s.id
         WHERE c.account_id = $1 AND c.chat_type = $2 AND c.chat_id = $3 ORDER BY s.id FOR UPDATE OF s`,
        [key.accountId, key.chatType, key.chatId]);
      const removed = await client.query<{ name: string }>(
        `DELETE FROM agent_mcp_server_chats c USING agent_mcp_servers s
         WHERE c.server_id = s.id AND c.account_id = $1 AND c.chat_type = $2 AND c.chat_id = $3 RETURNING s.name`,
        [key.accountId, key.chatType, key.chatId]);
      const names = removed.rows.map((row) => row.name).sort();
      for (const name of names) await auditBinding(client, key, actor, 'unbind_all', name);
      return names;
    });
  }

  /** Records source entries that the startup detection created. An entry that is already recorded stays as it is. */
  async markSeen(entries: { source: AgentMcpImportSource; sourceName: string }[]): Promise<void> {
    for (const entry of entries) {
      await this.pool.query(
        'INSERT INTO agent_mcp_import_seen (source, source_name) VALUES ($1, $2) ON CONFLICT (source, source_name) DO NOTHING',
        [entry.source, entry.sourceName]);
    }
  }

  /** Source entries that the startup detection created before. */
  async seen(): Promise<{ source: AgentMcpImportSource; sourceName: string }[]> {
    const result = await this.pool.query<{ source: AgentMcpImportSource; source_name: string }>('SELECT source, source_name FROM agent_mcp_import_seen');
    return result.rows.map((row) => ({ source: row.source, sourceName: row.source_name }));
  }

  /**
   * Decrypted servers and tool additions for one run, or null when nothing matches. The caller must already have decided the job is
   * eligible. Scope 'all' returns every enabled server and the built-in tool additions. Scope 'chat' returns only the enabled servers
   * bound to that chat and no tool additions. A server whose secrets cannot be opened is left out rather than started without its credentials.
   */
  async resolveForRun(scope: AgentExtensionScope = { kind: 'all' }, oauthToken?: McpOAuthTokenProvider): Promise<AgentRunExtensions | null> {
    const tools = scope.kind === 'all' ? await this.getTools() : { ...DEFAULT_AGENT_EXTENSION_TOOLS };
    const rows = scope.kind === 'all'
      ? (await this.pool.query<Row>(`SELECT ${COLUMNS} FROM agent_mcp_servers WHERE enabled ORDER BY name`)).rows
      : (await this.pool.query<Row>(
        `SELECT ${COLUMNS} FROM agent_mcp_servers s WHERE s.enabled AND strpos(s.name, '__') = 0 AND right(s.name, 1) <> '_' AND EXISTS (
           SELECT 1 FROM agent_mcp_server_chats c
           WHERE c.server_id = s.id AND c.account_id = $1 AND c.chat_type = $2 AND c.chat_id = $3) ORDER BY s.name`,
        [scope.accountId, scope.chatType, scope.chatId])).rows;
    const servers: AgentMcpServerDefinition[] = [];
    for (const row of rows) {
      try {
        const secrets = await this.open(row);
        const headers: Record<string, string> = { ...secrets.headers };
        if (row.auth === 'oauth') {
          // The OAuth client of Main supplies the token (refreshed when it expires within 5 minutes). Without a token the server does not load.
          if (!oauthToken || row.url === null) continue;
          const grant = await oauthToken({ id: row.id, name: row.name, url: row.url });
          // A token of another URL (the URL changed while the job was prepared) is never sent to this URL.
          if (!grant || grant.url !== row.url) continue;
          for (const key of Object.keys(headers)) if (isAuthorizationHeader(key)) delete headers[key];
          headers['Authorization'] = `Bearer ${grant.accessToken}`;
        }
        const parsed = AgentMcpServerDefinitionSchema.safeParse({
          name: row.name, transport: row.transport, ...(row.command === null ? {} : { command: row.command }), args: row.args,
          env: { ...secrets.env }, ...(row.url === null ? {} : { url: row.url }), headers, providers: row.providers });
        if (parsed.success) servers.push(parsed.data);
      } catch { /* unreadable secrets or a failing token provider: skip this server only */ }
    }
    return servers.length === 0 && !Object.values(tools).some(Boolean) ? null : { servers, tools };
  }

  private async seal(secrets: Secrets): Promise<string | null> {
    if (Object.keys(secrets.env).length === 0 && Object.keys(secrets.headers).length === 0 && !secrets.oauth) return null;
    return this.codec.seal(JSON.stringify(secrets));
  }

  private async open(row: Row): Promise<Secrets> {
    if (row.secrets_cipher === null) return { env: {}, headers: {} };
    const parsed = JSON.parse(await this.codec.open(row.secrets_cipher)) as Partial<Secrets>;
    return { env: nullProto(parsed.env), headers: nullProto(parsed.headers), ...(parsed.oauth && typeof parsed.oauth === 'object' ? { oauth: parsed.oauth } : {}) };
  }

  /** The OAuth state of one `oauth` server, or null when the server is gone or is not an `oauth` server. An unreadable seal gives an empty state. */
  async readOAuth(id: string): Promise<{ server: McpOAuthServerRef & { enabled: boolean; awaitingConfirmation: boolean }; state: McpOAuthState } | null> {
    const row = (await this.pool.query<Row>(`SELECT ${COLUMNS} FROM agent_mcp_servers WHERE id = $1`, [id])).rows[0];
    if (!row || row.auth !== 'oauth' || row.url === null) return null;
    const state = (await this.open(row).catch(() => null))?.oauth ?? {};
    return { server: { id: row.id, name: row.name, url: row.url, enabled: row.enabled, awaitingConfirmation: row.awaiting_confirmation }, state };
  }

  /**
   * Writes the OAuth state of one `oauth` server and, in the same transaction, one MCP_EXTENSION audit row (no token value in it). `change`
   * gets the stored state and returns the new one. `expectUrl` is the URL that the flow started with: when the server has another URL now,
   * nothing is written (CONFLICT). `confirm`: a server that waits for confirmation is confirmed (`awaiting_confirmation = false`, `enabled = true`)
   * in this transaction, but only when no env or header key still waits for a value (the token is stored and the server stays off otherwise;
   * the returned summary lists the keys to fill). env and header values are kept as they are.
   * `expect`: the write applies only when the server still has this URL and this login revision (`null` = no revision yet); otherwise nothing
   * is written and the result is null, as it is when the server is gone or is not an `oauth` server.
   */
  async changeOAuth(id: string, change: (state: McpOAuthState) => McpOAuthState,
    options: { actor: string; audit?: { action: string; code?: string }; expectUrl?: string; expect?: { url: string; revision: string | null };
      /** Checked inside the transaction just before the update. When it returns false nothing is written and the result is null. */
      shouldApply?: () => boolean; confirm?: boolean }):
    Promise<AgentMcpServerSummary | null> {
    let skipped = false;
    for (let attempt = 0; attempt < UPDATE_ATTEMPTS && !skipped; attempt += 1) {
      const current = (await this.pool.query<Row & { stamp: string }>(`SELECT ${COLUMNS}, updated_at::text AS stamp FROM agent_mcp_servers WHERE id = $1`, [id])).rows[0];
      if (!current || current.auth !== 'oauth') return null;
      if (options.expectUrl !== undefined && current.url !== options.expectUrl) throw new AgentExtensionsError('CONFLICT', 'The MCP server URL changed during the login.');
      if (options.expect && current.url !== options.expect.url) return null;
      const stored = await this.open(current).catch(() => ({ env: nullProto(), headers: nullProto() }) as Secrets);
      if (options.expect && (stored.oauth?.revision ?? null) !== options.expect.revision) return null;
      const next = change(stored.oauth ?? {});
      const toFill = this.fillKeys(current, stored);
      const confirm = options.confirm === true && toFill.length === 0;
      const cipher = await this.seal({ env: stored.env, headers: stored.headers, oauth: next });
      let done: Row | null;
      try {
        done = await withBoundedTransaction(this.pool, async (client) => {
        if (options.shouldApply && !options.shouldApply()) throw new OAuthWriteSkipped();
        const result = await client.query<Row>(
          `UPDATE agent_mcp_servers SET secrets_cipher = $2,
             enabled = CASE WHEN $4::boolean AND awaiting_confirmation THEN true ELSE enabled END,
             awaiting_confirmation = CASE WHEN $4::boolean THEN false ELSE awaiting_confirmation END,
             updated_at = now()
           WHERE id = $1 AND auth = 'oauth' AND updated_at = $3::timestamptz RETURNING ${COLUMNS}`,
          [id, cipher, current.stamp, confirm]);
        const row = result.rows[0];
        if (!row) return null;
        if (options.audit) {
          await auditExtension(client, options.actor, null, { action: options.audit.action, server: row.name, ...(options.audit.code ? { code: options.audit.code } : {}) });
        }
        // The last step before the commit: a cancel, a timeout or a newer login that came during the update rolls the whole write back.
        if (options.shouldApply && !options.shouldApply()) throw new OAuthWriteSkipped();
        return row;
        });
      } catch (error) {
        if (error instanceof OAuthWriteSkipped) { skipped = true; break; }
        throw error;
      }
      if (done) return summarize(done, done.awaiting_confirmation ? toFill : [], next);
    }
    if (skipped) return null;
    throw new AgentExtensionsError('CONFLICT', 'The MCP server changed while the login state was saved. Try again.');
  }

  private translate(error: unknown): unknown {
    return (error as { code?: unknown }).code === '23505' ? new AgentExtensionsError('NAME_TAKEN', 'A server with this name already exists.') : error;
  }
}
