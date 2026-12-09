import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

/**
 * The MCP token of one ACP bot process (docs/architecture/acp-bots.md). The service issues one token when the process starts and revokes it when
 * the process ends. The plain token exists in memory only; the table keeps its SHA-256 digest.
 */
export const ACP_BOT_TOKEN_PREFIX = 'acpbot_';
export const ACP_BOT_PRINCIPAL_PREFIX = 'acp_bot:';
export const acpBotPrincipal = (botId: string): string => `${ACP_BOT_PRINCIPAL_PREFIX}${botId}`;
export const isAcpBotPrincipal = (principalId: string): boolean => principalId.startsWith(ACP_BOT_PRINCIPAL_PREFIX);
export const isAcpBotTokenText = (value: string): boolean => value.startsWith(ACP_BOT_TOKEN_PREFIX);

const digestOf = (token: string): Buffer => createHash('sha256').update(token, 'utf8').digest();

export interface IssueAcpBotTokenInput {
  botId: string;
  botName: string;
  /** Account scopes of the token, in the form of `role:AGENT`. */
  accountScopes: readonly string[];
  toolScopes: readonly string[];
  /** Minutes until the token expires (idle_minutes + turn_timeout_minutes). */
  lifetimeMinutes: number;
}

export interface IssuedAcpBotToken { tokenId: string; token: string; expiresAt: string }

/** Writes one ACTIVE token row. `toolScopes` has 1 to 64 items (the table check); the caller issues no token for an empty scope list. */
export async function issueAcpBotToken(pool: Pool, input: IssueAcpBotTokenInput): Promise<IssuedAcpBotToken> {
  const token = `${ACP_BOT_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const tokenId = randomUUID();
  const result = await pool.query<{ expires_at: Date }>(
    `INSERT INTO mcp_agent_tokens (token_id, token_digest, principal_id, device_label, account_scopes, tool_scopes, expires_at)
     VALUES ($1, $2, $3, $4, $5::text[], $6::text[], clock_timestamp() + ($7::int * interval '1 minute')) RETURNING expires_at`,
    [tokenId, digestOf(token), acpBotPrincipal(input.botId), `ACP ${input.botName}`.slice(0, 120), [...input.accountScopes], [...input.toolScopes],
      Math.max(1, Math.trunc(input.lifetimeMinutes))]);
  return { tokenId, token, expiresAt: result.rows[0]!.expires_at.toISOString() };
}

/** Revokes one token. A token that is revoked already stays as it is. Returns whether a row changed. */
export async function revokeAcpBotToken(pool: Pool, tokenId: string): Promise<boolean> {
  const result = await pool.query(
    `UPDATE mcp_agent_tokens SET state = 'REVOKED', revoked_at = clock_timestamp(), grant_version = grant_version + 1
     WHERE token_id = $1 AND state = 'ACTIVE'`, [tokenId]);
  return (result.rowCount ?? 0) > 0;
}

/** Revokes every ACTIVE token of one bot (delete of the bot). Returns the number of tokens. */
export async function revokeAcpBotTokensOfBot(pool: Pool, botId: string): Promise<number> {
  const result = await pool.query(
    `UPDATE mcp_agent_tokens SET state = 'REVOKED', revoked_at = clock_timestamp(), grant_version = grant_version + 1
     WHERE principal_id = $1 AND state = 'ACTIVE'`, [acpBotPrincipal(botId)]);
  return result.rowCount ?? 0;
}

/** App start: no ACP process survives a restart, so every ACTIVE ACP token is revoked. Returns the number of tokens. */
export async function revokeAllAcpBotTokens(pool: Pool): Promise<number> {
  const result = await pool.query(
    `UPDATE mcp_agent_tokens SET state = 'REVOKED', revoked_at = clock_timestamp(), grant_version = grant_version + 1
     WHERE principal_id LIKE $1 AND state = 'ACTIVE'`, [`${ACP_BOT_PRINCIPAL_PREFIX}%`]);
  return result.rowCount ?? 0;
}

export interface AcpBotTokenIdentity {
  tokenId: string;
  principalId: string;
  accountScopes: string[];
  toolScopes: string[];
}

/** The identity of an ACTIVE, not expired ACP token. Any other text, a revoked token and an expired token give null. */
export async function authenticateAcpBotToken(pool: Pool, token: string): Promise<AcpBotTokenIdentity | null> {
  if (!isAcpBotTokenText(token) || token.length > 256) return null;
  const result = await pool.query<{ token_id: string; principal_id: string; account_scopes: string[]; tool_scopes: string[] }>(
    `UPDATE mcp_agent_tokens SET last_used_at = clock_timestamp()
     WHERE token_digest = $1 AND state = 'ACTIVE' AND revoked_at IS NULL AND principal_id LIKE $2
       AND (expires_at IS NULL OR expires_at > clock_timestamp())
     RETURNING token_id, principal_id, account_scopes, tool_scopes`, [digestOf(token), `${ACP_BOT_PRINCIPAL_PREFIX}%`]);
  const row = result.rows[0];
  return row ? { tokenId: row.token_id, principalId: row.principal_id, accountScopes: row.account_scopes, toolScopes: row.tool_scopes } : null;
}
