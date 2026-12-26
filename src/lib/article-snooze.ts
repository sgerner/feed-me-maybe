export type ArticleSnoozePresetId =
  'later_today' | 'tomorrow' | 'this_weekend' | 'next_week';

export type ArticleSnoozePreset = {
  id: ArticleSnoozePresetId;
  label: string;
  shortLabel: string;
  resolveTimestamp: (now?: number) => number;
};

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function localTimeOnOffsetDay(
  now: number,
  dayOffset: number,
  hours: number,
  minutes = 0,
): number {
  const target = new Date(now);
  target.setHours(0, 0, 0, 0);
  target.setDate(target.getDate() + dayOffset);
  target.setHours(hours, minutes, 0, 0);
  return target.getTime();
}

function resolveLaterToday(now = Date.now()): number {
  const evening = localTimeOnOffsetDay(now, 0, 18, 0);
  if (evening - now >= HOUR_MS) {
    return evening;
  }
  return now + 3 * HOUR_MS;
}

function resolveTomorrow(now = Date.now()): number {
  const tomorrowMorning = localTimeOnOffsetDay(now, 1, 9, 0);
  return tomorrowMorning > now ? tomorrowMorning : now + DAY_MS;
}

function resolveThisWeekend(now = Date.now()): number {
  const current = new Date(now);
  const day = current.getDay(); // 0 = Sun, 6 = Sat
  let target: number;
  if (day === 6) {
    const todayMorning = localTimeOnOffsetDay(now, 0, 9, 0);
    target =
      todayMorning > now ? todayMorning : localTimeOnOffsetDay(now, 1, 9, 0);
  } else if (day === 0) {
    target = localTimeOnOffsetDay(now, 6, 9, 0);
  } else {
    const daysUntilSaturday = 6 - day;
    target = localTimeOnOffsetDay(now, daysUntilSaturday, 9, 0);
  }
  return target > now ? target : now + DAY_MS;
}

function resolveNextWeek(now = Date.now()): number {
  const current = new Date(now);
  const day = current.getDay(); // 0 = Sun, 1 = Mon
  const daysUntilMonday = (8 - day) % 7 || 7;
  const target = localTimeOnOffsetDay(now, daysUntilMonday, 9, 0);
  return target > now ? target : now + 7 * DAY_MS;
}

export const ARTICLE_SNOOZE_PRESETS: readonly ArticleSnoozePreset[] = [
  {
    id: 'later_today',
    label: 'Later today',
    shortLabel: 'Later',
    resolveTimestamp: resolveLaterToday,
  },
  {
    id: 'tomorrow',
    label: 'Tomorrow',
    shortLabel: 'Tomorrow',
    resolveTimestamp: resolveTomorrow,
  },
  {
    id: 'this_weekend',
    label: 'This weekend',
    shortLabel: 'Weekend',
    resolveTimestamp: resolveThisWeekend,
  },
  {
    id: 'next_week',
    label: 'Next week',
    shortLabel: 'Next week',
    resolveTimestamp: resolveNextWeek,
  },
] as const;

export function getArticleSnoozePresetLabel(
  preset: ArticleSnoozePreset,
  now = Date.now(),
): string {
  const target = new Date(preset.resolveTimestamp(now));
  const current = new Date(now);
  const crossesIntoTomorrow =
    target.getFullYear() !== current.getFullYear() ||
    target.getMonth() !== current.getMonth() ||
    target.getDate() !== current.getDate();

  if (preset.id === 'later_today' && crossesIntoTomorrow) {
    return 'In 3 hours';
  }
  if (preset.id === 'this_weekend' && current.getDay() === 0) {
    return 'Next Saturday';
  }
  return preset.label;
}

export function isArticleSnoozed(
  snoozedUntil: number | null | undefined,
  now = Date.now(),
): boolean {
  return (
    typeof snoozedUntil === 'number' &&
    Number.isFinite(snoozedUntil) &&
    snoozedUntil > now
  );
}

export function isValidArticleSnoozeTimestamp(
  value: unknown,
  now = Date.now(),
): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isSafeInteger(value) &&
    Number.isFinite(new Date(value).getTime()) &&
    value > now
  );
}

export function formatArticleSnoozedUntil(
  snoozedUntil: number,
  now = Date.now(),
): string {
  const target = new Date(snoozedUntil);
  const current = new Date(now);
  const sameYear = target.getFullYear() === current.getFullYear();
  const sameDay =
    sameYear &&
    target.getMonth() === current.getMonth() &&
    target.getDate() === current.getDate();

  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const isTomorrow =
    target.getFullYear() === tomorrow.getFullYear() &&
    target.getMonth() === tomorrow.getMonth() &&
    target.getDate() === tomorrow.getDate();

  const timeStr = new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  }).format(target);

  if (sameDay) {
    return `Today, ${timeStr}`;
  }
  if (isTomorrow) {
    return `Tomorrow, ${timeStr}`;
  }

  const dateStr = new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  }).format(target);
  return `${dateStr}, ${timeStr}`;
}
