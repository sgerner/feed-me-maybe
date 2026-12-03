import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import type { OfflineArticle } from '#lib/offline/types.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  encodeArticleCursor,
  savedOrderByClause,
  savedTimestampExpression,
} from '#lib/server/ranking.ts';
import { getServerStateRevision } from '#lib/server/state-revision.ts';

type SavedRowWithCursor = OfflineArticle & {
  _cursor_ts: number;
};

export const load: PageServerLoad = async ({ locals, url, depends }) => {
  if (!locals.sessionId) throw error(401, 'Unauthorized');
  depends?.('app:reader-counts');
  const db = getDb();
  const page = Math.max(
    1,
    parseInt(url.searchParams.get('page') || '1', 10) || 1,
  );
  const limit = 25;
  const offset = (page - 1) * limit;
  const snapshotAt = Date.now();
  const snapshotRevision = getServerStateRevision(db);
  const whereClause = `a.saved = 1 AND ${savedTimestampExpression('a')} <= ?`;

  const totalResult = db
    .prepare(
      `SELECT COUNT(*) AS count FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE ${whereClause}`,
    )
    .get(snapshotAt) as { count: number };

  const initialRows = db
    .prepare(
      `
    SELECT a.id, a.feed_id, a.title, a.url, a.external_url, a.comments_url, a.summary, a.image_url, a.published_at, a.fetched_at, a.saved, a.read, a.hidden, a.thumbs_up, a.thumbs_down,
           ${savedTimestampExpression('a')} AS _cursor_ts,
           f.title as feed_title, f.open_mode as feed_open_mode
    FROM articles a JOIN feeds f ON f.id = a.feed_id
    WHERE ${whereClause}
    ORDER BY ${savedOrderByClause('a')}
    LIMIT ? OFFSET ?
  `,
    )
    .all(snapshotAt, limit + 1, offset) as SavedRowWithCursor[];

  const initialHasMore = initialRows.length > limit;
  const pageRows = initialRows.slice(0, limit);
  const lastRow = pageRows.at(-1);
  const nextCursor =
    initialHasMore && lastRow
      ? encodeArticleCursor({
          sort: 'newest',
          snapshotAt,
          timestamp: Number(lastRow._cursor_ts ?? 0),
          id: String(lastRow.id),
        })
      : null;
  const articles = pageRows.map(({ _cursor_ts, ...article }) => {
    void _cursor_ts;
    return article as OfflineArticle;
  });
  const totalArticles = totalResult.count;
  const totalPages = Math.max(1, Math.ceil(totalArticles / limit));

  return {
    articles,
    page,
    totalPages,
    totalArticles,
    initialHasMore,
    nextCursor,
    snapshotAt,
    snapshotRevision,
  };
};
