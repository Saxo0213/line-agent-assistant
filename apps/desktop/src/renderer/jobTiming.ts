/** The copy lookup, limited to the three duration keys. */
export interface DurationText {
  (key: 'jobDurationSeconds', values: { arg0: unknown }): string;
  (key: 'jobDurationMinutesSeconds' | 'jobDurationHoursMinutes', values: { arg0: unknown; arg1: unknown }): string;
}

const pad2 = (value: number): string => String(value).padStart(2, '0');

/**
 * Formats the span between two ISO timestamps as a short duration.
 * Returns null when a timestamp is invalid or the span is negative.
 */
export function formatJobDuration(fromIso: string, toIso: string, text: DurationText): string | null {
  const milliseconds = new Date(toIso).getTime() - new Date(fromIso).getTime();
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return null;
  const totalSeconds = Math.floor(milliseconds / 1000);
  if (totalSeconds < 60) return text('jobDurationSeconds', { arg0: totalSeconds });
  if (totalSeconds < 3600) return text('jobDurationMinutesSeconds', { arg0: Math.floor(totalSeconds / 60), arg1: pad2(totalSeconds % 60) });
  return text('jobDurationHoursMinutes', { arg0: Math.floor(totalSeconds / 3600), arg1: pad2(Math.floor((totalSeconds % 3600) / 60)) });
}
