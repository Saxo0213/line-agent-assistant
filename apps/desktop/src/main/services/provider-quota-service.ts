import type { AgentProvider, AgentRunRequest } from '@line-agent/contracts';

/** The CLI account source that a quota query belongs to. */
export type QuotaAccount = NonNullable<AgentRunRequest['account']>;

export interface ProviderQuotaWindow { label: string; durationMins: number | null; usedPercent: number; resetsAt: string | null; blocksProvider: boolean }
export interface ProviderQuotaSnapshot {
  provider: AgentProvider;
  /** The account source of the snapshot. Absent for a system source that a caller did not name. */
  sourceId?: string;
  source: string; requestedAt: string; fetchedAt: string | null; stale: boolean; error: string | null; windows: ProviderQuotaWindow[];
  availabilityKnown: boolean;
  blocked?: boolean; recoveryAt?: string | null; evidence?: string | null;
}
const CACHE_TTL_MS = 60_000;
const BACKOFF_MS = 60_000;

function resetTimestamp(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // A number above 1e12 is a time in milliseconds; a smaller one is in seconds.
    const date = new Date(value > 1e12 ? value : value * 1000);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  if (typeof value === 'string') {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  return null;
}

export function codexQuotaWindows(value: unknown): ProviderQuotaWindow[] {
  if (!value || typeof value !== 'object') return [];
  const root = value as Record<string, unknown>;
  const limits = (root.rateLimits ?? root.rate_limits ?? root) as Record<string, unknown>;
  return ['primary', 'secondary'].flatMap((slot) => {
    const window = limits?.[slot];
    if (!window || typeof window !== 'object') return [];
    const item = window as Record<string, unknown>;
    const used = item.usedPercent ?? item.used_percent;
    if (typeof used !== 'number' || !Number.isFinite(used)) return [];
    const duration = item.windowDurationMins ?? item.window_duration_mins;
    const reset = item.resetsAt ?? item.resets_at;
    return [{ label: typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? `${duration} 分鐘` : slot,
      durationMins: typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : null,
      usedPercent: Math.max(0, Math.min(100, used)), resetsAt: resetTimestamp(reset), blocksProvider: true }];
  }).sort((a, b) => (a.durationMins ?? Infinity) - (b.durationMins ?? Infinity));
}

function claudeQuotaWindows(value: unknown): { windows: ProviderQuotaWindow[]; availabilityKnown: boolean } {
  const data = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const structured = Array.isArray(data.limits) ? data.limits.flatMap((raw): ProviderQuotaWindow[] => {
    if (!raw || typeof raw !== 'object') return [];
    const item = raw as Record<string, unknown>;
    const { kind, group, percent, scope } = item;
    if (typeof kind !== 'string' || typeof group !== 'string' || typeof percent !== 'number' || !Number.isFinite(percent)) return [];
    const model = scope && typeof scope === 'object' ? (scope as Record<string, unknown>).model : null;
    const modelName = model && typeof model === 'object' && typeof (model as Record<string, unknown>).display_name === 'string'
      ? ((model as Record<string, unknown>).display_name as string).trim().slice(0, 80) : '';
    const label = kind === 'session' && group === 'session' ? '一般工作階段額度'
      : kind === 'weekly_all' && group === 'weekly' ? '一般每週額度'
        : kind === 'weekly_scoped' && group === 'weekly' ? `${modelName ? `${modelName} 專用` : '專用'}每週額度` : null;
    if (!label) return [];
    const generalScope = scope === null || scope === undefined;
    return [{ label, durationMins: null, usedPercent: Math.max(0, Math.min(100, percent)), resetsAt: resetTimestamp(item.resets_at),
      blocksProvider: generalScope && (kind === 'session' || kind === 'weekly_all') }];
  }) : [];
  const legacy = (keys: string[]) => keys.flatMap((key) => {
    const raw = data[key];
    if (!raw || typeof raw !== 'object') return [];
    const item = raw as Record<string, unknown>;
    const utilization = item.utilization;
    if (typeof utilization !== 'number' || !Number.isFinite(utilization)) return [];
    return [{ label: key, durationMins: null, usedPercent: Math.max(0, Math.min(100, utilization)), resetsAt: resetTimestamp(item.resets_at), blocksProvider: true }];
  });
  if (structured.length) {
    const hasSession = structured.some((window) => window.label === '一般工作階段額度');
    const hasWeekly = structured.some((window) => window.label === '一般每週額度');
    const legacyGeneral = legacy([...(hasSession ? [] : ['five_hour']), ...(hasWeekly ? [] : ['seven_day'])]);
    const windows = [...structured, ...legacyGeneral];
    return { windows, availabilityKnown: windows.some((window) => window.blocksProvider) };
  }
  const windows = legacy(['five_hour', 'seven_day']);
  return { windows, availabilityKnown: windows.length > 0 };
}

const AGY_QUOTA_SOURCE = 'agy usage --json';
const AGY_PERCENT_USED_KEYS = ['usedPercent', 'used_percent', 'percentUsed', 'percent_used', 'usagePercent', 'usage_percent'];
const AGY_FRACTION_USED_KEYS = ['usedFraction', 'used_fraction'];
const AGY_FRACTION_LEFT_KEYS = ['remainingFraction', 'remaining_fraction'];
const AGY_PERCENT_LEFT_KEYS = ['remainingPercent', 'remaining_percent', 'percentRemaining', 'percent_remaining', 'percentLeft', 'percent_left'];
const AGY_RESET_KEYS = ['resetsAt', 'resets_at', 'resetTime', 'reset_time', 'resetAt', 'reset_at'];
const AGY_LABEL_KEYS = ['label', 'name', 'model', 'modelName', 'model_name', 'displayName', 'display_name', 'id'];

const finiteNumber = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
const firstNumber = (item: Record<string, unknown>, keys: string[]): number | null => {
  for (const key of keys) { const value = finiteNumber(item[key]); if (value !== null) return value; }
  return null;
};

/**
 * The quota windows of the JSON of `agy usage --json`. The shape of that JSON is not fixed, so this reads it defensively: every object (to a
 * small depth) with a used percent, a used fraction, a remaining fraction or a remaining percent is one window. The result is empty for an
 * unknown shape, and the caller then reports the quota as unknown.
 * A fraction is 0 to 1; a percent is 0 to 100. A window blocks the provider only when its used percent reaches 100 (nothing is assumed).
 */
export function agyQuotaWindows(value: unknown): ProviderQuotaWindow[] {
  const windows: ProviderQuotaWindow[] = [];
  const visit = (node: unknown, depth: number): void => {
    if (depth > 4 || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const child of node) visit(child, depth + 1); return; }
    const item = node as Record<string, unknown>;
    const usedPercent = firstNumber(item, AGY_PERCENT_USED_KEYS);
    const usedFraction = firstNumber(item, AGY_FRACTION_USED_KEYS);
    const leftFraction = firstNumber(item, AGY_FRACTION_LEFT_KEYS);
    const leftPercent = firstNumber(item, AGY_PERCENT_LEFT_KEYS);
    const used = usedPercent ?? (usedFraction !== null ? usedFraction * 100 : leftFraction !== null ? (1 - leftFraction) * 100
      : leftPercent !== null ? 100 - leftPercent : null);
    if (used !== null) {
      const labelKey = AGY_LABEL_KEYS.find((key) => typeof item[key] === 'string' && (item[key] as string).trim() !== '');
      const label = labelKey ? (item[labelKey] as string).trim().slice(0, 80) : 'AGY 額度';
      const resetKey = AGY_RESET_KEYS.find((key) => item[key] !== undefined && item[key] !== null);
      const clamped = Math.max(0, Math.min(100, used));
      windows.push({ label, durationMins: null, usedPercent: Math.round(clamped * 100) / 100, resetsAt: resetKey ? resetTimestamp(item[resetKey]) : null,
        blocksProvider: clamped >= 100 });
      return;
    }
    for (const child of Object.values(item)) visit(child, depth + 1);
  };
  visit(value, 0);
  return windows;
}

const quotaSource = (provider: AgentProvider): string => provider === 'claude' ? 'Anthropic OAuth usage API'
  : provider === 'agy' ? AGY_QUOTA_SOURCE : 'Codex app-server account/rateLimits/read';
const providerTitle = (provider: AgentProvider): string => provider === 'claude' ? 'Claude' : provider === 'agy' ? 'AGY' : 'Codex';

export class ProviderQuotaService {
  /** The cache and the in-flight queries are keyed by account source id (the system source id equals the provider name). */
  private readonly cache = new Map<string, { snapshot: ProviderQuotaSnapshot; until: number; backoffUntil: number }>();
  private readonly flights = new Map<string, Promise<ProviderQuotaSnapshot>>();
  constructor(private readonly query: (provider: AgentProvider, account?: QuotaAccount) => Promise<unknown>, private readonly now = Date.now) {}

  private async refresh(provider: AgentProvider, account: QuotaAccount | undefined, force = false): Promise<ProviderQuotaSnapshot> {
    const sourceId = account?.id ?? provider;
    const now = this.now();
    const prior = this.cache.get(sourceId);
    const active = this.flights.get(sourceId);
    if (active) return active;
    if (!force && prior && now < prior.until) return prior.snapshot;
    if (!force && prior && now < prior.backoffUntil) return { ...prior.snapshot, stale: true, error: prior.snapshot.error ?? '查詢暫時退避中' };
    const flight = (async () => {
      const requestedAt = new Date(now).toISOString();
      try {
        const raw = await this.query(provider, account);
        const parsed = provider === 'claude' ? claudeQuotaWindows(raw)
          : provider === 'agy' ? { windows: agyQuotaWindows(raw), availabilityKnown: true }
            : { windows: codexQuotaWindows(raw), availabilityKnown: true };
        const { windows, availabilityKnown } = parsed;
        // AGY: an unknown shape is "無法確認", never a guess.
        if (!windows.length) throw new Error(provider === 'agy' ? '無法確認' : 'Provider 未回傳可辨識的額度視窗');
        const snapshot: ProviderQuotaSnapshot = { provider, sourceId, source: quotaSource(provider),
          requestedAt, fetchedAt: new Date(this.now()).toISOString(), stale: false, error: null, windows, availabilityKnown };
        this.cache.set(sourceId, { snapshot, until: this.now() + CACHE_TTL_MS, backoffUntil: 0 });
        return snapshot;
      } catch (error) {
        // AGY: every failure of the usage query (no process, timeout, no JSON, unknown shape) shows the same text.
        const safe = provider === 'agy' ? '無法確認' : error instanceof Error ? error.message.slice(0, 180) : 'provider 查詢失敗';
        const snapshot: ProviderQuotaSnapshot = prior?.snapshot
          ? { ...prior.snapshot, stale: true, error: safe }
          : { provider, sourceId, source: quotaSource(provider),
            requestedAt, fetchedAt: null, stale: false, error: safe, windows: [], availabilityKnown: false };
        this.cache.set(sourceId, { snapshot, until: this.now() + CACHE_TTL_MS, backoffUntil: this.now() + BACKOFF_MS });
        return snapshot;
      }
    })();
    this.flights.set(sourceId, flight);
    try { return await flight; } finally { this.flights.delete(sourceId); }
  }

  /** Without an account the provider's system source is meant. */
  get(provider: AgentProvider, account?: QuotaAccount): Promise<ProviderQuotaSnapshot> { return this.refresh(provider, account); }
  refreshNow(provider: AgentProvider, account?: QuotaAccount): Promise<ProviderQuotaSnapshot> { return this.refresh(provider, account, true); }
  getAll(): Promise<ProviderQuotaSnapshot[]> { return Promise.all([this.get('claude'), this.get('codex')]); }
}

const localTime = (value: string | null): string | null => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', dateStyle: 'medium', timeStyle: 'short' }).format(date) : null;
};

/** One quota block. `label` (the account label) adds a first line when a provider has more than one source. */
export function formatProviderQuota(snapshot: ProviderQuotaSnapshot, label?: string): string {
  const title = providerTitle(snapshot.provider);
  const lines = [...(label ? [`帳號「${label}」`] : []), `${title} 額度：${snapshot.error ? `未知（${snapshot.error}）` : ''}${snapshot.stale ? '（快取資料，查詢失敗）' : ''}`.trim()];
  if(snapshot.blocked) lines.push(`已知用量限制：${snapshot.evidence ?? 'provider 曾拒絕本次工作'}；重設 ${localTime(snapshot.recoveryAt ?? null) ?? '未知'}`);
  for (const window of snapshot.windows) lines.push(`• ${window.label}：已用 ${window.usedPercent}%${localTime(window.resetsAt) ? `，重設 ${localTime(window.resetsAt)}` : ''}`);
  if (!snapshot.availabilityKnown) lines.push('• 整體可用性：未知');
  if (!snapshot.windows.length && !snapshot.error) lines.push('• 額度視窗：未知');
  lines.push(`來源：${snapshot.source}；查詢時間：${localTime(snapshot.fetchedAt) ?? '未知'}`);
  return lines.join('\n');
}
