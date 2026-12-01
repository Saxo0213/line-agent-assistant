/** The usage record of the Jev judge, kept in app_settings key jev_usage. It has counters only: no message text, no key. */
export interface JevUsageRecord {
  /** Asia/Taipei day, YYYY-MM-DD. */
  day: string;
  dayCalls: number;
  dayInputTokens: number;
  /** Asia/Taipei month, YYYY-MM. */
  month: string;
  monthCalls: number;
  monthInputTokens: number;
  /** The unavailable code of the last failure. Null after a successful call. */
  lastCode: string | null;
  lastAt: string | null;
}

/** The usage values that the settings card shows (today and this month). */
export type JevUsageView = Pick<JevUsageRecord, 'dayCalls' | 'dayInputTokens' | 'monthCalls' | 'monthInputTokens' | 'lastCode' | 'lastAt'>;

export interface JevUsageStore {
  getJevUsage(): Promise<unknown>;
  setJevUsage(record: unknown): Promise<void>;
}

export const taipeiDay = (date: Date): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);

const count = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
const text = (value: unknown, max: number): string | null => typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;

/** The stored record, moved to the day and month of `now`. A counter of an older day or month is zero. A malformed record is empty. */
export function normalizeJevUsage(raw: unknown, now: Date): JevUsageRecord {
  const day = taipeiDay(now);
  const month = day.slice(0, 7);
  const stored = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const sameDay = stored['day'] === day;
  const sameMonth = stored['month'] === month;
  return {
    day, dayCalls: sameDay ? count(stored['dayCalls']) : 0, dayInputTokens: sameDay ? count(stored['dayInputTokens']) : 0,
    month, monthCalls: sameMonth ? count(stored['monthCalls']) : 0, monthInputTokens: sameMonth ? count(stored['monthInputTokens']) : 0,
    lastCode: text(stored['lastCode'], 128), lastAt: text(stored['lastAt'], 64),
  };
}

const view = (record: JevUsageRecord): JevUsageView => ({ dayCalls: record.dayCalls, dayInputTokens: record.dayInputTokens,
  monthCalls: record.monthCalls, monthInputTokens: record.monthInputTokens, lastCode: record.lastCode, lastAt: record.lastAt });

/**
 * Reads and updates the usage record. Writes run one after another (one promise chain), so two calls do not lose a count.
 * A failed read or write never throws: the judge decision does not change.
 */
export class JevUsageTracker {
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly store: JevUsageStore, private readonly clock: () => Date = () => new Date()) {}

  /** The values of today and this month, after all earlier writes. Zero values when the read fails. */
  async snapshot(): Promise<JevUsageView> {
    await this.chain;
    try { return view(normalizeJevUsage(await this.store.getJevUsage(), this.clock())); }
    catch { return view(normalizeJevUsage(null, this.clock())); }
  }

  /** One call got an answer: add 1 call and the input tokens (0 when the answer has no number). The last failure code is cleared. */
  recordCall(inputTokens: number): Promise<void> {
    const tokens = count(inputTokens);
    return this.update((record) => ({ ...record, dayCalls: record.dayCalls + 1, dayInputTokens: record.dayInputTokens + tokens,
      monthCalls: record.monthCalls + 1, monthInputTokens: record.monthInputTokens + tokens, lastCode: null, lastAt: null }));
  }

  /** A call failed. The counters stay; the code and the time are kept for the card. */
  recordFailure(code: string): Promise<void> {
    const now = this.clock();
    return this.update((record) => ({ ...record, lastCode: code.slice(0, 128), lastAt: now.toISOString() }));
  }

  private update(change: (record: JevUsageRecord) => JevUsageRecord): Promise<void> {
    this.chain = this.chain.then(async () => {
      try {
        const current = normalizeJevUsage(await this.store.getJevUsage(), this.clock());
        await this.store.setJevUsage(change(current));
      } catch { /* A usage write is best effort. */ }
    });
    return this.chain;
  }
}
