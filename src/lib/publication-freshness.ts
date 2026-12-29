// Ranking snapshots have second precision in SQLite. Keep the standalone
// offline fallback (static/offline.js) in sync with this calculation.
export const PUBLICATION_CLOCK_SKEW_MS = 5 * 60_000;

export function scoreWithFreshness(
  base: number,
  article: { published_at?: number | null; fetched_at?: number | null },
  referenceTimeMs: number,
): number {
  const now = Math.floor(referenceTimeMs / 1000) * 1000;
  const published = article.published_at;
  const dated =
    typeof published === 'number' &&
    Number.isFinite(published) &&
    published <= now + PUBLICATION_CLOCK_SKEW_MS;
  // Fetch time tells us how long the item has been sitting in the library.
  // It can't tell us whether a newly imported archive contains recent news.
  const timestamp = dated ? published : article.fetched_at;
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return base;
  const days = Math.max(0, (now - timestamp) / 86_400_000);
  const bonus = !dated ? 0 : days <= 1 ? 8 : days <= 3 ? 4 : days <= 7 ? 2 : 0;
  return base + bonus - Math.min(10, days / 45);
}
