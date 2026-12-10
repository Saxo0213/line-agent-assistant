import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { createServer, type Server } from 'node:http';
import { BlockList, isIP, type AddressInfo } from 'node:net';
import type { AgentMcpLoginResult, AgentMcpOAuthErrorCode, AgentMcpServerSummary } from '@line-agent/contracts';
import {
  AgentExtensionsError, OAUTH_REFRESH_MARGIN_MS, oauthCanLoad, type AgentExtensionsRepository, type DeletedOAuthServer, type McpOAuthRegistration, type McpOAuthServerMetadata,
  type McpOAuthServerRef, type McpOAuthState, type McpOAuthTokenGrant, type McpOAuthTokens,
} from '@line-agent/database';

/** An OAuth step that failed. `code` is the real code of the step; it goes to the IPC result and to the audit row. The message never holds a token, a code or a verifier. */
export class McpOAuthError extends Error {
  constructor(public readonly code: AgentMcpOAuthErrorCode, message: string, public readonly permanent = true) { super(message); this.name = 'McpOAuthError'; }
}

/** Time before the expiry of an access token at which a job refreshes it. */
export { OAUTH_REFRESH_MARGIN_MS };
/** A refreshed token must stay valid for more than this long, or the job does not load the server. */
const MIN_TOKEN_LIFETIME_MS = 60 * 1000;
/** Time that the browser flow may take. After it the loopback port closes. */
export const OAUTH_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;
const REVOKE_TIMEOUT_MS = 5_000;
const MAX_BODY_CHARS = 1_000_000;
const CLIENT_NAME = 'LINEJS Agent';
const CALLBACK_PATH = '/callback';
const CALLBACK_PAGE = '<!doctype html><html><head><meta charset="utf-8"><title>LINEJS</title></head><body><p>登入完成，可以關閉此頁面。 / Sign-in finished. You can close this page.</p></body></html>';
const FAILURE_PAGE = '<!doctype html><html><head><meta charset="utf-8"><title>LINEJS</title></head><body><p>登入未完成。 / Sign-in did not finish.</p></body></html>';

export interface McpOAuthServiceOptions {
  repository: Pick<AgentExtensionsRepository, 'readOAuth' | 'changeOAuth'>;
  /** Opens the authorization page in the system browser (Electron `shell.openExternal`). */
  openExternal(url: string): Promise<void>;
  /** Sends one 1:1 notice to the Primary Admin: this server needs a login. Called once for each problem, not once for each job. */
  notifyLoginRequired(serverName: string): Promise<void>;
  /** Called after the login state of a server changed (the Settings page reloads). */
  onChanged?(): void;
  onError?(error: unknown): void;
  fetch?: typeof fetch;
  now?: () => number;
  loginTimeoutMs?: number;
  requestTimeoutMs?: number;
}

interface AuthorizationServer extends McpOAuthServerMetadata { authorizationEndpoint: string; registrationEndpoint?: string; scopesSupported: string[] }
interface Discovery { resource: string; scopes: string[]; server: AuthorizationServer }

const base64Url = (bytes: Buffer): string => bytes.toString('base64url');
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined;
const stringList = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : [];
const sameText = (left: string, right: string): boolean => {
  const a = Buffer.from(left); const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};
/** Addresses that a metadata endpoint must not point to: loopback, private, link-local, shared, multicast and reserved ranges. */
const forbiddenAddresses = new BlockList();
for (const [network, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) forbiddenAddresses.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [['::', 128], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) forbiddenAddresses.addSubnet(network, prefix, 'ipv6');
const bareHost = (hostname: string): string => hostname.replace(/^\[|\]$/g, '');
function forbiddenAddress(address: string): boolean {
  const family = isIP(address);
  return family === 0 || forbiddenAddresses.check(address, family === 4 ? 'ipv4' : 'ipv6');
}
/** `localhost` and `127.0.0.1` only: the two hosts of a local test server. */
const isLocalHost = (hostname: string): boolean => { const host = bareHost(hostname).toLowerCase(); return host === 'localhost' || host === '127.0.0.1'; };

/**
 * Where a request of one flow may go. Every metadata URL, endpoint and redirect hop must be https and must not resolve to a loopback, private
 * or link-local address. There is one exception: when the MCP URL host is localhost or 127.0.0.1, http to localhost or 127.0.0.1 is also allowed.
 * The origin of the MCP URL gives no exception: a private MCP origin does not allow private endpoints.
 */
interface UrlPolicy { allowLocal: boolean }
const policyFor = (serverUrl: string): UrlPolicy => ({ allowLocal: isLocalHost(new URL(serverUrl).hostname) });

/** The URL when it passes the policy (checks the addresses that the host name resolves to), or null. */
async function allowedUrl(value: string | undefined, policy: UrlPolicy): Promise<URL | null> {
  if (!value) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.username || url.password || url.hash) return null;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = bareHost(url.hostname);
  if (policy.allowLocal && isLocalHost(host)) return url;
  if (url.protocol !== 'https:') return null;
  if (isLocalHost(host) || host.toLowerCase().endsWith('.localhost')) return null;
  if (isIP(host)) return forbiddenAddress(host) ? null : url;
  try {
    const addresses = await lookup(host, { all: true });
    return addresses.length > 0 && addresses.every((entry) => !forbiddenAddress(entry.address)) ? url : null;
  } catch { return null; }
}
const MAX_REDIRECTS = 3;
const stripSlash = (value: string): string => value.replace(/\/+$/, '');
/** An OAuth `error` value that is safe to keep: lowercase letters and underscores only. */
const safeOAuthError = (value: unknown): string | undefined => typeof value === 'string' && /^[a-z_]{1,64}$/.test(value) ? value : undefined;

/** The loopback listener of one login. It accepts one callback on 127.0.0.1 and closes after it, after the timeout or after `abort`. */
interface Loopback { port: number; redirectUri: string; waitForCode(): Promise<string>; close(): void }

/**
 * The listener closes right after the first valid callback (its response ends, then the port closes), and on `signal` (the timeout or a cancel of the whole flow).
 */
function listenLoopback(preferredPort: number | undefined, expectedState: string, signal: AbortSignal): Promise<Loopback> {
  return new Promise((resolveListen, rejectListen) => {
    let settle: (outcome: { code: string } | { error: McpOAuthError }) => void = () => undefined;
    const outcome = new Promise<{ code: string } | { error: McpOAuthError }>((resolveOutcome) => { settle = resolveOutcome; });
    let port = 0;
    let finished = false;
    let closed = false;
    const server: Server = createServer((request, response) => {
      const reply = (status: number, body: string): void => {
        response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', Connection: 'close' });
        response.end(body);
      };
      // The first valid callback ends the flow: the answer goes out, then the port closes.
      const conclude = (status: number, body: string, result: { code: string } | { error: McpOAuthError }): void => {
        finished = true;
        response.once('close', close);
        reply(status, body);
        settle(result);
      };
      if (finished) { reply(410, FAILURE_PAGE); return; }
      // A page of another site cannot reach the port by a rebound host name: only the exact loopback host is served.
      if (request.headers.host !== `127.0.0.1:${port}`) { reply(400, FAILURE_PAGE); return; }
      const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
      if (request.method !== 'GET' || url.pathname !== CALLBACK_PATH) { reply(404, FAILURE_PAGE); return; }
      const state = url.searchParams.get('state');
      if (state === null || !sameText(state, expectedState)) { conclude(400, FAILURE_PAGE, { error: new McpOAuthError('state_mismatch', 'The callback state does not match.') }); return; }
      const failure = safeOAuthError(url.searchParams.get('error'));
      if (failure) {
        conclude(200, FAILURE_PAGE, { error: failure === 'access_denied' ? new McpOAuthError('cancelled', 'The user denied the login.') : new McpOAuthError('authorization_denied', `The authorization server refused the login (${failure}).`) });
        return;
      }
      const code = url.searchParams.get('code');
      if (!code) { conclude(400, FAILURE_PAGE, { error: new McpOAuthError('authorization_denied', 'The callback has no authorization code.') }); return; }
      conclude(200, CALLBACK_PAGE, { code });
    });
    const close = (): void => {
      if (closed) return;
      closed = true;
      signal.removeEventListener('abort', onAbort);
      server.close();
      server.closeAllConnections();
    };
    const onAbort = (): void => { settle({ error: new McpOAuthError('cancelled', 'The login was cancelled.') }); close(); };
    const start = (wantedPort: number, retryRandom: boolean): void => {
      const onListenError = (error: NodeJS.ErrnoException): void => {
        if (retryRandom && error.code === 'EADDRINUSE') { start(0, false); return; }
        rejectListen(new McpOAuthError('listen_failed', 'The loopback port could not be opened.'));
      };
      server.once('error', onListenError);
      server.listen(wantedPort, '127.0.0.1', () => {
        server.removeListener('error', onListenError);
        server.on('error', () => undefined);
        port = (server.address() as AddressInfo).port;
        if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
        resolveListen({
          port, redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`, close,
          waitForCode: async () => { const result = await outcome; if ('error' in result) throw result.error; return result.code; },
        });
      });
    };
    start(preferredPort ?? 0, preferredPort !== undefined);
  });
}

/**
 * The OAuth client of Main for http MCP servers (section "OAuth 登入"): discovery, dynamic registration of a public client, the
 * authorization code flow with PKCE (S256) and `state` on a 127.0.0.1 loopback port, the token refresh of a job and the revocation.
 * Tokens and the client registration live only in the sealed `secrets_cipher` of the server row; no token, code or verifier is logged or returned.
 */
export class McpOAuthService {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly logins = new Map<string, AbortController>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private closed = false;

  constructor(private readonly options: McpOAuthServiceOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  /** Cancels the logins that are open and refuses new ones. Called when the app closes. */
  dispose(): void {
    this.closed = true;
    for (const controller of this.logins.values()) controller.abort();
  }

  // ------------------------------------------------------------------ login

  /** The 「登入」 button. Returns when the flow ends: success, cancelled, timeout or an error with its real code. */
  async login(serverId: string, actor = 'operator'): Promise<AgentMcpLoginResult> {
    this.logins.get(serverId)?.abort();
    const controller = new AbortController();
    this.logins.set(serverId, controller);
    let name: string | undefined;
    // The timeout cancels the whole flow: the listener, a pending token exchange and every other request of it.
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.options.loginTimeoutMs ?? OAUTH_LOGIN_TIMEOUT_MS);
    try {
      if (this.closed) throw new McpOAuthError('cancelled', 'The app is closing.');
      const read = await this.options.repository.readOAuth(serverId);
      if (!read) throw new McpOAuthError('not_found', 'The server is not an OAuth server.');
      name = read.server.name;
      const server = await this.runLogin(read.server, read.state, actor, controller);
      this.options.onChanged?.();
      return { outcome: 'success', server };
    } catch (error) {
      const raw = error instanceof McpOAuthError ? error : new McpOAuthError('store_failed', 'The login state could not be saved.');
      if (!(error instanceof McpOAuthError)) this.options.onError?.(error);
      const failure = timedOut && raw.code === 'cancelled' ? new McpOAuthError('timeout', 'The login was not finished in time.') : raw;
      if (name !== undefined && failure.code !== 'cancelled') await this.auditFailure(serverId, 'oauth_login_failed', failure.code, actor);
      return { outcome: failure.code === 'timeout' ? 'timeout' : failure.code === 'cancelled' ? 'cancelled' : 'error', code: failure.code };
    } finally {
      clearTimeout(timer);
      if (this.logins.get(serverId) === controller) this.logins.delete(serverId);
    }
  }

  private async runLogin(server: McpOAuthServerRef, state: McpOAuthState, actor: string, attempt: AbortController): Promise<AgentMcpServerSummary> {
    const signal = attempt.signal;
    // The attempt is current while it is not cancelled or timed out and no newer login of this server replaced it (a newer one aborts it).
    const isCurrent = (): boolean => !signal.aborted && this.logins.get(server.id) === attempt;
    const policy = policyFor(server.url);
    const discovery = await this.discover(server.url, policy, signal);
    const authState = base64Url(randomBytes(16));
    const verifier = base64Url(randomBytes(32));
    const challenge = base64Url(createHash('sha256').update(verifier).digest());
    const known = state.registration?.issuer === discovery.server.issuer ? state.registration : undefined;
    const knownPort = known ? Number(new URL(known.redirectUri).port) || undefined : undefined;
    const loopback = await listenLoopback(knownPort, authState, signal);
    try {
      // A stored registration is reused only for the redirect URI it was registered with; another port needs a new registration.
      const registration = known && known.redirectUri === loopback.redirectUri ? known : await this.register(discovery.server, loopback.redirectUri, policy, signal);
      const scope = discovery.scopes.join(' ');
      const authorize = new URL(discovery.server.authorizationEndpoint);
      authorize.searchParams.set('response_type', 'code');
      authorize.searchParams.set('client_id', registration.clientId);
      authorize.searchParams.set('redirect_uri', loopback.redirectUri);
      authorize.searchParams.set('code_challenge', challenge);
      authorize.searchParams.set('code_challenge_method', 'S256');
      authorize.searchParams.set('state', authState);
      authorize.searchParams.set('resource', discovery.resource);
      if (scope) authorize.searchParams.set('scope', scope);
      try { await this.options.openExternal(authorize.toString()); }
      catch { throw new McpOAuthError('open_browser_failed', 'The system browser could not be opened.'); }
      const code = await loopback.waitForCode();
      const tokens = await this.exchangeCode(discovery.server, registration, loopback.redirectUri, code, verifier, discovery.resource, policy, signal);
      let saved: AgentMcpServerSummary | null;
      try {
        saved = await this.options.repository.changeOAuth(server.id, () => ({
          revision: randomUUID(),
          authorizationServer: { issuer: discovery.server.issuer, tokenEndpoint: discovery.server.tokenEndpoint,
            ...(discovery.server.revocationEndpoint ? { revocationEndpoint: discovery.server.revocationEndpoint } : {}) },
          registration, resource: discovery.resource, tokens,
        }), { actor, audit: { action: 'oauth_login' }, expectUrl: server.url, confirm: true, shouldApply: isCurrent });
      } catch (error) {
        this.revokeNewRefreshToken(discovery.server, registration, tokens, server.url);
        if (error instanceof AgentExtensionsError) throw new McpOAuthError('store_failed', 'The login state could not be saved.');
        throw error;
      }
      if (!saved) {
        // Not written: the flow was cancelled or timed out, a newer login started, or the server is gone. The new refresh token is revoked.
        this.revokeNewRefreshToken(discovery.server, registration, tokens, server.url);
        throw isCurrent() ? new McpOAuthError('store_failed', 'The server no longer exists.') : new McpOAuthError('cancelled', 'The login was cancelled.');
      }
      return saved;
    } finally { loopback.close(); }
  }

  private revokeNewRefreshToken(server: AuthorizationServer, registration: McpOAuthRegistration, tokens: McpOAuthTokens, serverUrl: string): void {
    void this.revokeToken(server.revocationEndpoint, tokens.refreshToken, registration.clientId, serverUrl);
  }

  private async auditFailure(serverId: string, action: string, code: string, actor: string): Promise<void> {
    try { await this.options.repository.changeOAuth(serverId, (state) => state, { actor, audit: { action, code } }); }
    catch (error) { this.options.onError?.(error); }
  }

  // ------------------------------------------------------------------ job preparation

  /**
   * The access token for one job, or null when the server must not load. Refreshes a token that expires within 5 minutes. Calls for one
   * server run one after the other, so two jobs never refresh at the same time and the second job reads the token that the first stored.
   * A refresh that the server refuses for good (or a missing token) sets the state to "relogin" and sends one notice; a network or 5xx failure
   * only skips the server for this run.
   */
  accessTokenFor(server: McpOAuthServerRef): Promise<McpOAuthTokenGrant | null> {
    const previous = this.queues.get(server.id) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => this.accessTokenLocked(server));
    this.queues.set(server.id, run);
    void run.then(() => undefined, () => undefined).finally(() => { if (this.queues.get(server.id) === run) this.queues.delete(server.id); });
    return run;
  }

  private async accessTokenLocked(server: McpOAuthServerRef): Promise<McpOAuthTokenGrant | null> {
    const read = await this.options.repository.readOAuth(server.id);
    // The server is gone, or its URL is no longer the URL that this job read: no token for this job.
    if (!read || read.server.url !== server.url) return null;
    const { state } = read;
    const url = read.server.url;
    const tokens = state.tokens;
    // The same rule as `chatServerNames`: no token, a failed refresh state, or an expiring token without a refresh token does not load.
    if (!oauthCanLoad(state, this.now())) {
      await this.reportLoginRequired(server, state, tokens && !state.needsRelogin ? 'refresh_failed' : undefined);
      return null;
    }
    if (!tokens) return null;
    if (tokens.expiresAt === undefined || tokens.expiresAt - this.now() > OAUTH_REFRESH_MARGIN_MS) return { accessToken: tokens.accessToken, url };
    let refreshed: McpOAuthTokens | undefined;
    try {
      refreshed = await this.refresh(read.server, state, tokens);
      // The write applies only to this server id, this URL and this login revision. A delete, a URL change or a newer login makes it null.
      let saved: AgentMcpServerSummary | null = null;
      try {
        const next = refreshed;
        saved = await this.options.repository.changeOAuth(server.id, (current) => ({ ...current, tokens: next, needsRelogin: false, notified: false }),
          { actor: 'system:oauth', expect: { url, revision: state.revision ?? null } });
      } catch (error) { if (!(error instanceof AgentExtensionsError)) throw error; }
      if (!saved) {
        // Discarded: the job does not load the server, and a rotated refresh token is revoked at once.
        if (refreshed.refreshToken && refreshed.refreshToken !== tokens.refreshToken) {
          void this.revokeToken(state.authorizationServer?.revocationEndpoint, refreshed.refreshToken, state.registration?.clientId, url);
        }
        return null;
      }
      // A token that is nearly expired when issued is stored (a rotated refresh token must not be lost) but is not used by this job.
      if (refreshed.expiresAt !== undefined && refreshed.expiresAt <= this.now() + MIN_TOKEN_LIFETIME_MS) {
        await this.auditFailure(server.id, 'oauth_refresh_failed', 'expired_on_issue', 'system:oauth');
        return null;
      }
      return { accessToken: refreshed.accessToken, url };
    } catch (error) {
      const failure = error instanceof McpOAuthError ? error : new McpOAuthError('refresh_failed', 'The token refresh failed.', false);
      if (!(error instanceof McpOAuthError)) this.options.onError?.(error);
      if (failure.permanent) await this.reportLoginRequired(server, state, failure.code);
      else await this.auditFailure(server.id, 'oauth_refresh_failed', failure.code, 'system:oauth');
      return null;
    }
  }

  /** Marks the state, audits a refresh failure and sends the notice once. `code` is set when a refresh failed: the state then needs a new login. */
  private async reportLoginRequired(server: McpOAuthServerRef, state: McpOAuthState, code: AgentMcpOAuthErrorCode | undefined): Promise<void> {
    const alreadyNotified = state.notified === true;
    if (code === undefined && alreadyNotified) return;
    try {
      // Conditional on the URL and the revision that the failure was seen for: a newer login is never marked as failed.
      const written = await this.options.repository.changeOAuth(server.id, (current) => ({ ...current, ...(code ? { needsRelogin: true } : {}), notified: true }),
        { actor: 'system:oauth', expect: { url: server.url, revision: state.revision ?? null }, ...(code ? { audit: { action: 'oauth_refresh_failed', code } } : {}) });
      if (!written) return;
      this.options.onChanged?.();
    } catch (error) { this.options.onError?.(error); return; }
    if (alreadyNotified) return;
    try { await this.options.notifyLoginRequired(server.name); } catch (error) { this.options.onError?.(error); }
  }

  // ------------------------------------------------------------------ revoke

  /** Revokes the refresh token of a deleted server. Best effort: it never throws and the delete never waits for it. */
  async revoke(deleted: DeletedOAuthServer): Promise<void> {
    await this.revokeToken(deleted.oauth.authorizationServer?.revocationEndpoint, deleted.oauth.tokens?.refreshToken, deleted.oauth.registration?.clientId, deleted.url);
  }

  /** One revocation request (RFC 7009) of a refresh token. Best effort: it never throws. The endpoint passes the same address checks as every other request. */
  private async revokeToken(endpoint: string | undefined, refreshToken: string | undefined, clientId: string | undefined, serverUrl: string): Promise<void> {
    if (!endpoint || !refreshToken || !clientId) return;
    try {
      const response = await this.send(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ token: refreshToken, token_type_hint: 'refresh_token', client_id: clientId }).toString(),
      }, policyFor(serverUrl), undefined, REVOKE_TIMEOUT_MS);
      await response.arrayBuffer().catch(() => undefined);
    } catch { /* best effort */ }
  }

  // ------------------------------------------------------------------ protocol steps

  /**
   * One request with the URL policy. Redirects are followed by hand (at most 3 hops) and every hop passes the same check; a 301, 302 or 303
   * answer turns the next request into a GET without a body, a 307 or 308 answer keeps method and body.
   */
  private async send(url: string, init: RequestInit, policy: UrlPolicy, signal?: AbortSignal, timeoutMs?: number): Promise<Response> {
    const timeout = AbortSignal.timeout(timeoutMs ?? this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let target = url;
    let request: RequestInit = { ...init, redirect: 'manual', signal: combined };
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!await allowedUrl(target, policy)) throw new Error('The address is not allowed.');
      const response = await this.fetchImpl(target, request);
      const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
      if (!location) return response;
      await response.arrayBuffer().catch(() => undefined);
      target = new URL(location, target).toString();
      if (response.status !== 307 && response.status !== 308) { const { body: _body, ...rest } = request; request = { ...rest, method: 'GET' }; }
    }
    throw new Error('Too many redirects.');
  }

  private async readBody(response: Response): Promise<unknown> {
    const body = await response.text();
    if (body.length > MAX_BODY_CHARS) throw new Error('The response is too large.');
    return JSON.parse(body) as unknown;
  }

  private async getJson(url: string, policy: UrlPolicy, signal: AbortSignal): Promise<Record<string, unknown> | null> {
    try {
      const response = await this.send(url, { method: 'GET', headers: { Accept: 'application/json' } }, policy, signal);
      if (!response.ok) { await response.arrayBuffer().catch(() => undefined); return null; }
      const body = await this.readBody(response);
      return isRecord(body) ? body : null;
    } catch {
      if (signal.aborted) throw new McpOAuthError('cancelled', 'The login was cancelled.');
      return null;
    }
  }

  /** The `resource_metadata` URL of a 401 answer of the MCP server, or null. */
  private async probeResourceMetadata(serverUrl: string, policy: UrlPolicy, signal: AbortSignal): Promise<string | null> {
    try {
      const response = await this.send(serverUrl, { method: 'GET', headers: { Accept: 'application/json, text/event-stream' } }, policy, signal);
      await response.arrayBuffer().catch(() => undefined);
      if (response.status !== 401) return null;
      return /resource_metadata="([^"]+)"/i.exec(response.headers.get('www-authenticate') ?? '')?.[1] ?? null;
    } catch { return null; }
  }

  private async discover(serverUrl: string, policy: UrlPolicy, signal: AbortSignal): Promise<Discovery> {
    const fail = (message: string): never => { throw new McpOAuthError('discovery_failed', message); };
    const url = new URL(serverUrl);
    const path = url.pathname === '/' ? '' : url.pathname;
    let resourceMeta = await this.getJson(`${url.origin}/.well-known/oauth-protected-resource${path}`, policy, signal);
    if (!resourceMeta) {
      const advertised = await allowedUrl((await this.probeResourceMetadata(serverUrl, policy, signal)) ?? undefined, policy);
      if (advertised) resourceMeta = await this.getJson(advertised.toString(), policy, signal);
    }
    if (!resourceMeta) return fail('The protected resource metadata was not found.');
    const resource = text(resourceMeta['resource']);
    if (resource && stripSlash(resource) !== stripSlash(serverUrl)) return fail('The protected resource metadata is for another resource.');
    // The authorization server and every endpoint must pass the address policy (https, no loopback, private or link-local address).
    let issuerText: string | undefined;
    let issuerUrl: URL | null = null;
    for (const item of stringList(resourceMeta['authorization_servers'])) {
      issuerUrl = await allowedUrl(item, policy);
      if (issuerUrl) { issuerText = item; break; }
    }
    if (!issuerText || !issuerUrl) return fail('The resource names no usable authorization server.');
    const issuerPath = issuerUrl.pathname === '/' ? '' : stripSlash(issuerUrl.pathname);
    const meta = await this.getJson(`${issuerUrl.origin}/.well-known/oauth-authorization-server${issuerPath}`, policy, signal);
    if (!meta) return fail('The authorization server metadata was not found.');
    const issuer = text(meta['issuer']) ?? issuerText;
    if (stripSlash(issuer) !== stripSlash(issuerText)) return fail('The authorization server issuer does not match.');
    const authorizationEndpoint = (await allowedUrl(text(meta['authorization_endpoint']), policy))?.toString();
    const tokenEndpoint = (await allowedUrl(text(meta['token_endpoint']), policy))?.toString();
    if (!authorizationEndpoint || !tokenEndpoint) return fail('The authorization server metadata has no usable endpoints.');
    const methods = stringList(meta['code_challenge_methods_supported']);
    if (Array.isArray(meta['code_challenge_methods_supported']) && !methods.includes('S256')) return fail('The authorization server does not support PKCE S256.');
    const registrationEndpoint = (await allowedUrl(text(meta['registration_endpoint']), policy))?.toString();
    const revocationEndpoint = (await allowedUrl(text(meta['revocation_endpoint']), policy))?.toString();
    const scopesSupported = stringList(meta['scopes_supported']);
    const scopes = [...new Set([...stringList(resourceMeta['scopes_supported']), ...(scopesSupported.includes('offline_access') ? ['offline_access'] : [])])];
    return {
      resource: resource ?? serverUrl, scopes,
      server: { issuer: stripSlash(issuer), authorizationEndpoint, tokenEndpoint, scopesSupported,
        ...(registrationEndpoint ? { registrationEndpoint } : {}), ...(revocationEndpoint ? { revocationEndpoint } : {}) },
    };
  }

  private async register(server: AuthorizationServer, redirectUri: string, policy: UrlPolicy, signal: AbortSignal): Promise<McpOAuthRegistration> {
    if (!server.registrationEndpoint) throw new McpOAuthError('registration_failed', 'The authorization server has no registration endpoint.');
    let response: Response;
    try {
      response = await this.send(server.registrationEndpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ client_name: CLIENT_NAME, redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'], token_endpoint_auth_method: 'none' }),
      }, policy, signal);
    } catch {
      if (signal.aborted) throw new McpOAuthError('cancelled', 'The login was cancelled.');
      throw new McpOAuthError('registration_failed', 'The registration request failed.');
    }
    let body: unknown;
    try { body = await this.readBody(response); } catch { body = null; }
    const clientId = isRecord(body) ? text(body['client_id']) : undefined;
    if (!response.ok || !clientId) throw new McpOAuthError('registration_failed', `The registration was refused (HTTP ${response.status}).`);
    return { issuer: server.issuer, clientId, redirectUri };
  }

  /** One request to the token endpoint. A 4xx answer is permanent; a network error, a timeout and a 5xx answer are not. */
  private async tokenRequest(endpoint: string, params: Record<string, string>, failure: 'token_exchange_failed' | 'refresh_failed', policy: UrlPolicy, signal?: AbortSignal): Promise<McpOAuthTokens> {
    let response: Response;
    try {
      response = await this.send(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams(params).toString(),
      }, policy, signal);
    } catch {
      if (signal?.aborted) throw new McpOAuthError('cancelled', 'The login was cancelled.');
      throw new McpOAuthError(failure, 'The token request failed.', false);
    }
    let body: unknown;
    try { body = await this.readBody(response); } catch { body = null; }
    if (!response.ok) {
      const detail = isRecord(body) ? safeOAuthError(body['error']) : undefined;
      throw new McpOAuthError(failure, `The token endpoint refused the request (HTTP ${response.status}${detail ? `, ${detail}` : ''}).`, response.status < 500);
    }
    const accessToken = isRecord(body) ? text(body['access_token']) : undefined;
    const tokenType = isRecord(body) ? text(body['token_type']) : undefined;
    if (!isRecord(body) || !accessToken || (tokenType !== undefined && tokenType.toLowerCase() !== 'bearer')) throw new McpOAuthError(failure, 'The token response is not valid.');
    // A given `expires_in` that is not a positive integer counts as "already expired" (expiresAt = now): the next job refreshes. A missing one means no expiry is known.
    const rawExpires = body['expires_in'];
    const expiresAt = rawExpires === undefined ? undefined
      : typeof rawExpires === 'number' && Number.isInteger(rawExpires) && rawExpires > 0 ? this.now() + rawExpires * 1000 : this.now();
    const refreshToken = text(body['refresh_token']);
    const scope = text(body['scope']);
    return { accessToken, ...(refreshToken ? { refreshToken } : {}), ...(expiresAt === undefined ? {} : { expiresAt }), ...(scope ? { scope } : {}) };
  }

  private exchangeCode(server: AuthorizationServer, registration: McpOAuthRegistration, redirectUri: string, code: string, verifier: string,
    resource: string, policy: UrlPolicy, signal: AbortSignal): Promise<McpOAuthTokens> {
    return this.tokenRequest(server.tokenEndpoint, {
      grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: registration.clientId, code_verifier: verifier, resource,
    }, 'token_exchange_failed', policy, signal);
  }

  /** Refreshes with the stored metadata and client. A missing refresh token, endpoint or client is a permanent failure. */
  private async refresh(server: McpOAuthServerRef, state: McpOAuthState, tokens: McpOAuthTokens): Promise<McpOAuthTokens> {
    const endpoint = state.authorizationServer?.tokenEndpoint;
    const clientId = state.registration?.clientId;
    if (!tokens.refreshToken || !endpoint || !clientId) throw new McpOAuthError('refresh_failed', 'There is no refresh token to use.');
    const next = await this.tokenRequest(endpoint, {
      grant_type: 'refresh_token', refresh_token: tokens.refreshToken, client_id: clientId, resource: state.resource ?? server.url,
    }, 'refresh_failed', policyFor(server.url));
    // A server may keep the old refresh token and send no new one.
    return { ...next, ...(next.refreshToken || !tokens.refreshToken ? {} : { refreshToken: tokens.refreshToken }) };
  }
}
