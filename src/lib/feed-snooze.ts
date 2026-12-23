export type FeedSnoozePreset = {
  id: '1d' | '1w' | '1m';
  label: string;
  shortLabel: string;
  durationMs: number;
};

export const FEED_SNOOZE_PRESETS: readonly FeedSnoozePreset[] = [
  {
    id: '1d',
    label: '1 day',
    shortLabel: '1d',
    durationMs: 24 * 60 * 60 * 1000,
  },
  {
    id: '1w',
    label: '1 week',
    shortLabel: '1w',
    durationMs: 7 * 24 * 60 * 60 * 1000,
  },
  {
    id: '1m',
    label: '1 month',
    shortLabel: '1m',
    durationMs: 30 * 24 * 60 * 60 * 1000,
  },
] as const;

export function isFeedSnoozed(
  snoozedUntil: number | null | undefined,
  now = Date.now(),
): boolean {
  return (
    typeof snoozedUntil === 'number' &&
    Number.isFinite(snoozedUntil) &&
    snoozedUntil > now
  );
}

export function formatSnoozedUntil(
  snoozedUntil: number,
  now = Date.now(),
): string {
  const target = new Date(snoozedUntil);
  const current = new Date(now);
  const sameYear = target.getFullYear() === current.getFullYear();
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  }).format(target);
}
