import { homedir } from 'node:os';
import type { LogAttachmentRow, LogAuditRow } from '@line-agent/database';

/** The `/log` command: the export is a plain JSON copy of the `audit_logs` and `attachments` rows of the time range. */

export const LOG_DEFAULT_MINUTES = 60;
export const LOG_MIN_MINUTES = 1;
export const LOG_MAX_MINUTES = 1440;
/** The size limit of the file. */
export const LOG_MAX_BYTES = 20 * 1024 * 1024;
/** Bytes kept free for the `meta` block. */
const HEADER_RESERVE_BYTES = 4096;

export type LogCommand = { kind: 'export'; minutes: number } | { kind: 'usage' };

/**
 * Reads the command text. Returns null when the text is not a `/log` command.
 * Full-width digits and spaces count as half-width. No number gives 60 minutes.
 * A number outside 1..1440, or anything that is not a whole number, gives `usage`.
 */
export function parseLogCommand(text: string): LogCommand | null {
  const normalized = text.normalize('NFKC').trim().toLowerCase();
  const match = /^\/log(?:\s+(.*))?$/s.exec(normalized);
  if (!match) return null;
  const argument = match[1]?.trim() ?? '';
  if (argument === '') return { kind: 'export', minutes: LOG_DEFAULT_MINUTES };
  if (!/^\d{1,6}$/.test(argument)) return { kind: 'usage' };
  const minutes = Number(argument);
  return minutes >= LOG_MIN_MINUTES && minutes <= LOG_MAX_MINUTES ? { kind: 'export', minutes } : { kind: 'usage' };
}

export type RedactionCounts = { mid: number; secret: number; url: number; path: number };
export const emptyRedactionCounts = (): RedactionCounts => ({ mid: 0, secret: 0, url: 0, path: 0 });

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const homePatternCache = new Map<string, RegExp>();

/** A regular expression that matches the home path with either kind of slash, and any `X:\Users\<name>` path. */
function homePathPattern(home: string): RegExp {
  const cached = homePatternCache.get(home);
  if (cached) { cached.lastIndex = 0; return cached; }
  const parts = home.split(/[\\/]+/).filter((part) => part.length > 0).map(escapeRegExp);
  const own = parts.length > 0 ? `${/^[\\/]/.test(home) ? '[\\\\/]' : ''}${parts.join('[\\\\/]+')}` : '';
  const generic = '[A-Za-z]:[\\\\/]+Users[\\\\/]+[^\\\\/\\s"\']+';
  const pattern = new RegExp(own ? `(?:${own})|(?:${generic})` : generic, 'gi');
  homePatternCache.set(home, pattern);
  return pattern;
}

const MID_PATTERN = /(?<![0-9a-z])[ucr][0-9a-f]{32}(?![0-9a-f])/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g;
/** `scheme://user:password@host`: the userinfo is masked. */
const URL_USERINFO_PATTERN = /(\bhttps?:\/\/)[^\s/@?#"'<>]+@/gi;
/** A URL with a query string, a fragment, or both. */
const URL_QUERY_FRAGMENT_PATTERN = /(\bhttps?:\/\/[^\s?#"'<>]+)(\?[^\s"'<>#]*)?(#[^\s"'<>]*)?/gi;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
/**
 * A field whose name holds token, api key, password, secret or authorization (with any prefix and suffix, such as accessToken,
 * ANTHROPIC_API_KEY, client_secret, "authToken"), or is x-line-access or x-lcs. An unquoted value is masked to the end of the field.
 */
const SECRET_FIELD_PATTERN = /(?<![A-Za-z0-9_-])((?:[A-Za-z0-9_-]*(?:token|api[_-]?key|password|secret|authorization)[A-Za-z0-9_-]*)|x-line-access|x-lcs)(["']?\s*[:=]\s*)((?:Bearer|Basic)\s+)?("[^"]*"|'[^']*'|[^\s,;&}]+)/gi;

/** Masks one line (spec section: Masking). The counts add up in `counts`. */
export function redactLine(line: string, counts: RedactionCounts = emptyRedactionCounts(), home: string = homedir()): string {
  let text = line;
  text = text.replace(URL_USERINFO_PATTERN, (_all, scheme: string) => { counts.url += 1; return `${scheme}[redacted]@`; });
  text = text.replace(URL_QUERY_FRAGMENT_PATTERN, (all, base: string, query: string | undefined, fragment: string | undefined) => {
    if (query === undefined && fragment === undefined) return all;
    counts.url += 1;
    return `${base}${query === undefined ? '' : '?[redacted]'}${fragment === undefined ? '' : '#[redacted]'}`;
  });
  text = text.replace(JWT_PATTERN, () => { counts.secret += 1; return '[redacted]'; });
  text = text.replace(BEARER_PATTERN, () => { counts.secret += 1; return 'Bearer [redacted]'; });
  text = text.replace(SECRET_FIELD_PATTERN, (all, name: string, separator: string, _scheme: string | undefined, value: string) => {
    if (value === '[redacted]') return all;
    counts.secret += 1;
    const quote = value.startsWith('"') || value.startsWith("'") ? value[0] : '';
    return `${name}${separator}${quote}[redacted]${quote}`;
  });
  text = text.replace(MID_PATTERN, (mid) => { counts.mid += 1; return `${mid.slice(0, 5)}…`; });
  text = text.replace(homePathPattern(home), () => { counts.path += 1; return '%USERPROFILE%'; });
  return text;
}

const TAIPEI = 'Asia/Taipei';
const taipeiFormat = new Intl.DateTimeFormat('en-GB', { timeZone: TAIPEI, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit' });

function taipeiParts(date: Date): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of taipeiFormat.formatToParts(date)) out[part.type] = part.value;
  return out;
}

/** `linejs-log-<yyyyMMdd-HHmm>-<N>m.json`; the time is Asia/Taipei. */
export function logFileName(now: Date, minutes: number): string {
  const p = taipeiParts(now);
  return `linejs-log-${p.year}${p.month}${p.day}-${p.hour}${p.minute}-${minutes}m.json`;
}

export interface LogExportInput {
  /** The `audit_logs` rows of the range, oldest first, `details` as stored. */
  auditRows: readonly LogAuditRow[];
  /** The `attachments` rows of the range, oldest first. */
  attachmentRows: readonly LogAttachmentRow[];
  now: Date;
  minutes: number;
  appVersion: string;
  packaged: boolean;
  /** Test seam. Defaults to the home directory of the user. */
  home?: string;
  /** Test seam. Defaults to 20 MB. */
  maxBytes?: number;
}

export interface LogExportResult {
  fileName: string;
  text: string;
  bytes: number;
  /** The rows read for the range (before the size cap). */
  auditRows: number;
  attachmentRows: number;
  truncated: boolean;
  redactions: RedactionCounts;
}

/** A copy of the value with every string masked by `redactLine`. */
function redactValue(value: unknown, mask: (text: string) => string): unknown {
  if (typeof value === 'string') return mask(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, mask));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = redactValue(item, mask);
    return out;
  }
  return value;
}

type Entry = { section: 'audit' | 'attachment'; action: string; time: number; order: number; row: unknown; size: number };

/** The group name of the attachment rows in `meta.dropped`. */
const ATTACHMENT_GROUP = 'attachments';

/** The bytes one row takes inside the array of the file (2-space indent, nested two levels, plus the comma and the line end). */
function rowBytes(row: unknown): number {
  const text = JSON.stringify(row, null, 2);
  return Buffer.byteLength(text) + (text.split('\n').length * 4) + 2;
}

/**
 * Builds the export file: `meta`, `audit_logs` and `attachments`, oldest first. Every string value is masked.
 * When the file is too large, the oldest row of the action with the most rows is dropped, again and again, until the file fits.
 * `meta.dropped` lists each action that lost rows.
 */
export function buildLogExport(input: LogExportInput): LogExportResult {
  const end = input.now.getTime();
  const start = end - input.minutes * 60_000;
  const redactions = emptyRedactionCounts();
  const home = input.home ?? homedir();
  const mask = (text: string): string => redactLine(text, redactions, home);
  const entries: Entry[] = [];
  const auditEntries: Entry[] = [];
  const attachmentEntries: Entry[] = [];
  for (const row of input.auditRows) {
    const entry: Entry = { section: 'audit', action: String(row.action), time: Date.parse(row.createdAt), order: entries.length,
      row: redactValue({ created_at: row.createdAt, action: row.action, actor: row.actor, details: row.details }, mask), size: 0 };
    entry.size = rowBytes(entry.row);
    entries.push(entry); auditEntries.push(entry);
  }
  for (const row of input.attachmentRows) {
    const entry: Entry = { section: 'attachment', action: ATTACHMENT_GROUP, time: Date.parse(row.updatedAt), order: entries.length,
      row: redactValue({ attachment_id: row.attachmentId, kind: row.kind, status: row.status, retry_count: row.retryCount, error: row.error,
        retry_after: row.retryAfter, created_at: row.createdAt, updated_at: row.updatedAt }, mask), size: 0 };
    entry.size = rowBytes(entry.row);
    entries.push(entry); attachmentEntries.push(entry);
  }

  const maxBytes = input.maxBytes ?? LOG_MAX_BYTES;
  let budget = Math.max(0, maxBytes - HEADER_RESERVE_BYTES);
  // Group the rows by action (the attachment rows form one group). Each group is oldest first.
  type Group = { action: string; rows: Entry[]; head: number };
  const groups = new Map<string, Group>();
  for (const entry of entries) {
    const action = entry.section === 'attachment' ? ATTACHMENT_GROUP : entry.action;
    let group = groups.get(action);
    if (!group) { group = { action, rows: [], head: 0 }; groups.set(action, group); }
    group.rows.push(entry);
  }
  const timeOf = (entry: Entry): number => (Number.isFinite(entry.time) ? entry.time : 0);
  for (const group of groups.values()) group.rows.sort((a, b) => timeOf(a) - timeOf(b) || a.order - b.order);

  // Max-heap of the groups that still have rows. The key is the remaining row count. Equal counts: the smaller action name is first.
  const remaining = (group: Group): number => group.rows.length - group.head;
  const before = (a: Group, b: Group): boolean => remaining(a) > remaining(b) || (remaining(a) === remaining(b) && a.action < b.action);
  const heap: Group[] = [...groups.values()];
  const siftDown = (from: number): void => {
    let i = from;
    for (;;) {
      const left = 2 * i + 1;
      const right = left + 1;
      let top = i;
      if (left < heap.length && before(heap[left]!, heap[top]!)) top = left;
      if (right < heap.length && before(heap[right]!, heap[top]!)) top = right;
      if (top === i) return;
      [heap[i], heap[top]] = [heap[top]!, heap[i]!];
      i = top;
    }
  };
  for (let i = (heap.length >> 1) - 1; i >= 0; i -= 1) siftDown(i);

  /** An upper bound of the bytes of one `meta.dropped` entry (the longest ISO time, the most digits, indent of four levels). */
  const droppedEntryBytes = (group: Group): number => {
    const text = JSON.stringify({ action: group.action, deleted: group.rows.length, earliestKept: '0000-00-00T00:00:00.000Z' }, null, 2);
    return Buffer.byteLength(text) + (text.split('\n').length * 6) + 2;
  };

  let used = entries.reduce((sum, entry) => sum + entry.size, 0);
  const kept = new Set<Entry>(entries);
  /** Drops the oldest row of the group with the most rows, again and again, until `used` is not more than `limit`. */
  const trim = (limit: number): void => {
    while (used > limit && heap.length > 0) {
      const largest = heap[0]!;
      const removed = largest.rows[largest.head]!;
      if (largest.head === 0) used += droppedEntryBytes(largest);
      largest.head += 1;
      used -= removed.size;
      kept.delete(removed);
      if (remaining(largest) === 0) { const last = heap.pop()!; if (heap.length > 0) { heap[0] = last; siftDown(0); } } else siftDown(0);
    }
  };

  const build = (): { text: string; truncated: boolean } => {
    const truncated = kept.size < entries.length;
    const dropped = [...groups.values()].filter((group) => group.head > 0).map((group) => {
      const first = group.rows[group.head];
      return { action: group.action, deleted: group.head,
        earliestKept: first && Number.isFinite(first.time) ? new Date(first.time).toISOString() : null };
    });
    const file = {
      meta: {
        appVersion: input.appVersion, packaged: input.packaged, minutes: input.minutes,
        from: new Date(start).toISOString(), to: input.now.toISOString(),
        auditRows: auditEntries.length, attachmentRows: attachmentEntries.length,
        truncated, ...(truncated ? { dropped } : {}),
      },
      audit_logs: auditEntries.filter((entry) => kept.has(entry)).map((entry) => entry.row),
      attachments: attachmentEntries.filter((entry) => kept.has(entry)).map((entry) => entry.row),
    };
    return { text: JSON.stringify(file, null, 2) + '\n', truncated };
  };

  trim(budget);
  let built = build();
  let bytes = Buffer.byteLength(built.text);
  // The estimate can be too low. Lower the budget by the excess and drop more rows. Each pass drops at least one row, so the loop ends.
  while (bytes > maxBytes && heap.length > 0) {
    budget = used - (bytes - maxBytes);
    trim(budget);
    built = build();
    bytes = Buffer.byteLength(built.text);
  }
  return { fileName: logFileName(input.now, input.minutes), text: built.text, bytes, auditRows: auditEntries.length,
    attachmentRows: attachmentEntries.length, truncated: built.truncated, redactions };
}
