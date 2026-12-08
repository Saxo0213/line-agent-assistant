import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { decodeMcpMessageCursor, encodeMcpMessageCursor, type McpMessageRecord } from '@line-agent/contracts';
import { McpDomainError, type MessageRepository } from '@line-agent/database';

export function redactMcpSensitiveText(value: string | null): string | null {
  if (value === null) return null;
  return value
    .replace(/(authorization\s*["']?\s*[:=]\s*["']?)(?:bearer|basic)\s+[^\s"',;]+/gi, '$1[REDACTED]')
    .replace(
      /(["']?\b[A-Z0-9_]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|secret|password|token|certificate|credential)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/gi,
      '$1[REDACTED]',
    )
    .replace(/\bla_mcp_[A-Za-z0-9_-]{43}\b/g, '[REDACTED]')
    .replace(/\bsk-[a-zA-Z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/\beyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/g, '[REDACTED]')
    .replace(/(\b(?:postgres(?:ql)?|https?):\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/\bLW-[A-HJ-NP-Z2-9]{8}\b/g, '[REDACTED_VERIFICATION_CODE]')
    .replace(/\bRA-[A-Za-z0-9_-]+/g, '[REDACTED]');
}

export function redactMessages(messages: readonly McpMessageRecord[]): McpMessageRecord[] {
  return messages.map((message) => ({
    ...message,
    text: redactMcpSensitiveText(message.text),
  }));
}

export function pickMessageShape(args: { accountId?: string | undefined; target?: string | undefined; chatType?: string | undefined; chatId?: string | undefined; conversationTitle?: string | undefined; senderId?: string | undefined; senderName?: string | undefined; text?: string | undefined }): Record<string, unknown> {
  return { a: args.accountId ?? null, t: args.target ?? null, ct: args.chatType ?? null, c: args.chatId ?? null, ti: args.conversationTitle ?? null, si: args.senderId ?? null, sn: args.senderName ?? null, x: args.text ?? null };
}

export function formatValidationIssues(error: { issues: ReadonlyArray<{ message: string; path: readonly PropertyKey[] }> }): string {
  return error.issues.slice(0, 5).map(({ message, path }) => `${path.length ? `${path.map(String).join('.')}: ` : ''}${message}`).join('; ')
    || 'Invalid input.';
}

/** Cursor shape of the by-time filters; absent filters add no key, so a cursor from an unfiltered query keeps its hash. */
export function pickMessageFilterShape(args: { excludeChatIds?: readonly string[] | undefined; direction?: string | undefined; kinds?: readonly string[] | undefined; excludeKinds?: readonly string[] | undefined }): Record<string, unknown> {
  const sorted = (values: readonly string[] | undefined) => (values && values.length > 0 ? [...new Set(values)].sort() : null);
  const excludeChatIds = sorted(args.excludeChatIds);
  const kinds = sorted(args.kinds);
  const excludeKinds = sorted(args.excludeKinds);
  return {
    ...(excludeChatIds ? { xc: excludeChatIds } : {}),
    ...(args.direction ? { d: args.direction } : {}),
    ...(kinds ? { k: kinds } : {}),
    ...(excludeKinds ? { xk: excludeKinds } : {}),
  };
}

/** Message query filters of the by-time tools in the form the repository takes. */
export function messageFilterArgs(args: { excludeChatIds?: string[] | undefined; direction?: 'inbound' | 'outbound' | undefined; kinds?: McpMessageRecord['kind'][] | undefined; excludeKinds?: McpMessageRecord['kind'][] | undefined }) {
  return {
    ...(args.excludeChatIds ? { excludeChatIds: args.excludeChatIds } : {}),
    ...(args.direction ? { direction: args.direction } : {}),
    ...(args.kinds ? { kinds: args.kinds } : {}),
    ...(args.excludeKinds ? { excludeKinds: args.excludeKinds } : {}),
  };
}

export type MessageQueryBase = Parameters<MessageRepository['queryTargetMessagePage']>[0];

/** One keyset page of archived messages; the cursor is bound to the query shape so it cannot be replayed on another query. */
export async function queryMessagePage(
  repo: MessageRepository,
  base: MessageQueryBase,
  args: { cursor?: string | undefined; limit?: number | undefined },
  shape: Record<string, unknown>,
  order: 'asc' | 'desc',
  client: PoolClient,
): Promise<{ messages: McpMessageRecord[]; hasMore: boolean; nextCursor: string | null; page: { returned: number; limit: number; hasMore: boolean; nextCursor: string | null } }> {
  const queryHash = createHash('sha256').update(JSON.stringify(shape)).digest('hex').slice(0, 16);
  let after: { occurredAt: string; messageId: string } | undefined;
  if (args.cursor !== undefined) {
    const decoded = decodeMcpMessageCursor(args.cursor);
    if (!decoded) throw new McpDomainError('INVALID_INPUT', 'Invalid cursor.');
    if (decoded.queryHash !== queryHash) {
      throw new McpDomainError('INVALID_INPUT', 'This cursor was issued for a different query. Pass nextCursor only to a call with the same target, text, sender and time range filters.');
    }
    after = { occurredAt: decoded.occurredAt, messageId: decoded.messageId };
  }
  const limit = Math.max(1, Math.min(200, args.limit ?? 50));
  const result = await repo.queryTargetMessagePage({ ...base, limit, order, ...(after ? { after } : {}) }, client);
  const messages = redactMessages(result.messages);
  const nextCursor = result.hasMore && result.lastKey ? encodeMcpMessageCursor({ ...result.lastKey, queryHash }) : null;
  return { messages, hasMore: nextCursor !== null, nextCursor, page: { returned: messages.length, limit, hasMore: nextCursor !== null, nextCursor } };
}

export function numberMcpTargets<T extends {
  accountId: string;
  chatType: string;
  chatId: string;
  conversationTitle: string | null;
}>(listedTargets: readonly T[]): Array<T & { no: number }> {
  const chatTypeOrder: Record<string, number> = { community: 0, group: 0, room: 1, direct: 2 };
  return [...listedTargets]
    .sort((a, b) =>
      (chatTypeOrder[a.chatType] ?? 3) - (chatTypeOrder[b.chatType] ?? 3) ||
      (a.conversationTitle ?? '').localeCompare(b.conversationTitle ?? '') ||
      a.chatId.localeCompare(b.chatId) ||
      a.accountId.localeCompare(b.accountId) ||
      a.chatType.localeCompare(b.chatType),
    )
    .map((target, index) => ({ ...target, no: index + 1 }));
}

export const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
};
