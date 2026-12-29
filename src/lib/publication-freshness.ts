// Ranking snapshots have second precision in SQLite. Keep the standalone
// offline fallback (static/offline.js) in sync with this calculation.
export const PUBLICATION_CLOCK_SKEW_MS = 5 * 60_000;

function publicationBonus(published: number | null | undefined, now: number) {
  if (
    typeof published !== 'number' ||
    !Number.isFinite(published) ||
    published > now + PUBLICATION_CLOCK_SKEW_MS
  )
    return null;
  const days = (now - published) / 86_400_000;
  return days <= 1 ? 8 : days <= 3 ? 4 : days <= 7 ? 2 : 0;
}

export function publicationFreshness(
  published: number | null,
  referenceTimeMs: number,
) {
  const bonus = publicationBonus(
    published,
    Math.floor(referenceTimeMs / 1000) * 1000,
  );
  if (bonus === null) return 'undated';
  if (bonus === 8) return 'new';
  return bonus > 0 ? 'recent' : 'older';
}

export function scoreWithFreshness(
  base: number,
  article: { published_at?: number | null; fetched_at?: number | null },
  referenceTimeMs: number,
): number {
  const now = Math.floor(referenceTimeMs / 1000) * 1000;
  const published = article.published_at;
  const bonus = publicationBonus(published, now);
  // Fetch time tells us how long the item has been sitting in the library.
  // It can't tell us whether a newly imported archive contains recent news.
  const timestamp = bonus === null ? article.fetched_at : published;
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return base;
  const days = Math.max(0, (now - timestamp) / 86_400_000);
  return base + (bonus ?? 0) - Math.min(10, days / 45);
}
