import { describe, expect, it } from 'vitest';
import { desktopTextFor } from './desktop-i18n.js';
import { formatJobDuration, type DurationText } from './jobTiming.js';

const base = '2026-10-16T00:00:00.000Z';
const after = (seconds: number) => new Date(Date.parse(base) + seconds * 1000).toISOString();
const zh: DurationText = (key: string, values: Record<string, unknown>) => (desktopTextFor as (...all: unknown[]) => string)('zh-TW', key, values);

describe('formatJobDuration', () => {
  it('uses seconds, minutes and hours, and hides invalid spans', () => {
    expect(formatJobDuration(base, after(12), zh)).toBe('12 秒');
    expect(formatJobDuration(base, after(185), zh)).toBe('3 分 05 秒');
    expect(formatJobDuration(base, after(3720), zh)).toBe('1 小時 02 分');
    expect(formatJobDuration(after(5), base, zh)).toBeNull();
    expect(formatJobDuration(base, 'not-a-date', zh)).toBeNull();
  });
});
