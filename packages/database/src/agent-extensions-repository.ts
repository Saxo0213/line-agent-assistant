import { randomUUID } from 'node:crypto';
import {
  AGENT_MCP_MAX_CHATS_PER_SERVER, AGENT_MCP_MAX_SERVERS, AGENT_MCP_SECRET_MASK, AgentExtensionToolsSchema, AgentMcpServerChatSchema,
  AgentMcpServerDefinitionSchema, AgentMcpServerInputSchema, DEFAULT_AGENT_EXTENSION_TOOLS,
  type AgentExtensionScope, type AgentExtensionTools, type AgentMcpImportSource, type AgentMcpServerChat, type AgentMcpServerDefinition,
  type AgentMcpServerInput, type AgentMcpServerSummary, type AgentMcpSource, type AgentRunExtensions,
} from '@line-agent/contracts';
import type { Pool } from 'pg';
import { withBoundedTransaction, type BoundedTransactionClient } from './bounded-transaction.js';

export const AGENT_EXTENSION_TOOLS_KEY = 'agent_extension_tools';

/** Seals and opens secret text. Main supplies an OS-bound implementation (Windows DPAPI); tests supply a fake. */
export interface SecretCodec {
  seal(plain: string): Promise<string>;
  open(sealed: string): Promise<string>;
}

export type AgentExtensionsErrorCode = 'NAME_TAKEN' | 'NOT_FOUND' | 'LIMIT' | 'INVALID';
export class AgentExtensionsError extends Error {
  constructor(public readonly code: AgentExtensionsErrorCode, message: string) { super(message); this.name = 'AgentExtensionsError'; }
}

interface Row {
  id: string; name: string; transport: 'stdio' | 'http'; command: string | null; args: string[]; url: string | null;
  env_keys: string[]; header_keys: string[]; secrets_cipher: string | null; enabled: boolean; source: AgentMcpSource; providers: ('claude' | 'codex')[];
}
interface Secrets { env: Record<string, string>; headers: Record<string, string> }
const COLUMNS = 'id, name, transport, command, args, url, env_keys, header_keys, secrets_cipher, enabled, source, providers';

const mask = (keys: string[]): Record<string, typeof AGENT_MCP_SECRET_MASK> => Object.fromEntries(keys.map((key) => [key, AGENT_MCP_SECRET_MASK]));
function summarize(row: Row): AgentMcpServerSummary {
  return {
    id: row.id, name: row.name, transport: row.transport, ...(row.command === null ? {} : { command: row.command }), args: row.args,
    env: mask(row.env_keys), ...(row.url === null ? {} : { url: row.url }), headers: mask(row.header_keys),
    enabled: row.enabled, source: row.source, providers: row.providers,
  };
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
    return result.rows.map(summarize);
  }

  async names(): Promise<Set<string>> {
    const result = await this.pool.query<{ name: string }>('SELECT name FROM agent_mcp_servers');
    return new Set(result.rows.map((row) => row.name));
  }

  /** Creates a server (no `id`) or edits one (`id`). On edit, an empty env/header value keeps the stored value. */
  async save(rawInput: AgentMcpServerInput, source: AgentMcpSource = 'manual'): Promise<AgentMcpServerSummary> {
    const parsed = AgentMcpServerInputSchema.safeParse(rawInput);
    if (!parsed.success) throw new AgentExtensionsError('INVALID', 'The MCP server definition is invalid.');
    const input = parsed.data;
    if (input.id) return this.update(input.id, input);
    const cipher = await this.seal({ env: input.env, headers: input.headers });
    await this.assertRoom(this.pool);
    return this.insert(this.pool, input, source, cipher);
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

  private async insert(runner: BoundedTransactionClient, input: AgentMcpServerInput, source: AgentMcpSource, cipher: string | null): Promise<AgentMcpServerSummary> {
    try {
      const result = await runner.query<Row>(
        `INSERT INTO agent_mcp_servers (id, name, transport, command, args, url, env_keys, header_keys, secrets_cipher, enabled, source, providers)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8::jsonb, $9, $10, $11, $12::jsonb) RETURNING ${COLUMNS}`,
        [randomUUID(), input.name, input.transport, input.command ?? null, JSON.stringify(input.args), input.url ?? null,
          JSON.stringify(Object.keys(input.env)), JSON.stringify(Object.keys(input.headers)), cipher, input.enabled, source,
          JSON.stringify(input.providers)]);
      return summarize(result.rows[0]!);
    } catch (error) { throw this.translate(error); }
  }

  private async update(id: string, input: AgentMcpServerInput): Promise<AgentMcpServerSummary> {
    const current = (await this.pool.query<Row>(`SELECT ${COLUMNS} FROM agent_mcp_servers WHERE id = $1`, [id])).rows[0];
    if (!current) throw new AgentExtensionsError('NOT_FOUND', 'The MCP server no longer exists.');
    const stored = await this.open(current);
    const merge = (next: Record<string, string>, previous: Record<string, string>): Record<string, string> => {
      const merged: Record<string, string> = {};
      for (const [key, value] of Object.entries(next)) {
        if (value !== '') merged[key] = value;
        else if (previous[key] !== undefined) merged[key] = previous[key];
        else throw new AgentExtensionsError('INVALID', 'A value is required for a new key.');
      }
      return merged;
    };
    const secrets: Secrets = { env: merge(input.env, stored.env), headers: merge(input.headers, stored.headers) };
    try {
      const result = await this.pool.query<Row>(
        `UPDATE agent_mcp_servers SET name = $2, transport = $3, command = $4, args = $5::jsonb, url = $6, env_keys = $7::jsonb, header_keys = $8::jsonb,
           secrets_cipher = $9, enabled = $10, providers = $11::jsonb, updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`,
        [id, input.name, input.transport, input.command ?? null, JSON.stringify(input.args), input.url ?? null,
          JSON.stringify(Object.keys(secrets.env)), JSON.stringify(Object.keys(secrets.headers)), await this.seal(secrets), input.enabled,
          JSON.stringify(input.providers)]);
      return summarize(result.rows[0]!);
    } catch (error) { throw this.translate(error); }
  }

  async setEnabled(id: string, enabled: boolean): Promise<AgentMcpServerSummary> {
    const result = await this.pool.query<Row>(`UPDATE agent_mcp_servers SET enabled = $2, updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`, [id, enabled]);
    if (!result.rows[0]) throw new AgentExtensionsError('NOT_FOUND', 'The MCP server no longer exists.');
    return summarize(result.rows[0]);
  }

  async delete(id: string): Promise<void> {
    const result = await this.pool.query('DELETE FROM agent_mcp_servers WHERE id = $1', [id]);
    if (result.rowCount === 0) throw new AgentExtensionsError('NOT_FOUND', 'The MCP server no longer exists.');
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
    const result = await this.pool.query<{ name: string }>(
      `SELECT s.name FROM agent_mcp_servers s WHERE s.enabled AND strpos(s.name, '__') = 0 AND right(s.name, 1) <> '_' AND EXISTS (
         SELECT 1 FROM agent_mcp_server_chats c
         WHERE c.server_id = s.id AND c.account_id = $1 AND c.chat_type = $2 AND c.chat_id = $3) ORDER BY s.name`,
      [key.accountId, key.chatType, key.chatId]);
    return result.rows.map((row) => row.name);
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
  async resolveForRun(scope: AgentExtensionScope = { kind: 'all' }): Promise<AgentRunExtensions | null> {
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
        const parsed = AgentMcpServerDefinitionSchema.safeParse({
          name: row.name, transport: row.transport, ...(row.command === null ? {} : { command: row.command }), args: row.args,
          env: secrets.env, ...(row.url === null ? {} : { url: row.url }), headers: secrets.headers, providers: row.providers });
        if (parsed.success) servers.push(parsed.data);
      } catch { /* unreadable secrets: skip this server only */ }
    }
    return servers.length === 0 && !Object.values(tools).some(Boolean) ? null : { servers, tools };
  }

  private async seal(secrets: Secrets): Promise<string | null> {
    if (Object.keys(secrets.env).length === 0 && Object.keys(secrets.headers).length === 0) return null;
    return this.codec.seal(JSON.stringify(secrets));
  }

  private async open(row: Row): Promise<Secrets> {
    if (row.secrets_cipher === null) return { env: {}, headers: {} };
    const parsed = JSON.parse(await this.codec.open(row.secrets_cipher)) as Partial<Secrets>;
    return { env: parsed.env ?? {}, headers: parsed.headers ?? {} };
  }

  private translate(error: unknown): unknown {
    return (error as { code?: unknown }).code === '23505' ? new AgentExtensionsError('NAME_TAKEN', 'A server with this name already exists.') : error;
  }
}
