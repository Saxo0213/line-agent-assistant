import { homedir } from 'node:os';
import type { SystemErrorRow } from '../../desktop-protocol.js';
import type { SystemActivityRow } from './system-records.js';

/** The `/log` command: the export holds only the rows of the two Settings > Records tabs (system activity and system errors). */

export const LOG_DEFAULT_MINUTES = 60;
export const LOG_MIN_MINUTES = 1;
export const LOG_MAX_MINUTES = 1440;
/** The size limit of the file. */
export const LOG_MAX_BYTES = 20 * 1024 * 1024;
/** Bytes kept free for the header block. */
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

/** `MM/DD HH:mm:ss` in Asia/Taipei. */
export function formatRowTime(iso: string): string {
  const p = taipeiParts(new Date(iso));
  return `${p.month}/${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

function formatFullTaipei(date: Date): string {
  const p = taipeiParts(date);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

export function logFileName(now: Date, minutes: number): string {
  const p = taipeiParts(now);
  return `linejs-log-${p.year}${p.month}${p.day}-${p.hour}${p.minute}-${minutes}m.txt`;
}

/** The text of one activity row without its time: `[category] text`. */
export function activityBody(row: SystemActivityRow): string {
  return row.kind === 'audit'
    ? `[audit] ${row.action} ${row.phase}`
    : `[attachment] ${row.action} ${row.status} 重試=${row.retryCount}`;
}

/** The text of one error row without its time: `[error] text`. */
export function errorBody(row: SystemErrorRow): string {
  const fields: string[] = [row.code];
  const d = row.diagnostic;
  if (d) {
    fields.push(`operation=${d.operation}`, `stage=${d.stage}`, `category=${d.category}`, `recovery=${d.recovery}`);
    if (d.ipcAction !== undefined) fields.push(`ipcAction=${d.ipcAction}`);
    if (d.reason !== undefined) fields.push(`reason=${d.reason}`);
    if (d.failureKind !== undefined) fields.push(`failureKind=${d.failureKind}`);
    if (d.provider !== undefined) fields.push(`provider=${d.provider}`);
    if (d.detail !== undefined) fields.push(`detail=${d.detail}`);
    if (d.outcome !== undefined) fields.push(`outcome=${d.outcome}`);
    if (d.statusCode !== undefined) fields.push(`statusCode=${d.statusCode}`);
    if (d.upstreamStatus !== undefined) fields.push(`upstreamStatus=${d.upstreamStatus}`);
    if (d.upstreamCode !== undefined) fields.push(`upstreamCode=${d.upstreamCode}`);
  }
  if (row.correlationId !== undefined) fields.push(`correlation=${row.correlationId}`);
  return `[error] ${row.action} ${fields.join(' ')}`;
}

export interface LogExportInput {
  errors: readonly SystemErrorRow[];
  activity: readonly SystemActivityRow[];
  /** True when a source read was partial. */
  partial: boolean;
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
  /** The real row counts in range (before the merge and the size cap). */
  errorRows: number;
  activityRows: number;
  /** The lines after the merge (and the size cap). */
  errorLines: number;
  activityLines: number;
  truncated: boolean;
  redactions: RedactionCounts;
}

type Row = { time: number; iso: string; order: number; body: string };
/** One output line: consecutive rows with the same body. */
type Group = { first: Row; last: Row; count: number; body: string; rows: number };

/**
 * Merges consecutive rows with an equal body (all fields except the time). The rows are oldest first.
 * The line is `MM/DD HH:mm:ss [category] text`, or `MM/DD HH:mm:ss–HH:mm:ss [category] text ×count` for a group.
 */
function mergeRows(rows: readonly Row[]): Group[] {
  const groups: Group[] = [];
  for (const row of rows) {
    const last = groups[groups.length - 1];
    if (last && last.body === row.body) { last.last = row; last.count += 1; last.rows += 1; }
    else groups.push({ first: row, last: row, count: 1, body: row.body, rows: 1 });
  }
  return groups;
}

function groupLine(group: Group): string {
  const start = formatRowTime(group.first.iso);
  if (group.count === 1) return `${start} ${group.body}`;
  const end = formatRowTime(group.last.iso);
  // The end shows the date only when it differs from the start date.
  const endText = end.slice(0, 5) === start.slice(0, 5) ? end.slice(6) : end;
  return `${start}–${endText} ${group.body} ×${group.count}`;
}

/**
 * Builds the export file text. Every row in range is kept, oldest first in each section; consecutive rows with an equal text merge
 * into one line. When the file is too large, the oldest lines are dropped.
 */
export function buildLogExport(input: LogExportInput): LogExportResult {
  const end = input.now.getTime();
  const start = end - input.minutes * 60_000;
  const redactions = emptyRedactionCounts();
  const home = input.home ?? homedir();
  const inRange = <T extends { createdAt: string }>(rows: readonly T[]): T[] => rows.filter((row) => {
    const time = Date.parse(row.createdAt);
    return Number.isFinite(time) && time >= start && time <= end;
  });
  // The projections give newest first, so a larger `order` is older. Rows of the same millisecond go oldest first: larger `order` first.
  const toRows = <T extends { createdAt: string }>(rows: readonly T[], body: (row: T) => string): Row[] => inRange(rows)
    .map((row, order): Row => ({ time: Date.parse(row.createdAt), iso: row.createdAt, order, body: redactLine(body(row), redactions, home) }))
    .sort((a, b) => a.time - b.time || b.order - a.order);
  const errorRows = toRows(input.errors, errorBody);
  const activityRows = toRows(input.activity, activityBody);
  const errorGroups = mergeRows(errorRows);
  const activityGroups = mergeRows(activityRows);

  type Entry = { section: 'error' | 'activity'; group: Group; line: string; size: number };
  const entries: Entry[] = [
    ...errorGroups.map((group): Entry => ({ section: 'error', group, line: groupLine(group), size: 0 })),
    ...activityGroups.map((group): Entry => ({ section: 'activity', group, line: groupLine(group), size: 0 })),
  ];
  for (const entry of entries) entry.size = Buffer.byteLength(entry.line) + 1;

  const maxBytes = input.maxBytes ?? LOG_MAX_BYTES;
  const budget = Math.max(0, maxBytes - HEADER_RESERVE_BYTES);
  // Keep the newest lines first until the budget ends. For the same millisecond the older line has the larger `order`.
  const newestFirst = [...entries].sort((a, b) => b.group.last.time - a.group.last.time || a.group.last.order - b.group.last.order);
  const kept = new Set<Entry>();
  let used = 0;
  let full = false;
  for (const entry of newestFirst) {
    if (full || used + entry.size > budget) { full = true; continue; }
    used += entry.size;
    kept.add(entry);
  }
  const truncated = kept.size < entries.length;
  const keptErrors = errorGroups.map((_, i) => entries[i]!).filter((entry) => kept.has(entry));
  const keptActivity = activityGroups.map((_, i) => entries[errorGroups.length + i]!).filter((entry) => kept.has(entry));
  const oldestKept = [...kept].reduce((min, entry) => Math.min(min, entry.group.first.time), end);

  const header = [
    'LINEJS LOG 匯出（設定 → 紀錄：系統錯誤、系統紀錄）',
    `App 版本：${input.appVersion}`,
    `安裝版：${input.packaged ? '是' : '否（開發版）'}`,
    `範圍：最近 ${input.minutes} 分鐘`,
    `Asia/Taipei：${formatFullTaipei(new Date(start))} ～ ${formatFullTaipei(input.now)}`,
    `UTC：${new Date(start).toISOString()} ～ ${input.now.toISOString()}`,
    `系統錯誤：${errorRows.length} 列（合併後 ${errorGroups.length} 行${keptErrors.length < errorGroups.length ? `，輸出 ${keptErrors.length} 行` : ''}）`,
    `系統紀錄：${activityRows.length} 列（合併後 ${activityGroups.length} 行${keptActivity.length < activityGroups.length ? `，輸出 ${keptActivity.length} 行` : ''}）`,
    truncated
      ? `截斷：是（超過 ${Math.round(maxBytes / 1024 / 1024)} MB，捨棄 ${entries.length - kept.size} 行最舊的行；保留 ${formatFullTaipei(new Date(oldestKept))} 之後）`
      : '截斷：否',
    ...(input.partial ? ['資料不完整：是（至少一個資料來源讀取逾時或失敗）'] : []),
  ];
  const body = (title: string, rows: Entry[]): string[] => ['', title, ...(rows.length > 0 ? rows.map((entry) => entry.line) : ['（範圍內沒有資料）'])];
  const text = [...header, ...body('## 系統錯誤', keptErrors), ...body('## 系統紀錄', keptActivity)].join('\n') + '\n';
  return { fileName: logFileName(input.now, input.minutes), text, bytes: Buffer.byteLength(text), errorRows: errorRows.length,
    activityRows: activityRows.length, errorLines: keptErrors.length, activityLines: keptActivity.length, truncated, redactions };
}
