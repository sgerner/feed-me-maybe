import type Database from 'better-sqlite3';
import {
  parseArticleSort,
  type ArticleSort,
} from '#lib/constants/article-sort.ts';

export { parseArticleSort, type ArticleSort };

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

function articleAgeDaysExpression(alias = 'a'): string {
  return `(MAX(0.0, (strftime('%s', 'now') * 1000 - COALESCE(${alias}.published_at, ${alias}.fetched_at)) / 86400000.0))`;
}

export function rankingScoreExpression(alias = 'a'): string {
  const effective = effectiveScoreExpression(alias);
  const ageDays = articleAgeDaysExpression(alias);
  const recentBoost = `CASE
    WHEN ${alias}.published_at IS NULL THEN 0
    WHEN ${alias}.published_at >= strftime('%s', 'now') * 1000 - 86400000 THEN 8
    WHEN ${alias}.published_at >= strftime('%s', 'now') * 1000 - 259200000 THEN 4
    WHEN ${alias}.published_at >= strftime('%s', 'now') * 1000 - 604800000 THEN 2
    ELSE 0
  END`;
  const agePenalty = `MIN(${ageDays} / 45.0, 10.0)`;
  return `(${effective} + ${recentBoost} - ${agePenalty})`;
}

export function chronologicalOrderByClause(
  sort: 'newest' | 'oldest',
  alias = 'a',
): string {
  const dir = sort === 'oldest' ? 'ASC' : 'DESC';
  const prefix = alias ? `${alias}.` : '';
  return `COALESCE(${prefix}published_at, ${prefix}fetched_at) ${dir}, ${prefix}id ${dir}`;
}

export function diversifiedScoreExpression(alias?: string): string {
  const prefix = alias ? `${alias}.` : '';
  return `(${prefix}rank_score - MIN((${prefix}feed_rank - 1) * 2.5, 15))`;
}

export function diversifiedOrderByClause(alias?: string): string {
  return `${diversifiedScoreExpression(alias)} DESC, ${chronologicalOrderByClause('newest', alias ?? '')}`;
}

export function buildFeedDiversityCte(
  whereClause: string,
  options: {
    cteName?: string;
    partitionBy?: string;
  } = {},
): string {
  const cteName = options.cteName ?? 'ranked_article_ids';
  const partitionBy = options.partitionBy ?? 'a.feed_id, a.read';
  const score = rankingScoreExpression('a');
  return `${cteName} AS (
      SELECT a.id, a.feed_id, a.published_at, a.fetched_at,
             ${score} AS rank_score,
             ROW_NUMBER() OVER (
               PARTITION BY ${partitionBy}
               ORDER BY ${score} DESC,
                        ${chronologicalOrderByClause('newest', 'a')}
             ) AS feed_rank
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE ${whereClause}
    )`;
}

export type GlobalStreamFilterOptions = {
  category?: string | null;
  unreadOnly?: boolean;
  includeArticleId?: string;
  feedId?: string | null;
  snapshotAt?: number;
  excludeIds?: string[];
};

export function buildGlobalStreamFilter(
  options: GlobalStreamFilterOptions = {},
): { whereClause: string; params: Array<string | number> } {
  const parts: string[] = [];
  const params: Array<string | number> = [];

  if (!options.feedId) {
    parts.push('f.enabled = 1');
  }
  parts.push('a.hidden = 0', 'a.thumbs_down = 0');

  if (options.category) {
    parts.push('TRIM(f.category) = ?');
    params.push(options.category);
  }

  if (options.unreadOnly) {
    if (options.includeArticleId) {
      parts.push('(a.read = 0 OR a.id = ?)');
      params.push(options.includeArticleId);
    } else {
      parts.push('a.read = 0');
    }
  }

  if (options.feedId) {
    parts.push('a.feed_id = ?');
    params.push(options.feedId);
  }

  if (
    options.snapshotAt !== undefined &&
    Number.isSafeInteger(options.snapshotAt)
  ) {
    parts.push('a.fetched_at <= ?');
    params.push(options.snapshotAt);
  }

  if (options.excludeIds && options.excludeIds.length > 0) {
    parts.push(`a.id NOT IN (${options.excludeIds.map(() => '?').join(', ')})`);
    params.push(...options.excludeIds);
  }

  return {
    whereClause: parts.join(' AND '),
    params,
  };
}

const ARTICLE_COLUMNS = `
  a.id, a.feed_id, a.url, a.title, a.author, a.summary, a.image_url, a.categories,
  a.published_at, a.fetched_at, a.read, a.saved, a.hidden, a.thumbs_up, a.thumbs_down,
  a.heuristic_score, a.combined_score,
  f.title as feed_title, f.url as feed_url, f.open_mode as feed_open_mode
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
    return `
      WITH page AS (
        SELECT a.id, a.published_at, a.fetched_at
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        WHERE ${whereClause}
        ORDER BY ${chronologicalOrderByClause(sort, 'a')}
        LIMIT ? OFFSET ?
      )
      SELECT ${ARTICLE_COLUMNS}
      FROM page p
      JOIN articles a ON a.id = p.id
      JOIN feeds f ON f.id = a.feed_id
      ORDER BY ${chronologicalOrderByClause(sort, 'p')}
    `;
  }

  return `
    WITH ${buildFeedDiversityCte(whereClause)},
    page AS (
      SELECT id, feed_id, published_at, fetched_at, rank_score, feed_rank
      FROM ranked_article_ids
      ORDER BY ${diversifiedOrderByClause()}
      LIMIT ? OFFSET ?
    )
    SELECT ${ARTICLE_COLUMNS}
    FROM page p
    JOIN articles a ON a.id = p.id
    JOIN feeds f ON f.id = a.feed_id
    ORDER BY ${diversifiedOrderByClause('p')}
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
    const query = `
      SELECT ${ARTICLE_COLUMNS}
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE (${whereClause}) AND a.id IN (${idPlaceholders})
      ORDER BY ${chronologicalOrderByClause(sort, 'a')}
    `;
    return db.prepare(query).all(...whereParams, ...articleIds);
  }

  const query = `
    WITH ${buildFeedDiversityCte(whereClause)}
    SELECT ${ARTICLE_COLUMNS}
    FROM ranked_article_ids p
    JOIN articles a ON a.id = p.id
    JOIN feeds f ON f.id = a.feed_id
    WHERE p.id IN (${idPlaceholders})
    ORDER BY ${diversifiedOrderByClause('p')}
  `;

  return db.prepare(query).all(...whereParams, ...articleIds);
}

export const rankingOrderExpression = rankingScoreExpression;
