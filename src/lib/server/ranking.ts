import type Database from 'better-sqlite3';

/**
 * Ranking expressions shared by the reading list, inbox, feed view, and API.
 *
 * A zero combined score is the legacy representation for "AI has not
 * produced a score yet". Treating it as a real score made healthy heuristic
 * articles disappear below every analyzed article. Freshness and a capped
 * per-feed penalty keep the list useful without allowing one prolific feed to
 * occupy the entire first page.
 */
export function effectiveScoreExpression(alias = 'a'): string {
  return `COALESCE(NULLIF(${alias}.combined_score, 0), ${alias}.heuristic_score, 0)`;
}

function nowMillisExpression(nowMs?: number): string {
  return nowMs !== undefined && Number.isFinite(nowMs)
    ? String(Math.trunc(nowMs))
    : "strftime('%s', 'now') * 1000";
}

function articleAgeDaysExpression(alias = 'a', nowMs?: number): string {
  const nowExpr = nowMillisExpression(nowMs);
  return `(MAX(0.0, (${nowExpr} - COALESCE(${alias}.published_at, ${alias}.fetched_at)) / 86400000.0))`;
}

export function rankingScoreExpression(alias = 'a', nowMs?: number): string {
  const nowExpr = nowMillisExpression(nowMs);
  const effective = effectiveScoreExpression(alias);
  const ageDays = articleAgeDaysExpression(alias, nowMs);
  const recentBoost = `CASE
    WHEN ${alias}.published_at IS NULL THEN 0
    WHEN ${alias}.published_at >= ${nowExpr} - 86400000 THEN 8
    WHEN ${alias}.published_at >= ${nowExpr} - 259200000 THEN 4
    WHEN ${alias}.published_at >= ${nowExpr} - 604800000 THEN 2
    ELSE 0
  END`;
  const agePenalty = `MIN(${ageDays} / 45.0, 10.0)`;
  return `(${effective} + ${recentBoost} - ${agePenalty})`;
}

export type ArticleSort = 'ranked' | 'newest' | 'oldest';

export function parseArticleSort(
  value: string | null | undefined,
): ArticleSort {
  if (value === 'newest' || value === 'latest') return 'newest';
  if (value === 'oldest') return 'oldest';
  return 'ranked';
}

const ARTICLE_COLUMNS = `
  a.id, a.feed_id, a.url, a.external_url, a.comments_url, a.title, a.author, a.summary, a.image_url, a.categories,
  a.published_at, a.fetched_at, a.read, a.saved, a.hidden, a.thumbs_up, a.boosted, a.thumbs_down, a.rejected,
  a.heuristic_score, a.combined_score,
  f.title as feed_title, f.category as feed_category, f.url as feed_url, f.open_mode as feed_open_mode
`;

/**
 * Keep the window query narrow. Article display fields are joined only after
 * the page IDs have been ranked and selected, reducing the temporary rows
 * SQLite sorts while preserving the existing ranking order. Read and
 * unread articles get separate diversity ranks within each feed.
 */
function buildGlobalArticleRankingQuery(
  whereClause: string,
  sort: ArticleSort = 'ranked',
): string {
  if (sort === 'newest' || sort === 'oldest') {
    const dir = sort === 'oldest' ? 'ASC' : 'DESC';
    return `
      WITH page AS (
        SELECT a.id, a.published_at, a.fetched_at
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE ${whereClause}
        ORDER BY COALESCE(a.published_at, a.fetched_at) ${dir},
                 a.id ${dir}
        LIMIT ? OFFSET ?
      )
      SELECT ${ARTICLE_COLUMNS}
      FROM page p
      JOIN articles a ON a.id = p.id
      JOIN feeds f ON f.id = a.feed_id
      ORDER BY COALESCE(p.published_at, p.fetched_at) ${dir},
               p.id ${dir}
    `;
  }

  const score = rankingScoreExpression('a');
  return `
    WITH ranked_article_ids AS (
      SELECT a.id, a.feed_id, a.published_at, a.fetched_at,
             ${score} AS rank_score,
             ROW_NUMBER() OVER (
               PARTITION BY a.feed_id, a.read
               ORDER BY ${score} DESC,
                        COALESCE(a.published_at, a.fetched_at) DESC,
                        a.id DESC
             ) AS feed_rank
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE ${whereClause}
    ),
    page AS (
      SELECT id, feed_id, published_at, fetched_at, rank_score, feed_rank
      FROM ranked_article_ids
      ORDER BY rank_score - MIN((feed_rank - 1) * 2.5, 15) DESC,
               COALESCE(published_at, fetched_at) DESC,
               id DESC
      LIMIT ? OFFSET ?
    )
    SELECT ${ARTICLE_COLUMNS}
    FROM page p
    JOIN articles a ON a.id = p.id
    JOIN feeds f ON f.id = a.feed_id
    ORDER BY p.rank_score - MIN((p.feed_rank - 1) * 2.5, 15) DESC,
             COALESCE(p.published_at, p.fetched_at) DESC,
             p.id DESC
  `;
}

/**
 * Read a page from the globally ranked article list, projecting only rank
 * inputs into the window and fetching display fields for selected rows.
 */
export function queryGlobalArticleRanking(
  db: Database.Database,
  whereClause: string,
  whereParams: unknown[],
  limit: number,
  offset = 0,
  sort: ArticleSort = 'ranked',
): unknown[] {
  return db
    .prepare(buildGlobalArticleRankingQuery(whereClause, sort))
    .all(...whereParams, limit, offset);
}

/**
 * Read selected article IDs in their position within the full global ranking.
 * The ID filter is deliberately applied after per-feed ranks are calculated,
 * so a small live-update batch keeps the same ordering as the complete list.
 */
export function queryGlobalArticleRankingByIds(
  db: Database.Database,
  whereClause: string,
  whereParams: unknown[],
  articleIds: string[],
  sort: ArticleSort = 'ranked',
): unknown[] {
  if (articleIds.length === 0) return [];

  const idPlaceholders = articleIds.map(() => '?').join(', ');
  if (sort === 'newest' || sort === 'oldest') {
    const dir = sort === 'oldest' ? 'ASC' : 'DESC';
    const query = `
      SELECT ${ARTICLE_COLUMNS}
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE (${whereClause}) AND a.id IN (${idPlaceholders})
      ORDER BY COALESCE(a.published_at, a.fetched_at) ${dir},
               a.id ${dir}
    `;
    return db.prepare(query).all(...whereParams, ...articleIds);
  }

  const score = rankingScoreExpression('a');
  const query = `
    WITH ranked_article_ids AS (
      SELECT a.id, a.feed_id, a.published_at, a.fetched_at,
             ${score} AS rank_score,
             ROW_NUMBER() OVER (
               PARTITION BY a.feed_id, a.read
               ORDER BY ${score} DESC,
                        COALESCE(a.published_at, a.fetched_at) DESC,
                        a.id DESC
             ) AS feed_rank
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE ${whereClause}
    )
    SELECT ${ARTICLE_COLUMNS}
    FROM ranked_article_ids p
    JOIN articles a ON a.id = p.id
    JOIN feeds f ON f.id = a.feed_id
    WHERE p.id IN (${idPlaceholders})
    ORDER BY p.rank_score - MIN((p.feed_rank - 1) * 2.5, 15) DESC,
             COALESCE(p.published_at, p.fetched_at) DESC,
             p.id DESC
  `;

  return db.prepare(query).all(...whereParams, ...articleIds);
}

export const rankingOrderExpression = rankingScoreExpression;
