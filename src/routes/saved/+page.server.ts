import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import type { OfflineArticle } from '#lib/offline/types.ts';
import { getDb } from '#lib/server/db/index.ts';
import { getPureHideOnOpenArticleIds } from '#lib/server/history.ts';

export const load: PageServerLoad = async ({ locals, url }) => {
  if (!locals.sessionId) throw error(401, 'Unauthorized');
  const db = getDb();
  const page = Math.max(
    1,
    parseInt(url.searchParams.get('page') || '1', 10) || 1,
  );
  const limit = 25;
  const offset = (page - 1) * limit;
  const snapshotAt = Date.now();
  const whereClause =
    'a.saved = 1 AND COALESCE(a.saved_at, a.updated_at, a.fetched_at) <= ?';

  const totalResult = db
    .prepare(
      `SELECT COUNT(*) AS count FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE ${whereClause}`,
    )
    .get(snapshotAt) as { count: number };

  const initialRows = db
    .prepare(
      `
    SELECT a.id, a.feed_id, a.title, a.author, a.url, a.external_url, a.comments_url,
           a.summary, a.image_url, a.categories, a.published_at, a.fetched_at,
           a.saved, a.read, a.read_at, a.hidden, a.thumbs_up, a.thumbs_down, a.rejected,
           a.heuristic_score, a.combined_score, a.cleared_at,
           f.title as feed_title, f.url as feed_url, f.site_url as feed_site_url,
           f.category as feed_category, f.open_mode as feed_open_mode,
           f.enabled as feed_enabled
    FROM articles a JOIN feeds f ON f.id = a.feed_id
    WHERE ${whereClause}
    ORDER BY COALESCE(a.saved_at, a.updated_at, a.fetched_at) DESC, a.id DESC
    LIMIT ? OFFSET ?
  `,
    )
    .all(snapshotAt, limit + 1, offset) as OfflineArticle[];

  const pageRows = initialRows.slice(0, limit);
  const hideOnOpenCandidates = pageRows
    .filter(
      (article) =>
        Boolean(article.read) &&
        Boolean(article.hidden) &&
        !article.rejected &&
        !article.thumbs_down,
    )
    .map((article) => article.id);
  const pureHideOnOpenIds =
    hideOnOpenCandidates.length > 0
      ? getPureHideOnOpenArticleIds(hideOnOpenCandidates)
      : new Set<string>();
  const articles = pageRows.map((article) =>
    article.hidden
      ? {
          ...article,
          hide_on_open: pureHideOnOpenIds.has(article.id),
        }
      : article,
  );
  const totalArticles = totalResult.count;
  const totalPages = Math.max(1, Math.ceil(totalArticles / limit));

  return {
    articles,
    page,
    totalPages,
    totalArticles,
    initialHasMore: initialRows.length > limit,
    snapshotAt,
  };
};
