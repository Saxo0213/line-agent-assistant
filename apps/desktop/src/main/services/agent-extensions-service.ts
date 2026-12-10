import {
  AgentExtensionsError, AgentExtensionsRepository, type DeletedOAuthServer, type SecretCodec,
} from '@line-agent/database';
import type { McpOAuthService } from './mcp-oauth.js';
import type {
  AgentMcpLoginResult, AgentExtensionScope, AgentExtensionTools, AgentExtensionsState, AgentMcpImportCandidate, AgentMcpImportListing, AgentMcpImportResult, AgentMcpServerChat, AgentMcpServerInput,
  AgentMcpServerSummary, AgentRunExtensions,
} from '@line-agent/contracts';
import { readImportSources, type AgentExtensionImportLocations, type ImportEntry } from './agent-extension-import.js';
import type { SecretBackend } from './secret-store.js';

/** Seals secret JSON with the OS user-bound backend (Windows DPAPI, the same one that protects LINE credentials). */
export class BackendSecretCodec implements SecretCodec {
  constructor(private readonly backend: SecretBackend) {}
  async seal(plain: string): Promise<string> { return Buffer.from(await this.backend.protect(Buffer.from(plain, 'utf8'))).toString('base64'); }
  async open(sealed: string): Promise<string> { return Buffer.from(await this.backend.unprotect(Buffer.from(sealed, 'base64'))).toString('utf8'); }
}

export class AgentExtensionsServiceError extends Error {
  constructor(public readonly code: 'NAME_TAKEN' | 'NOT_FOUND' | 'LIMIT' | 'INVALID' | 'AWAITING_CONFIRMATION' | 'CONFLICT', message: string) { super(message); this.name = 'AgentExtensionsServiceError'; }
}

/** Main-side owner of the extra Agent tools: stored servers, built-in tool additions, local imports and the per-run resolution. */
export class AgentExtensionsService {
  /** `oauth` is the OAuth client of Main; without it an `oauth` server never loads and its delete revokes nothing. */
  constructor(private readonly repository: AgentExtensionsRepository, private readonly locations: () => AgentExtensionImportLocations,
    private readonly oauth?: McpOAuthService) {}

  /** The 「登入」 button of an `oauth` server. Returns when the flow ends. */
  login(id: string): Promise<AgentMcpLoginResult> {
    if (!this.oauth) return Promise.resolve({ outcome: 'error', code: 'not_found' });
    return this.oauth.login(id);
  }

  async state(): Promise<AgentExtensionsState> {
    return { servers: await this.repository.list(), tools: await this.repository.getTools() };
  }

  private async guard<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      if (error instanceof AgentExtensionsError) throw new AgentExtensionsServiceError(error.code, error.message);
      throw error;
    }
  }

  save(input: AgentMcpServerInput): Promise<AgentMcpServerSummary> { return this.guard(() => this.repository.save(input)); }
  /** Deletes the server. The refresh token of an `oauth` server is revoked in the background (best effort; the delete never waits for it). */
  delete(id: string): Promise<void> { return this.guard(() => this.repository.delete(id, (deleted) => { void this.oauth?.revoke(deleted); })); }
  /** The callback of `AgentExtensionsRepository.deleteByName` that revokes the refresh token of a deleted `oauth` server. */
  readonly revokeDeleted = (deleted: DeletedOAuthServer): void => { void this.oauth?.revoke(deleted); };
  setEnabled(id: string, enabled: boolean): Promise<AgentMcpServerSummary> { return this.guard(() => this.repository.setEnabled(id, enabled)); }
  /** The Settings 「確認」 button: confirms a server that the Agent saved (`awaiting_confirmation = false`, `enabled = true`). A server with a key to fill is refused with INVALID. */
  async confirm(id: string, actor: string): Promise<AgentMcpServerSummary> {
    const result = await this.guard(() => this.repository.confirm({ id }, actor));
    if (result.outcome === 'confirmed') return result.server;
    if (result.outcome === 'not_found') throw new AgentExtensionsServiceError('NOT_FOUND', 'The MCP server no longer exists.');
    throw new AgentExtensionsServiceError('INVALID', result.outcome === 'needs_secrets' ? 'Some keys have no value yet.'
      : result.outcome === 'needs_login' ? 'The MCP server needs a login first.' : 'The MCP server is not waiting for confirmation.');
  }
  setTools(tools: AgentExtensionTools): Promise<AgentExtensionTools> { return this.repository.setTools(tools); }
  /** The chats that one server is bound to, with display names. */
  listChats(serverId: string): Promise<AgentMcpServerChat[]> { return this.guard(() => this.repository.listChats(serverId)); }
  /** Replaces the chats of one server. `actor` goes to the audit rows. */
  replaceChats(serverId: string, chats: AgentMcpServerChat[], actor: string): Promise<AgentMcpServerChat[]> {
    return this.guard(() => this.repository.replaceChats(serverId, chats, actor));
  }

  /** Everything found in the local configs, with secrets reduced to key names. The source files are only read. */
  async listImportCandidates(): Promise<AgentMcpImportListing> {
    const taken = await this.repository.names();
    const sources = await readImportSources(this.locations());
    return {
      sources: sources.map((source) => ({
        source: source.source, status: source.status, ...(source.error ? { error: source.error } : {}),
        candidates: source.entries.map((entry): AgentMcpImportCandidate => ({
          source: entry.source, sourceName: entry.sourceName.slice(0, 256), name: entry.name, transport: entry.transport,
          ...(entry.command === undefined ? {} : { command: entry.command }), args: entry.args, envKeys: entry.envKeys,
          ...(entry.url === undefined ? {} : { url: entry.url }), headerKeys: entry.headerKeys,
          ...(entry.issue ? { issue: entry.issue } : {}), nameTaken: taken.has(entry.name),
        })).slice(0, 256),
      })),
    };
  }

  /** Re-reads the sources (secrets never pass through the renderer) and stores the selected definitions with encrypted secrets. */
  async importSelected(selection: Array<{ source: ImportEntry['source']; sourceName: string }>): Promise<AgentMcpImportResult> {
    const sources = await readImportSources(this.locations());
    const result: AgentMcpImportResult = { imported: [], skipped: [] };
    for (const item of selection) {
      const entry = sources.find((source) => source.source === item.source)?.entries.find((candidate) => candidate.sourceName === item.sourceName);
      const skip = (reason: AgentMcpImportResult['skipped'][number]['reason']) => result.skipped.push({ source: item.source, sourceName: item.sourceName, reason });
      if (!entry) { skip('NOT_FOUND'); continue; }
      if (entry.issue === 'RESERVED_NAME') { skip('RESERVED_NAME'); continue; }
      if (entry.issue || !entry.input) { skip('UNSUPPORTED'); continue; }
      try {
        // The server and its seen row are stored together: the startup detection must not create this entry again after the user deletes it.
        await this.repository.saveImported(entry.input, entry.source, entry.sourceName);
        result.imported.push(entry.name);
      } catch (error) {
        if (error instanceof AgentExtensionsError && (error.code === 'NAME_TAKEN' || error.code === 'LIMIT')) skip(error.code);
        else if (error instanceof AgentExtensionsError) skip('UNSUPPORTED');
        else throw error;
      }
    }
    return result;
  }

  /**
   * Startup detection. Reads the same sources as the local import and stores each supported entry that is new: not seen before
   * and with a free name. The entry is inserted with enabled = false in one statement, so no job can load it before the user
   * enables it and binds it to chats. The server and its seen row are stored in one transaction. A taken name or the server limit
   * skips that entry only. When a stored server of the same source already has the name (an older import without a seen row), the
   * entry is marked seen so that a later delete does not create it again. `shouldStop` is checked before each write; when it is
   * true the run ends at once. Returns the names of the created servers.
   */
  async autoImportOnStartup(options: { shouldStop?: () => boolean } = {}): Promise<{ created: string[] }> {
    const stopped = () => options.shouldStop?.() === true;
    const sources = await readImportSources(this.locations());
    const seen = new Set((await this.repository.seen()).map((entry) => `${entry.source}|${entry.sourceName}`));
    const taken = new Map((await this.repository.list()).map((server) => [server.name, server.source]));
    const created: string[] = [];
    for (const source of sources) {
      for (const entry of source.entries) {
        if (stopped()) return { created };
        if (entry.issue || !entry.input) continue;
        if (seen.has(`${entry.source}|${entry.sourceName}`)) continue;
        if (taken.has(entry.name)) {
          if (taken.get(entry.name) === entry.source) await this.repository.markSeen([{ source: entry.source, sourceName: entry.sourceName }]);
          continue;
        }
        try {
          // Null means the stop check became true before the insert: nothing was written, so the run ends here.
          if (!await this.repository.saveImported({ ...entry.input, enabled: false }, entry.source, entry.sourceName, stopped)) return { created };
        } catch (error) {
          if (error instanceof AgentExtensionsError) continue;
          throw error;
        }
        taken.set(entry.name, entry.source);
        created.push(entry.name);
      }
    }
    return { created };
  }

  /** Names of the enabled servers bound to one chat (no secrets are opened). */
  chatServerNames(key: { accountId: string; chatType: string; chatId: string }): Promise<string[]> { return this.repository.chatServerNames(key); }

  /** `/擴充`: the enabled servers with the binding flag of one chat, the toggle of one binding and the removal of all bindings of the chat (each write is audited). */
  chatServers(key: { accountId: string; chatType: string; chatId: string }) { return this.repository.chatServers(key); }
  toggleChat(key: { accountId: string; chatType: string; chatId: string }, serverId: string, actor: string) { return this.repository.toggleChat(key, serverId, actor); }
  clearChat(key: { accountId: string; chatType: string; chatId: string }, actor: string) { return this.repository.clearChat(key, actor); }

  /** Decrypted extras for one eligible run; null when there is nothing to add. */
  resolveForRun(scope: AgentExtensionScope = { kind: 'all' }): Promise<AgentRunExtensions | null> {
    const oauth = this.oauth;
    return this.repository.resolveForRun(scope, oauth ? (server) => oauth.accessTokenFor(server) : undefined);
  }
}
