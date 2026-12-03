import type Database from 'better-sqlite3';
import {
  extractStandaloneNegation,
  getPositiveCategoryFilters,
  getPositiveFeedFilters,
  hasPositiveFts,
  MAX_SEARCH_LENGTH,
  normalizeFtsSearchQuery,
  parseDate,
  parseSearchQuery,
  resolveSearchSort,
  SearchQueryError,
  type NormalizedFtsSearchQuery,
  type ParsedSearchQuery,
  type SearchFilters,
  type SearchSort,
} from '#lib/search-query.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  buildPureHideOnOpenWhereClause,
  readOrderExpression,
} from '#lib/server/history.ts';
import {
  effectiveScoreExpression,
  rankingScoreExpression,
} from '#lib/server/ranking.ts';

export {
  MAX_SEARCH_LENGTH,
  normalizeFtsSearchQuery,
  parseDate,
  parseSearchQuery,
  resolveSearchSort,
  SearchQueryError,
  type NormalizedFtsSearchQuery,
  type ParsedSearchQuery,
  type SearchFilters,
  type SearchSort,
};

export const DEFAULT_SEARCH_LIMIT = 25;
export const MAX_SEARCH_LIMIT = 100;

export type SearchArticle = {
  id: string;
  feedId: string;
  url: string;
  externalUrl: string | null;
  commentsUrl: string | null;
  title: string;
  author: string | null;
  summary: string | null;
  imageUrl: string | null;
  categories: string | null;
  publishedAt: number | null;
  fetchedAt: number;
  read: number;
  saved: number;
  hidden: number;
  hideOnOpen: number;
  thumbsUp: number;
  thumbsDown: number;
  rejected: number;
  readAt: number | null;
  savedAt: number | null;
  hiddenAt: number | null;
  rejectedAt: number | null;
  stateVersion: number;
  heuristicScore: number | null;
  combinedScore: number | null;
  feedTitle: string | null;
  feedUrl: string | null;
  feedCategory: string | null;
  feedOpenMode: string | null;
  relevance: number | null;
  titleHighlight: string | null;
  authorHighlight: string | null;
  summaryHighlight: string | null;
  contentHighlight: string | null;
  feedTitleHighlight: string | null;
  categoryHighlight: string | null;
};

export type SearchResponse = {
  query: string;
  parsed: ParsedSearchQuery;
  sort: SearchSort;
  limit: number;
  total: number;
  articles: SearchArticle[];
  nextCursor: string | null;
};

type SearchCursor = {
  sort: SearchSort;
  rank?: number;
  timestamp: number;
  id: string;
  snapshotAt?: number;
};

function encodeCursor(cursor: SearchCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

function decodeCursor(value: string, sort: SearchSort): SearchCursor {
  try {
    const cursor = JSON.parse(
      Buffer.from(value, 'base64url').toString('utf8'),
    ) as SearchCursor;
    if (
      cursor.sort !== sort ||
      typeof cursor.id !== 'string' ||
      !cursor.id ||
      !Number.isFinite(cursor.timestamp) ||
      (sort === 'relevance' &&
        (!Number.isFinite(cursor.rank) ||
          !Number.isFinite(cursor.snapshotAt))) ||
      (cursor.snapshotAt !== undefined && !Number.isFinite(cursor.snapshotAt))
    ) {
      throw new Error('invalid');
    }
    return cursor;
  } catch {
    throw new SearchQueryError('Invalid search cursor');
  }
}

function publicationDateExpression(): string {
  return 'COALESCE(a.published_at, a.fetched_at)';
}

function sortDateExpression(parsed: ParsedSearchQuery): string {
  if (parsed.filters.read && !parsed.filters.unread) {
    return readOrderExpression('a');
  }
  return publicationDateExpression();
}

// Column 0 is UNINDEXED article_id; columns 1..6 are title, author, summary,
// content, feed_title, and category.
const WEIGHTED_BM25_EXPRESSION =
  'bm25(article_search, 0.0, 8.0, 2.0, 3.0, 1.5, 0.35, 0.25)';

function hybridRelevanceExpression(alias = 'a'): string {
  const rawLexical = `MAX(0.0, -(${WEIGHTED_BM25_EXPRESSION}))`;
  const normalizedLexical = `((${rawLexical}) / ((${rawLexical}) + 1.5))`;
  const boundedEffective = `MIN(100.0, MAX(0.0, ${effectiveScoreExpression(alias)}))`;
  return `(60.0 * ${normalizedLexical} + 0.4 * ${boundedEffective})`;
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function feedPredicateSql(): string {
  return "(LOWER(TRIM(f.id)) = LOWER(TRIM(?)) OR LOWER(TRIM(COALESCE(f.title, ''))) = LOWER(TRIM(?)) OR LOWER(TRIM(f.url)) = LOWER(TRIM(?)) OR LOWER(TRIM(COALESCE(f.site_url, ''))) = LOWER(TRIM(?)) OR LOWER(COALESCE(f.title, '')) LIKE ? ESCAPE '\\')";
}

function pushFeedPredicateParams(
  params: Array<string | number>,
  feedValue: string,
): void {
  const trimmedLower = feedValue.trim().toLowerCase();
  params.push(
    feedValue,
    feedValue,
    feedValue,
    feedValue,
    `%${escapeLikePattern(trimmedLower)}%`,
  );
}

function categoryPredicateSql(): string {
  return "(LOWER(TRIM(COALESCE(f.category, ''))) = LOWER(TRIM(?)) OR LOWER(COALESCE(a.categories, '')) LIKE ? ESCAPE '\\')";
}

function pushCategoryPredicateParams(
  params: Array<string | number>,
  categoryValue: string,
): void {
  const trimmedLower = categoryValue.trim().toLowerCase();
  params.push(categoryValue, `%${escapeLikePattern(trimmedLower)}%`);
}

function articleUrlHostSql(): string {
  const afterScheme =
    "CASE WHEN INSTR(LOWER(a.url), '://') > 0 THEN SUBSTR(LOWER(a.url), INSTR(LOWER(a.url), '://') + 3) ELSE LOWER(a.url) END";
  const beforeSlash = `CASE WHEN INSTR(${afterScheme}, '/') > 0 THEN SUBSTR(${afterScheme}, 1, INSTR(${afterScheme}, '/') - 1) ELSE ${afterScheme} END`;
  const beforeQuery = `CASE WHEN INSTR(${beforeSlash}, '?') > 0 THEN SUBSTR(${beforeSlash}, 1, INSTR(${beforeSlash}, '?') - 1) ELSE ${beforeSlash} END`;
  const beforeHash = `CASE WHEN INSTR(${beforeQuery}, '#') > 0 THEN SUBSTR(${beforeQuery}, 1, INSTR(${beforeQuery}, '#') - 1) ELSE ${beforeQuery} END`;
  const withoutUser = `CASE WHEN INSTR(${beforeHash}, '@') > 0 THEN SUBSTR(${beforeHash}, INSTR(${beforeHash}, '@') + 1) ELSE ${beforeHash} END`;
  return `CASE WHEN INSTR(${withoutUser}, ':') > 0 THEN SUBSTR(${withoutUser}, 1, INSTR(${withoutUser}, ':') - 1) ELSE ${withoutUser} END`;
}

const ARTICLE_URL_HOST_SQL = articleUrlHostSql();

function appendPositiveFeeds(
  conds: string[],
  params: Array<string | number>,
  feeds: readonly string[],
): void {
  if (feeds.length === 0) return;
  const sub = feeds.map(() => feedPredicateSql());
  conds.push(sub.length === 1 ? sub[0] : `(${sub.join(' OR ')})`);
  for (const feed of feeds) {
    pushFeedPredicateParams(params, feed);
  }
}

function appendExcludedFeeds(
  conds: string[],
  params: Array<string | number>,
  feeds: readonly string[] | undefined,
): void {
  if (!feeds || feeds.length === 0) return;
  for (const feed of feeds) {
    conds.push(`NOT ${feedPredicateSql()}`);
    pushFeedPredicateParams(params, feed);
  }
}

function appendPositiveCategories(
  conds: string[],
  params: Array<string | number>,
  categories: readonly string[],
): void {
  if (categories.length === 0) return;
  const sub = categories.map(() => categoryPredicateSql());
  conds.push(sub.length === 1 ? sub[0] : `(${sub.join(' OR ')})`);
  for (const cat of categories) {
    pushCategoryPredicateParams(params, cat);
  }
}

function appendExcludedCategories(
  conds: string[],
  params: Array<string | number>,
  categories: readonly string[] | undefined,
): void {
  if (!categories || categories.length === 0) return;
  for (const cat of categories) {
    conds.push(`NOT ${categoryPredicateSql()}`);
    pushCategoryPredicateParams(params, cat);
  }
}

function appendUrlAndDomainFilters(
  conds: string[],
  params: Array<string | number>,
  filters: SearchFilters,
): void {
  if (filters.url?.length) {
    for (const sub of filters.url) {
      conds.push("LOWER(a.url) LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLikePattern(sub.trim().toLowerCase())}%`);
    }
  }
  if (filters.excludeUrl?.length) {
    for (const sub of filters.excludeUrl) {
      conds.push("LOWER(a.url) NOT LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLikePattern(sub.trim().toLowerCase())}%`);
    }
  }
  if (filters.domain?.length) {
    for (const dom of filters.domain) {
      const lower = dom.trim().toLowerCase();
      conds.push(
        `(${ARTICLE_URL_HOST_SQL} = ? OR ${ARTICLE_URL_HOST_SQL} LIKE ? ESCAPE '\\')`,
      );
      params.push(lower, `%.${escapeLikePattern(lower)}`);
    }
  }
  if (filters.excludeDomain?.length) {
    for (const dom of filters.excludeDomain) {
      const lower = dom.trim().toLowerCase();
      conds.push(
        `NOT (${ARTICLE_URL_HOST_SQL} = ? OR ${ARTICLE_URL_HOST_SQL} LIKE ? ESCAPE '\\')`,
      );
      params.push(lower, `%.${escapeLikePattern(lower)}`);
    }
  }
}

type QueryParts = {
  from: string;
  where: string;
  params: Array<string | number>;
  hasPositiveFts: boolean;
};

function buildQueryParts(
  parsed: ParsedSearchQuery,
  includeUnreadArticleId?: string,
): QueryParts {
  const { filters } = parsed;
  const params: Array<string | number> = [];
  const where: string[] = ['1 = 1'];
  const standaloneNegation = parsed.text
    ? extractStandaloneNegation(parsed.text)
    : null;
  const positiveFts = hasPositiveFts(parsed);
  const positiveFeeds = getPositiveFeedFilters(filters);
  const positiveCategories = getPositiveCategoryFilters(filters);

  const from = positiveFts
    ? 'FROM articles a JOIN feeds f ON f.id = a.feed_id JOIN article_search ON article_search.article_id = a.id'
    : 'FROM articles a JOIN feeds f ON f.id = a.feed_id';

  if (positiveFts) {
    where.push('article_search MATCH ?');
    params.push(parsed.text);
  } else if (standaloneNegation) {
    where.push(
      'NOT EXISTS (SELECT 1 FROM article_search WHERE article_search.article_id = a.id AND article_search MATCH ?)',
    );
    params.push(standaloneNegation);
  }

  if (!filters.saved) {
    where.push('a.cleared_at IS NULL');
  }

  appendPositiveFeeds(where, params, positiveFeeds);
  appendExcludedFeeds(where, params, filters.excludeFeeds);
  appendPositiveCategories(where, params, positiveCategories);
  appendExcludedCategories(where, params, filters.excludeCategories);
  appendUrlAndDomainFilters(where, params, filters);

  if (filters.before !== undefined) {
    where.push(`${publicationDateExpression()} < ?`);
    params.push(filters.before);
  }
  if (filters.after !== undefined) {
    where.push(`${publicationDateExpression()} >= ?`);
    params.push(filters.after);
  }
  if (filters.unread) {
    if (includeUnreadArticleId && !filters.read) {
      where.push('(a.read = 0 OR a.id = ?)');
      params.push(includeUnreadArticleId);
    } else {
      where.push('a.read = 0');
    }
  }
  if (filters.read) where.push('a.read = 1');
  if (filters.saved) where.push('a.saved = 1');
  if (
    positiveFeeds.length === 0 &&
    !filters.saved &&
    !filters.hidden &&
    !filters.rejected
  ) {
    where.push('f.enabled = 1');
  }

  // Hidden articles are discoverable through an explicit state filter,
  // saved bookmarks remain findable under is:saved even if previously hidden,
  // and read stories hidden solely via automatic hide_on_open remain searchable
  // in default keyword and is:read queries (#193).
  if (!filters.hidden && !filters.rejected && !filters.saved) {
    where.push(
      `(a.hidden = 0 OR (a.read = 1 AND ${buildPureHideOnOpenWhereClause('a')}))`,
    );
  }
  if (filters.excludeHidden) where.push('a.hidden = 0');
  if (filters.hidden) where.push('a.hidden = 1');
  if (filters.rejected) where.push('(a.rejected = 1 OR a.thumbs_down = 1)');

  return {
    from,
    where: where.join(' AND '),
    params,
    hasPositiveFts: positiveFts,
  };
}

function limitValue(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_SEARCH_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
    throw new SearchQueryError(
      `limit must be an integer between 1 and ${MAX_SEARCH_LIMIT}`,
    );
  }
  return limit;
}

const BASE_ARTICLE_COLUMNS = `
  a.id, a.feed_id, a.url, a.external_url, a.comments_url, a.title, a.author, a.summary, a.image_url,
  a.categories, a.published_at, a.fetched_at, a.read, a.saved,
  a.hidden,
  CASE WHEN a.hidden = 1 AND ${buildPureHideOnOpenWhereClause('a')} THEN 1 ELSE 0 END AS hide_on_open,
  a.thumbs_up, a.thumbs_down, a.rejected,
  a.read_at, a.saved_at, a.hidden_at, a.rejected_at, a.state_version,
  a.heuristic_score, a.combined_score,
  f.title AS feed_title, f.url AS feed_url, f.category AS feed_category,
  f.open_mode AS feed_open_mode
`;

const HIGHLIGHT_START = '\uFDD0';
const HIGHLIGHT_END = '\uFDD1';
const HIGHLIGHT_PAIR_PATTERN = /\uFDD0([^\uFDD0\uFDD1]*)\uFDD1/g;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatHighlight(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    !value.includes(HIGHLIGHT_START) ||
    !value.includes(HIGHLIGHT_END)
  ) {
    return null;
  }
  const formatted = escapeHtml(value)
    .replace(HIGHLIGHT_PAIR_PATTERN, '<mark>$1</mark>')
    .replaceAll(HIGHLIGHT_START, '')
    .replaceAll(HIGHLIGHT_END, '');
  return formatted.includes('<mark>') ? formatted : null;
}

function toSearchArticle(row: Record<string, unknown>): SearchArticle {
  return {
    id: String(row.id),
    feedId: String(row.feed_id),
    url: String(row.url),
    externalUrl: (row.external_url as string | null) ?? null,
    commentsUrl: (row.comments_url as string | null) ?? null,
    title: String(row.title || ''),
    author: (row.author as string | null) ?? null,
    summary: (row.summary as string | null) ?? null,
    imageUrl: (row.image_url as string | null) ?? null,
    categories: (row.categories as string | null) ?? null,
    publishedAt: (row.published_at as number | null) ?? null,
    fetchedAt: Number(row.fetched_at),
    read: Number(row.read),
    saved: Number(row.saved),
    hidden: Number(row.hidden),
    hideOnOpen: Number(row.hide_on_open || 0),
    thumbsUp: Number(row.thumbs_up),
    thumbsDown: Number(row.thumbs_down),
    rejected: Number(row.rejected || row.thumbs_down),
    readAt: (row.read_at as number | null) ?? null,
    savedAt: (row.saved_at as number | null) ?? null,
    hiddenAt: (row.hidden_at as number | null) ?? null,
    rejectedAt: (row.rejected_at as number | null) ?? null,
    stateVersion: Number(row.state_version || 0),
    heuristicScore: (row.heuristic_score as number | null) ?? null,
    combinedScore: (row.combined_score as number | null) ?? null,
    feedTitle: (row.feed_title as string | null) ?? null,
    feedUrl: (row.feed_url as string | null) ?? null,
    feedCategory: (row.feed_category as string | null) ?? null,
    feedOpenMode: (row.feed_open_mode as string | null) ?? null,
    relevance: (row.relevance as number | null) ?? null,
    titleHighlight: formatHighlight(row.title_highlight),
    authorHighlight: formatHighlight(row.author_highlight),
    summaryHighlight: formatHighlight(row.summary_highlight),
    contentHighlight: formatHighlight(row.content_highlight),
    feedTitleHighlight: formatHighlight(row.feed_title_highlight),
    categoryHighlight: formatHighlight(row.category_highlight),
  };
}

/* =====================================================================
   BATCHED SAVED-SEARCH COUNTS (#148 + #163 + #164 + #189 + #193 + #199)
   ===================================================================== */

export type SearchMatchCounts = {
  unreadCount: number;
  totalCount: number;
};

export type BatchCountOptions = {
  includeTotal?: boolean;
};

export type BuiltBatchCountQuery = {
  sql: string;
  params: Array<string | number>;
};

const MAX_QUERIES_PER_BATCH = 400;

export function buildBatchCountQuery(
  queries: ParsedSearchQuery[],
  options: BatchCountOptions = {},
): BuiltBatchCountQuery {
  if (queries.length === 0) {
    return { sql: 'SELECT 1 WHERE 0', params: [] };
  }

  const includeTotal = options.includeTotal ?? true;
  const positiveFtsMap = new Map<string, string>();
  const negatedFtsMap = new Map<string, string>();
  const cteDefs: string[] = [];
  const cteParams: Array<string | number> = [];

  for (const parsed of queries) {
    if (!parsed.text) continue;
    const standaloneNegation = extractStandaloneNegation(parsed.text);
    if (standaloneNegation) {
      if (!negatedFtsMap.has(standaloneNegation)) {
        const cteName = `fts_neg_${negatedFtsMap.size}`;
        negatedFtsMap.set(standaloneNegation, cteName);
        cteDefs.push(
          `${cteName}(article_id) AS MATERIALIZED (SELECT article_id FROM article_search WHERE article_search MATCH ?)`,
        );
        cteParams.push(standaloneNegation);
      }
    } else if (!positiveFtsMap.has(parsed.text)) {
      const cteName = `fts_pos_${positiveFtsMap.size}`;
      positiveFtsMap.set(parsed.text, cteName);
      cteDefs.push(
        `${cteName}(article_id) AS MATERIALIZED (SELECT article_id FROM article_search WHERE article_search MATCH ?)`,
      );
      cteParams.push(parsed.text);
    }
  }

  const outerWhere: string[] = [];
  const alwaysNotSavedCleared = queries.every((q) => !q.filters.saved);
  const alwaysUnread = includeTotal
    ? queries.every((q) => Boolean(q.filters.unread && !q.filters.read))
    : true;
  const alwaysStrictHiddenZero = includeTotal
    ? false
    : queries.every(
        (q) => !q.filters.hidden && !q.filters.rejected && !q.filters.saved,
      );
  const alwaysNotRejected = includeTotal
    ? false
    : queries.every((q) => !q.filters.rejected);
  const alwaysEnabledFeed = includeTotal
    ? queries.every(
        (q) =>
          getPositiveFeedFilters(q.filters).length === 0 &&
          !q.filters.saved &&
          !q.filters.hidden &&
          !q.filters.rejected,
      )
    : queries.every(
        (q) =>
          getPositiveFeedFilters(q.filters).length === 0 && !q.filters.saved,
      );

  if (alwaysNotSavedCleared) outerWhere.push('a.cleared_at IS NULL');
  if (alwaysUnread) outerWhere.push('a.read = 0');
  if (alwaysStrictHiddenZero) outerWhere.push('a.hidden = 0');
  if (alwaysNotRejected) {
    outerWhere.push(
      'COALESCE(a.rejected, 0) = 0',
      'COALESCE(a.thumbs_down, 0) = 0',
    );
  }
  if (alwaysEnabledFeed) outerWhere.push('f.enabled = 1');

  const withPrefix = cteDefs.length > 0 ? `WITH ${cteDefs.join(', ')}\n` : '';
  const whereClause =
    outerWhere.length > 0 ? `\nWHERE ${outerWhere.join(' AND ')}` : '';
  const exprParams: Array<string | number> = [];

  if (!includeTotal) {
    const selectCols = queries.map((parsed, index) => {
      const { filters } = parsed;
      if (filters.read) {
        return `0 AS u_${index}`;
      }
      const positiveFeeds = getPositiveFeedFilters(filters);
      const positiveCategories = getPositiveCategoryFilters(filters);
      const conds: string[] = [];

      if (parsed.text) {
        const standaloneNegation = extractStandaloneNegation(parsed.text);
        if (standaloneNegation) {
          conds.push(
            `a.id NOT IN (SELECT article_id FROM ${negatedFtsMap.get(standaloneNegation)!})`,
          );
        } else {
          conds.push(
            `a.id IN (SELECT article_id FROM ${positiveFtsMap.get(parsed.text)!})`,
          );
        }
      }
      if (!filters.saved && !alwaysNotSavedCleared) {
        conds.push('a.cleared_at IS NULL');
      }
      appendPositiveFeeds(conds, exprParams, positiveFeeds);
      appendExcludedFeeds(conds, exprParams, filters.excludeFeeds);
      appendPositiveCategories(conds, exprParams, positiveCategories);
      appendExcludedCategories(conds, exprParams, filters.excludeCategories);
      appendUrlAndDomainFilters(conds, exprParams, filters);

      if (filters.before !== undefined) {
        conds.push(`${publicationDateExpression()} < ?`);
        exprParams.push(filters.before);
      }
      if (filters.after !== undefined) {
        conds.push(`${publicationDateExpression()} >= ?`);
        exprParams.push(filters.after);
      }
      if (!alwaysUnread) conds.push('a.read = 0');
      if (filters.saved) conds.push('a.saved = 1');
      if (positiveFeeds.length === 0 && !filters.saved && !alwaysEnabledFeed) {
        conds.push('f.enabled = 1');
      }
      if (filters.excludeHidden) {
        conds.push('a.hidden = 0');
      }
      if (filters.hidden) {
        conds.push('a.hidden = 1');
      } else if (
        !filters.rejected &&
        !filters.saved &&
        !alwaysStrictHiddenZero
      ) {
        conds.push('a.hidden = 0');
      }
      if (filters.rejected) {
        conds.push('(a.rejected = 1 OR a.thumbs_down = 1)');
      } else if (!alwaysNotRejected) {
        conds.push(
          'COALESCE(a.rejected, 0) = 0 AND COALESCE(a.thumbs_down, 0) = 0',
        );
      }

      const sumExpr =
        conds.length > 0
          ? `CASE WHEN ${conds.join(' AND ')} THEN 1 ELSE 0 END`
          : '1';
      return `COALESCE(SUM(${sumExpr}), 0) AS u_${index}`;
    });

    return {
      sql: `${withPrefix}SELECT ${selectCols.join(', ')}\nFROM articles a\nJOIN feeds f ON f.id = a.feed_id${whereClause}`,
      params: [...cteParams, ...exprParams],
    };
  }

  const innerFlags: string[] = [
    'a.read AS read_flag',
    'a.hidden AS hidden_flag',
    'COALESCE(a.rejected, 0) AS rejected_flag',
    'COALESCE(a.thumbs_down, 0) AS thumbs_down_flag',
    'f.enabled AS feed_enabled',
  ];
  const innerMatchCols = queries.map((parsed, index) => {
    const { filters } = parsed;
    const positiveFeeds = getPositiveFeedFilters(filters);
    const positiveCategories = getPositiveCategoryFilters(filters);
    const conds: string[] = [];

    if (parsed.text) {
      const standaloneNegation = extractStandaloneNegation(parsed.text);
      if (standaloneNegation) {
        conds.push(
          `a.id NOT IN (SELECT article_id FROM ${negatedFtsMap.get(standaloneNegation)!})`,
        );
      } else {
        conds.push(
          `a.id IN (SELECT article_id FROM ${positiveFtsMap.get(parsed.text)!})`,
        );
      }
    }
    if (!filters.saved && !alwaysNotSavedCleared) {
      conds.push('a.cleared_at IS NULL');
    }
    appendPositiveFeeds(conds, exprParams, positiveFeeds);
    appendExcludedFeeds(conds, exprParams, filters.excludeFeeds);
    appendPositiveCategories(conds, exprParams, positiveCategories);
    appendExcludedCategories(conds, exprParams, filters.excludeCategories);
    appendUrlAndDomainFilters(conds, exprParams, filters);

    if (filters.before !== undefined) {
      conds.push(`${publicationDateExpression()} < ?`);
      exprParams.push(filters.before);
    }
    if (filters.after !== undefined) {
      conds.push(`${publicationDateExpression()} >= ?`);
      exprParams.push(filters.after);
    }
    if (filters.unread && !alwaysUnread) conds.push('a.read = 0');
    if (filters.read) conds.push('a.read = 1');
    if (filters.saved) conds.push('a.saved = 1');
    if (
      positiveFeeds.length === 0 &&
      !filters.saved &&
      !filters.hidden &&
      !filters.rejected &&
      !alwaysEnabledFeed
    ) {
      conds.push('f.enabled = 1');
    }
    if (!filters.hidden && !filters.rejected && !filters.saved) {
      conds.push(
        `(a.hidden = 0 OR (a.read = 1 AND ${buildPureHideOnOpenWhereClause('a')}))`,
      );
    }
    if (filters.excludeHidden) conds.push('a.hidden = 0');
    if (filters.hidden) conds.push('a.hidden = 1');
    if (filters.rejected) conds.push('(a.rejected = 1 OR a.thumbs_down = 1)');

    const matchExpr =
      conds.length > 0
        ? `CASE WHEN ${conds.join(' AND ')} THEN 1 ELSE 0 END`
        : '1';
    return `${matchExpr} AS m_${index}`;
  });

  const outerSelectCols = queries.flatMap((parsed, index) => {
    const { filters } = parsed;
    const positiveFeeds = getPositiveFeedFilters(filters);
    const totalCol = `COALESCE(SUM(m_${index}), 0) AS t_${index}`;
    if (filters.read) {
      return [totalCol, `0 AS u_${index}`];
    }
    const unreadExtra: string[] = [`m_${index} = 1`];
    if (!filters.unread && !alwaysUnread) unreadExtra.push('read_flag = 0');
    if (
      positiveFeeds.length === 0 &&
      !filters.saved &&
      !alwaysEnabledFeed &&
      (filters.hidden || filters.rejected)
    ) {
      unreadExtra.push('feed_enabled = 1');
    }
    if (
      !filters.hidden &&
      !filters.rejected &&
      !filters.saved &&
      !alwaysStrictHiddenZero
    ) {
      unreadExtra.push('hidden_flag = 0');
    }
    if (!filters.rejected && !alwaysNotRejected) {
      unreadExtra.push('rejected_flag = 0 AND thumbs_down_flag = 0');
    }
    const unreadCol = `COALESCE(SUM(CASE WHEN ${unreadExtra.join(' AND ')} THEN 1 ELSE 0 END), 0) AS u_${index}`;
    return [totalCol, unreadCol];
  });

  return {
    sql: `${withPrefix}SELECT ${outerSelectCols.join(', ')}\nFROM (\n  SELECT ${[...innerFlags, ...innerMatchCols].join(', ')}\n  FROM articles a\n  JOIN feeds f ON f.id = a.feed_id${whereClause}\n) matched`,
    params: [...cteParams, ...exprParams],
  };
}

export function countSearchMatchesBatch(
  queries: ParsedSearchQuery[],
  options: BatchCountOptions = {},
): SearchMatchCounts[] {
  if (queries.length === 0) return [];
  const includeTotal = options.includeTotal ?? true;
  const db = getDb();
  const results: SearchMatchCounts[] = [];

  for (
    let offset = 0;
    offset < queries.length;
    offset += MAX_QUERIES_PER_BATCH
  ) {
    const chunk = queries.slice(offset, offset + MAX_QUERIES_PER_BATCH);
    const built = buildBatchCountQuery(chunk, { includeTotal });
    const row = db.prepare(built.sql).get(...built.params) as
      Record<string, number | null> | undefined;
    for (let index = 0; index < chunk.length; index += 1) {
      results.push({
        unreadCount: Number(row?.[`u_${index}`] ?? 0),
        totalCount: includeTotal ? Number(row?.[`t_${index}`] ?? 0) : 0,
      });
    }
  }

  return results;
}

export function countSearchMatches(rawQuery: string): SearchMatchCounts {
  const parsed = parseSearchQuery(rawQuery);
  return (
    countSearchMatchesBatch([parsed], { includeTotal: true })[0] ?? {
      unreadCount: 0,
      totalCount: 0,
    }
  );
}

/* =====================================================================
   SEARCH EXECUTION & STREAM NEIGHBORS (#163 + #189 + #193 + #199)
   ===================================================================== */

export function searchArticles(
  options: {
    query?: string;
    limit?: number;
    cursor?: string;
    sort?: SearchSort;
  } = {},
): SearchResponse {
  const rawQuery = options.query || '';
  const parsed = parseSearchQuery(rawQuery);
  const parts = buildQueryParts(parsed);
  const sort = resolveSearchSort(parsed, options.sort);
  const limit = limitValue(options.limit);
  const expression = sortDateExpression(parsed);
  const decodedCursor = options.cursor
    ? decodeCursor(options.cursor, sort)
    : null;
  const snapshotAt = decodedCursor?.snapshotAt ?? Date.now();

  const recentCursorWhere = decodedCursor
    ? ` AND (${expression} < ? OR (${expression} = ? AND a.id < ?))`
    : '';
  const recentCursorParams = decodedCursor
    ? [decodedCursor.timestamp, decodedCursor.timestamp, decodedCursor.id]
    : [];

  const relevanceCursorWhere = decodedCursor
    ? 'WHERE (relevance < ? OR (relevance = ? AND effective_date < ?) OR (relevance = ? AND effective_date = ? AND id < ?))'
    : '';
  const relevanceCursorParams = decodedCursor
    ? [
        decodedCursor.rank as number,
        decodedCursor.rank as number,
        decodedCursor.timestamp,
        decodedCursor.rank as number,
        decodedCursor.timestamp,
        decodedCursor.id,
      ]
    : [];

  const db = getDb();
  const totalRow = options.cursor
    ? null
    : (db
        .prepare(`SELECT COUNT(*) AS total ${parts.from} WHERE ${parts.where}`)
        .get(...parts.params) as { total: number });

  // Defer highlight() and snippet() evaluation until after LIMIT so FTS5 only
  // formats the paginated page rather than every matched row entering ORDER BY,
  // and join via article_id / search_rowid rather than articles.rowid (#189).
  let rows: Record<string, unknown>[];
  if (parts.hasPositiveFts) {
    if (sort === 'relevance') {
      const scoreExpr = hybridRelevanceExpression('a');
      rows = db
        .prepare(
          `WITH scored AS MATERIALIZED (
             SELECT article_search.rowid AS search_rowid,
                    a.id,
                    ${scoreExpr} AS relevance,
                    ${expression} AS effective_date
             ${parts.from}
             WHERE ${parts.where}
           ),
           matched AS (
             SELECT search_rowid, id, relevance, effective_date
             FROM scored
             ${relevanceCursorWhere}
             ORDER BY relevance DESC, effective_date DESC, id DESC
             LIMIT ?
           )
           SELECT ${BASE_ARTICLE_COLUMNS},
                  m.effective_date AS effective_sort_ts,
                  highlight(article_search, 1, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS title_highlight,
                  highlight(article_search, 2, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS author_highlight,
                  snippet(article_search, 3, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}', '…', 32) AS summary_highlight,
                  snippet(article_search, 4, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}', '…', 32) AS content_highlight,
                  highlight(article_search, 5, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS feed_title_highlight,
                  highlight(article_search, 6, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS category_highlight,
                  m.relevance AS relevance
           FROM matched m
           JOIN articles a ON a.id = m.id
           JOIN feeds f ON f.id = a.feed_id
           JOIN article_search ON article_search.rowid = m.search_rowid
           WHERE article_search MATCH ?
           ORDER BY m.relevance DESC, m.effective_date DESC, a.id DESC`,
        )
        .all(
          ...parts.params,
          ...relevanceCursorParams,
          limit + 1,
          parsed.text,
        ) as Record<string, unknown>[];
    } else {
      rows = db
        .prepare(
          `WITH matched AS (
             SELECT article_search.rowid AS search_rowid,
                    a.id,
                    ${expression} AS effective_date
             ${parts.from}
             WHERE ${parts.where}${recentCursorWhere}
             ORDER BY effective_date DESC, a.id DESC
             LIMIT ?
           )
           SELECT ${BASE_ARTICLE_COLUMNS},
                  m.effective_date AS effective_sort_ts,
                  highlight(article_search, 1, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS title_highlight,
                  highlight(article_search, 2, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS author_highlight,
                  snippet(article_search, 3, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}', '…', 32) AS summary_highlight,
                  snippet(article_search, 4, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}', '…', 32) AS content_highlight,
                  highlight(article_search, 5, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS feed_title_highlight,
                  highlight(article_search, 6, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS category_highlight,
                  NULL AS relevance
           FROM matched m
           JOIN articles a ON a.id = m.id
           JOIN feeds f ON f.id = a.feed_id
           JOIN article_search ON article_search.rowid = m.search_rowid
           WHERE article_search MATCH ?
           ORDER BY m.effective_date DESC, a.id DESC`,
        )
        .all(
          ...parts.params,
          ...recentCursorParams,
          limit + 1,
          parsed.text,
        ) as Record<string, unknown>[];
    }
  } else if (sort === 'relevance') {
    const scoreExpr = rankingScoreExpression('a', snapshotAt);
    rows = db
      .prepare(
        `WITH scored AS MATERIALIZED (
           SELECT a.id,
                  ${scoreExpr} AS relevance,
                  ${expression} AS effective_date
           ${parts.from}
           WHERE ${parts.where}
         ),
         matched AS (
           SELECT id, relevance, effective_date
           FROM scored
           ${relevanceCursorWhere}
           ORDER BY relevance DESC, effective_date DESC, id DESC
           LIMIT ?
         )
         SELECT ${BASE_ARTICLE_COLUMNS},
                m.effective_date AS effective_sort_ts,
                NULL AS title_highlight,
                NULL AS author_highlight,
                NULL AS summary_highlight,
                NULL AS content_highlight,
                NULL AS feed_title_highlight,
                NULL AS category_highlight,
                m.relevance AS relevance
         FROM matched m
         JOIN articles a ON a.id = m.id
         JOIN feeds f ON f.id = a.feed_id
         ORDER BY m.relevance DESC, m.effective_date DESC, a.id DESC`,
      )
      .all(...parts.params, ...relevanceCursorParams, limit + 1) as Record<
      string,
      unknown
    >[];
  } else {
    rows = db
      .prepare(
        `WITH matched AS (
           SELECT a.id,
                  ${expression} AS effective_date
           ${parts.from}
           WHERE ${parts.where}${recentCursorWhere}
           ORDER BY effective_date DESC, a.id DESC
           LIMIT ?
         )
         SELECT ${BASE_ARTICLE_COLUMNS},
                m.effective_date AS effective_sort_ts,
                NULL AS title_highlight,
                NULL AS author_highlight,
                NULL AS summary_highlight,
                NULL AS content_highlight,
                NULL AS feed_title_highlight,
                NULL AS category_highlight,
                NULL AS relevance
         FROM matched m
         JOIN articles a ON a.id = m.id
         JOIN feeds f ON f.id = a.feed_id
         ORDER BY m.effective_date DESC, a.id DESC`,
      )
      .all(...parts.params, ...recentCursorParams, limit + 1) as Record<
      string,
      unknown
    >[];
  }

  const hasMore = rows.length > limit;
  const resultRows = hasMore ? rows.slice(0, limit) : rows;
  const articles = resultRows.map(toSearchArticle);
  const last = resultRows.at(-1);
  const lastArticle = articles.at(-1);
  const nextCursor =
    hasMore && last && lastArticle
      ? encodeCursor({
          sort,
          rank: sort === 'relevance' ? Number(last.relevance ?? 0) : undefined,
          timestamp: Number(
            last.effective_sort_ts ?? last.published_at ?? last.fetched_at ?? 0,
          ),
          id: String(last.id),
          snapshotAt: sort === 'relevance' ? snapshotAt : undefined,
        })
      : null;

  return {
    query: rawQuery,
    parsed,
    sort,
    limit,
    total: totalRow ? totalRow.total : articles.length,
    articles,
    nextCursor,
  };
}

export function findSearchNeighbors(
  articleId: string,
  options: {
    query?: string;
    sort?: string | null;
    db?: Database.Database;
  } = {},
): { previous: string | null; next: string | null } {
  try {
    const rawQuery = options.query || '';
    const parsed = parseSearchQuery(rawQuery);
    const parts = buildQueryParts(parsed, articleId);
    const rawSort = options.sort;
    const sort = resolveSearchSort(
      parsed,
      rawSort === 'recent' || rawSort === 'relevance' ? rawSort : undefined,
    );

    const expression = sortDateExpression(parsed);
    const db = options.db ?? getDb();
    const scoreExpr =
      sort === 'relevance'
        ? parts.hasPositiveFts
          ? hybridRelevanceExpression('a')
          : rankingScoreExpression('a', Date.now())
        : null;
    const orderClause =
      sort === 'relevance'
        ? 'relevance DESC, effective_date DESC, id DESC'
        : 'effective_date DESC, id DESC';

    const row = scoreExpr
      ? (db
          .prepare(
            `WITH matched AS MATERIALIZED (
               SELECT a.id,
                      ${scoreExpr} AS relevance,
                      ${expression} AS effective_date
               ${parts.from}
               WHERE ${parts.where}
             ),
             ordered AS (
               SELECT id,
                      LAG(id) OVER (ORDER BY ${orderClause}) AS previous_id,
                      LEAD(id) OVER (ORDER BY ${orderClause}) AS next_id
               FROM matched
             )
             SELECT previous_id, next_id FROM ordered WHERE id = ?`,
          )
          .get(...parts.params, articleId) as
          { previous_id: string | null; next_id: string | null } | undefined)
      : (db
          .prepare(
            `WITH matched AS (
               SELECT a.id,
                      ${expression} AS effective_date
               ${parts.from}
               WHERE ${parts.where}
             ),
             ordered AS (
               SELECT id,
                      LAG(id) OVER (ORDER BY ${orderClause}) AS previous_id,
                      LEAD(id) OVER (ORDER BY ${orderClause}) AS next_id
               FROM matched
             )
             SELECT previous_id, next_id FROM ordered WHERE id = ?`,
          )
          .get(...parts.params, articleId) as
          { previous_id: string | null; next_id: string | null } | undefined);

    return {
      previous: row?.previous_id ?? null,
      next: row?.next_id ?? null,
    };
  } catch {
    return { previous: null, next: null };
  }
}
