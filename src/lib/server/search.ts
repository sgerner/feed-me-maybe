import type Database from 'better-sqlite3';
import {
  extractStandaloneNegation,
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
  hideOnOpen: number;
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

function dateExpression(): string {
  return 'COALESCE(a.published_at, a.fetched_at)';
}

function sortDateExpression(parsed: ParsedSearchQuery): string {
  return parsed.filters.read && !parsed.filters.unread
    ? readOrderExpression('a')
    : dateExpression();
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

function feedPredicateSql(
  idCol = 'f.id',
  titleCol = 'f.title',
  urlCol = 'f.url',
  siteUrlCol = 'f.site_url',
): string {
  return `(LOWER(TRIM(${idCol})) = LOWER(TRIM(?)) OR LOWER(TRIM(COALESCE(${titleCol}, ''))) = LOWER(TRIM(?)) OR LOWER(TRIM(${urlCol})) = LOWER(TRIM(?)) OR LOWER(TRIM(COALESCE(${siteUrlCol}, ''))) = LOWER(TRIM(?)) OR LOWER(COALESCE(${titleCol}, '')) LIKE ? ESCAPE '\\')`;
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

function categoryPredicateSql(
  feedCategoryCol = 'f.category',
  articleCategoriesCol = 'a.categories',
): string {
  return `(LOWER(TRIM(COALESCE(${feedCategoryCol}, ''))) = LOWER(TRIM(?)) OR LOWER(COALESCE(${articleCategoriesCol}, '')) LIKE ? ESCAPE '\\')`;
}

function pushCategoryPredicateParams(
  params: Array<string | number>,
  categoryValue: string,
): void {
  const trimmedLower = categoryValue.trim().toLowerCase();
  params.push(categoryValue, `%${escapeLikePattern(trimmedLower)}%`);
}

function articleUrlHostSql(urlExpr = 'a.url'): string {
  const lowered = `LOWER(${urlExpr})`;
  const afterScheme = `CASE WHEN INSTR(${lowered}, '://') > 0 THEN SUBSTR(${lowered}, INSTR(${lowered}, '://') + 3) ELSE ${lowered} END`;
  const beforeSlash = `CASE WHEN INSTR(${afterScheme}, '/') > 0 THEN SUBSTR(${afterScheme}, 1, INSTR(${afterScheme}, '/') - 1) ELSE ${afterScheme} END`;
  const beforeQuery = `CASE WHEN INSTR(${beforeSlash}, '?') > 0 THEN SUBSTR(${beforeSlash}, 1, INSTR(${beforeSlash}, '?') - 1) ELSE ${beforeSlash} END`;
  const beforeHash = `CASE WHEN INSTR(${beforeQuery}, '#') > 0 THEN SUBSTR(${beforeQuery}, 1, INSTR(${beforeQuery}, '#') - 1) ELSE ${beforeQuery} END`;
  const withoutUser = `CASE WHEN INSTR(${beforeHash}, '@') > 0 THEN SUBSTR(${beforeHash}, INSTR(${beforeHash}, '@') + 1) ELSE ${beforeHash} END`;
  return `CASE WHEN INSTR(${withoutUser}, ':') > 0 THEN SUBSTR(${withoutUser}, 1, INSTR(${withoutUser}, ':') - 1) ELSE ${withoutUser} END`;
}

const ARTICLE_URL_HOST_SQL = articleUrlHostSql('a.url');

function positiveFeedsOf(filters: SearchFilters): string[] {
  return filters.feed ? [filters.feed] : [];
}

function positiveCategoriesOf(filters: SearchFilters): string[] {
  return filters.category ? [filters.category] : [];
}

function resolveStandaloneNegation(parsed: ParsedSearchQuery): string | null {
  if (parsed.standaloneNegation !== undefined) {
    return parsed.standaloneNegation;
  }
  return parsed.text ? extractStandaloneNegation(parsed.text) : null;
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
  const standaloneNegation = resolveStandaloneNegation(parsed);
  const hasPositiveFts = Boolean(parsed.text && !standaloneNegation);
  const from = hasPositiveFts
    ? 'FROM articles a JOIN feeds f ON f.id = a.feed_id JOIN article_search ON article_search.article_id = a.id'
    : 'FROM articles a JOIN feeds f ON f.id = a.feed_id';

  if (hasPositiveFts) {
    where.push('article_search MATCH ?');
    params.push(parsed.text);
  } else if (standaloneNegation) {
    where.push(
      'NOT EXISTS (SELECT 1 FROM article_search WHERE article_search.article_id = a.id AND article_search MATCH ?)',
    );
    params.push(standaloneNegation);
  }

  const positiveFeeds = positiveFeedsOf(filters);
  if (positiveFeeds.length > 0) {
    const clauses = positiveFeeds.map(() => feedPredicateSql());
    where.push(clauses.length === 1 ? clauses[0] : `(${clauses.join(' OR ')})`);
    for (const feedVal of positiveFeeds) {
      pushFeedPredicateParams(params, feedVal);
    }
  }
  if (filters.excludeFeeds && filters.excludeFeeds.length > 0) {
    for (const feedVal of filters.excludeFeeds) {
      where.push(`NOT ${feedPredicateSql()}`);
      pushFeedPredicateParams(params, feedVal);
    }
  }

  const positiveCategories = positiveCategoriesOf(filters);
  if (positiveCategories.length > 0) {
    const clauses = positiveCategories.map(() => categoryPredicateSql());
    where.push(clauses.length === 1 ? clauses[0] : `(${clauses.join(' OR ')})`);
    for (const catVal of positiveCategories) {
      pushCategoryPredicateParams(params, catVal);
    }
  }
  if (filters.excludeCategories && filters.excludeCategories.length > 0) {
    for (const catVal of filters.excludeCategories) {
      where.push(`NOT ${categoryPredicateSql()}`);
      pushCategoryPredicateParams(params, catVal);
    }
  }

  if (filters.url && filters.url.length > 0) {
    for (const urlVal of filters.url) {
      where.push("LOWER(a.url) LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLikePattern(urlVal.trim().toLowerCase())}%`);
    }
  }
  if (filters.excludeUrl && filters.excludeUrl.length > 0) {
    for (const urlVal of filters.excludeUrl) {
      where.push("LOWER(a.url) NOT LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLikePattern(urlVal.trim().toLowerCase())}%`);
    }
  }

  if (filters.domain && filters.domain.length > 0) {
    for (const domVal of filters.domain) {
      const normalizedDom = domVal.trim().toLowerCase();
      where.push(
        `((${ARTICLE_URL_HOST_SQL}) = ? OR (${ARTICLE_URL_HOST_SQL}) LIKE ? ESCAPE '\\')`,
      );
      params.push(normalizedDom, `%.${escapeLikePattern(normalizedDom)}`);
    }
  }
  if (filters.excludeDomain && filters.excludeDomain.length > 0) {
    for (const domVal of filters.excludeDomain) {
      const normalizedDom = domVal.trim().toLowerCase();
      where.push(
        `NOT ((${ARTICLE_URL_HOST_SQL}) = ? OR (${ARTICLE_URL_HOST_SQL}) LIKE ? ESCAPE '\\')`,
      );
      params.push(normalizedDom, `%.${escapeLikePattern(normalizedDom)}`);
    }
  }

  if (filters.before !== undefined) {
    where.push(`${dateExpression()} < ?`);
    params.push(filters.before);
  }
  if (filters.after !== undefined) {
    where.push(`${dateExpression()} >= ?`);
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
  // Hidden articles are discoverable through an explicit state filter, saved
  // bookmarks remain findable under is:saved even if previously hidden, and
  // read items hidden solely by automatic hide_on_open remain searchable.
  if (!filters.hidden && !filters.rejected && !filters.saved) {
    where.push(
      `(a.hidden = 0 OR (a.read = 1 AND ${buildPureHideOnOpenWhereClause('a')}))`,
    );
  }
  if (filters.excludeHidden) where.push('a.hidden = 0');
  if (filters.hidden) where.push('a.hidden = 1');
  if (filters.rejected) where.push('(a.rejected = 1 OR a.thumbs_down = 1)');

  return { from, where: where.join(' AND '), params, hasPositiveFts };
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
  a.hidden, a.thumbs_up, a.thumbs_down, a.rejected,
  a.read_at, a.saved_at, a.hidden_at, a.rejected_at, a.state_version,
  a.heuristic_score, a.combined_score,
  f.title AS feed_title, f.url AS feed_url, f.category AS feed_category,
  f.open_mode AS feed_open_mode,
  CASE WHEN a.read = 1 AND ${buildPureHideOnOpenWhereClause('a')} THEN 1 ELSE 0 END AS hide_on_open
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
    hideOnOpen: Number(row.hide_on_open || 0),
    relevance: (row.relevance as number | null) ?? null,
    titleHighlight: formatHighlight(row.title_highlight),
    authorHighlight: formatHighlight(row.author_highlight),
    summaryHighlight: formatHighlight(row.summary_highlight),
    contentHighlight: formatHighlight(row.content_highlight),
    feedTitleHighlight: formatHighlight(row.feed_title_highlight),
    categoryHighlight: formatHighlight(row.category_highlight),
  };
}

export type SearchMatchCounts = {
  unreadCount: number;
  totalCount: number;
};

export type BatchCountOptions = {
  includeTotal?:
    boolean | ((parsed: ParsedSearchQuery, index: number) => boolean);
};

const MAX_BATCH_COUNT_QUERIES = 40;

export function buildBatchCountQuery(
  queries: ParsedSearchQuery[],
  options: BatchCountOptions = {},
): {
  sql: string;
  params: Array<string | number>;
  queryIncludesTotal: boolean[];
} {
  const queryIncludesTotal = queries.map((q, idx) =>
    typeof options.includeTotal === 'function'
      ? options.includeTotal(q, idx)
      : options.includeTotal !== false,
  );
  const anyTotal = queryIncludesTotal.some(Boolean);
  const ctes: string[] = [];
  const cteParams: Array<string | number> = [];

  const positiveFtsCtes = new Map<string, string>();
  const negatedFtsCtes = new Map<string, string>();

  for (const parsed of queries) {
    const standaloneNegation = resolveStandaloneNegation(parsed);
    const hasPositive = Boolean(parsed.text && !standaloneNegation);
    if (hasPositive && !positiveFtsCtes.has(parsed.text)) {
      const cteName = `fts_pos_${positiveFtsCtes.size}`;
      positiveFtsCtes.set(parsed.text, cteName);
      ctes.push(
        `${cteName}(article_id) AS MATERIALIZED (SELECT article_id FROM article_search WHERE article_search MATCH ?)`,
      );
      cteParams.push(parsed.text);
    } else if (standaloneNegation && !negatedFtsCtes.has(standaloneNegation)) {
      const cteName = `fts_neg_${negatedFtsCtes.size}`;
      negatedFtsCtes.set(standaloneNegation, cteName);
      ctes.push(
        `${cteName}(article_id) AS MATERIALIZED (SELECT article_id FROM article_search WHERE article_search MATCH ?)`,
      );
      cteParams.push(standaloneNegation);
    }
  }

  const alwaysUnread = queries.every(
    (q, idx) => !queryIncludesTotal[idx] || Boolean(q.filters.unread),
  );
  const alwaysNotRejected =
    !anyTotal && queries.every((q) => !q.filters.rejected);
  const alwaysVisible = queries.every(
    (q) => !q.filters.hidden && !q.filters.rejected && !q.filters.saved,
  );
  const alwaysEnabledFeed = queries.every(
    (q) =>
      positiveFeedsOf(q.filters).length === 0 &&
      !q.filters.saved &&
      !q.filters.hidden &&
      !q.filters.rejected,
  );
  const needsPureHideOnOpen = queries.some(
    (q, idx) =>
      queryIncludesTotal[idx] &&
      !q.filters.unread &&
      !q.filters.hidden &&
      !q.filters.rejected &&
      !q.filters.saved,
  );
  const needsUrlColumn = queries.some((q) =>
    Boolean(
      q.filters.url?.length ||
      q.filters.excludeUrl?.length ||
      q.filters.domain?.length ||
      q.filters.excludeDomain?.length,
    ),
  );

  if (needsPureHideOnOpen) {
    ctes.push(
      `pure_hide_on_open_ids(article_id) AS MATERIALIZED (
         SELECT a_hoo.id
         FROM articles a_hoo
         WHERE a_hoo.read = 1
           AND a_hoo.hidden = 1
           AND a_hoo.rejected = 0
           AND a_hoo.thumbs_down = 0
           AND ${buildPureHideOnOpenWhereClause('a_hoo')}
       )`,
    );
  }

  const outerWhere: string[] = [];
  const scanParams: Array<string | number> = [];
  if (alwaysVisible && alwaysUnread) {
    outerWhere.push('a.hidden = 0');
  }
  if (alwaysUnread) outerWhere.push('a.read = 0');
  if (alwaysNotRejected) {
    outerWhere.push('a.rejected = 0');
    outerWhere.push('a.thumbs_down = 0');
  }
  if (alwaysEnabledFeed) outerWhere.push('f.enabled = 1');

  const ftsFilterClauses: string[] = [];
  let allQueriesRequireFtsFilter = queries.length > 0;
  for (const q of queries) {
    const standaloneNegation = resolveStandaloneNegation(q);
    const hasPositive = Boolean(q.text && !standaloneNegation);
    if (hasPositive) {
      const cteName = positiveFtsCtes.get(q.text)!;
      ftsFilterClauses.push(`a.id IN (SELECT article_id FROM ${cteName})`);
    } else if (standaloneNegation) {
      const cteName = negatedFtsCtes.get(standaloneNegation)!;
      ftsFilterClauses.push(`a.id NOT IN (SELECT article_id FROM ${cteName})`);
    } else {
      allQueriesRequireFtsFilter = false;
      break;
    }
  }
  if (allQueriesRequireFtsFilter && ftsFilterClauses.length > 0) {
    const uniqueClauses = [...new Set(ftsFilterClauses)];
    outerWhere.push(
      uniqueClauses.length === 1
        ? uniqueClauses[0]
        : `(${uniqueClauses.join(' OR ')})`,
    );
  }

  const scanSelectCols = [
    'a.id AS article_id',
    'a.read AS read_flag',
    'a.saved AS saved_flag',
    'a.hidden AS hidden_flag',
    'a.rejected AS rejected_flag',
    'a.thumbs_down AS thumbs_down_flag',
    `${dateExpression()} AS effective_date`,
    'a.categories AS article_categories',
    'f.id AS feed_id',
    'f.title AS feed_title',
    'f.url AS feed_url',
    'f.site_url AS feed_site_url',
    'f.category AS feed_category',
    'f.enabled AS feed_enabled',
  ];
  if (needsPureHideOnOpen) {
    scanSelectCols.push(
      'CASE WHEN a.read = 1 AND a.hidden = 1 AND a.id IN (SELECT article_id FROM pure_hide_on_open_ids) THEN 1 ELSE 0 END AS pure_hide_on_open',
    );
  }
  if (needsUrlColumn) {
    scanSelectCols.push('LOWER(a.url) AS article_url_lower');
    scanSelectCols.push(`(${ARTICLE_URL_HOST_SQL}) AS article_url_host`);
  }

  const outerWhereSql =
    outerWhere.length > 0 ? `WHERE ${outerWhere.join(' AND ')}` : '';
  ctes.push(
    `article_scan AS (
       SELECT ${scanSelectCols.join(', ')}
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       ${outerWhereSql}
     )`,
  );

  const selectColumns: string[] = [];
  const selectParams: Array<string | number> = [];

  queries.forEach((q, idx) => {
    const includeThisTotal = queryIncludesTotal[idx];
    const conds: string[] = [];
    const condParams: Array<string | number> = [];
    const { filters } = q;
    const standaloneNegation = resolveStandaloneNegation(q);
    const hasPositive = Boolean(q.text && !standaloneNegation);
    const positiveFeeds = positiveFeedsOf(filters);
    const hasExplicitFeed = positiveFeeds.length > 0;

    if (hasPositive) {
      const cteName = positiveFtsCtes.get(q.text)!;
      conds.push(`article_id IN (SELECT article_id FROM ${cteName})`);
    } else if (standaloneNegation) {
      const cteName = negatedFtsCtes.get(standaloneNegation)!;
      conds.push(`article_id NOT IN (SELECT article_id FROM ${cteName})`);
    }

    if (positiveFeeds.length > 0) {
      const clauses = positiveFeeds.map(() =>
        feedPredicateSql('feed_id', 'feed_title', 'feed_url', 'feed_site_url'),
      );
      conds.push(
        clauses.length === 1 ? clauses[0] : `(${clauses.join(' OR ')})`,
      );
      for (const feedVal of positiveFeeds) {
        pushFeedPredicateParams(condParams, feedVal);
      }
    }
    if (filters.excludeFeeds && filters.excludeFeeds.length > 0) {
      for (const feedVal of filters.excludeFeeds) {
        conds.push(
          `NOT ${feedPredicateSql('feed_id', 'feed_title', 'feed_url', 'feed_site_url')}`,
        );
        pushFeedPredicateParams(condParams, feedVal);
      }
    }

    const positiveCategories = positiveCategoriesOf(filters);
    if (positiveCategories.length > 0) {
      const clauses = positiveCategories.map(() =>
        categoryPredicateSql('feed_category', 'article_categories'),
      );
      conds.push(
        clauses.length === 1 ? clauses[0] : `(${clauses.join(' OR ')})`,
      );
      for (const catVal of positiveCategories) {
        pushCategoryPredicateParams(condParams, catVal);
      }
    }
    if (filters.excludeCategories && filters.excludeCategories.length > 0) {
      for (const catVal of filters.excludeCategories) {
        conds.push(
          `NOT ${categoryPredicateSql('feed_category', 'article_categories')}`,
        );
        pushCategoryPredicateParams(condParams, catVal);
      }
    }

    if (filters.url && filters.url.length > 0) {
      for (const urlVal of filters.url) {
        conds.push("article_url_lower LIKE ? ESCAPE '\\'");
        condParams.push(`%${escapeLikePattern(urlVal.trim().toLowerCase())}%`);
      }
    }
    if (filters.excludeUrl && filters.excludeUrl.length > 0) {
      for (const urlVal of filters.excludeUrl) {
        conds.push("article_url_lower NOT LIKE ? ESCAPE '\\'");
        condParams.push(`%${escapeLikePattern(urlVal.trim().toLowerCase())}%`);
      }
    }

    if (filters.domain && filters.domain.length > 0) {
      for (const domVal of filters.domain) {
        const normalizedDom = domVal.trim().toLowerCase();
        conds.push(
          "(article_url_host = ? OR article_url_host LIKE ? ESCAPE '\\')",
        );
        condParams.push(normalizedDom, `%.${escapeLikePattern(normalizedDom)}`);
      }
    }
    if (filters.excludeDomain && filters.excludeDomain.length > 0) {
      for (const domVal of filters.excludeDomain) {
        const normalizedDom = domVal.trim().toLowerCase();
        conds.push(
          "NOT (article_url_host = ? OR article_url_host LIKE ? ESCAPE '\\')",
        );
        condParams.push(normalizedDom, `%.${escapeLikePattern(normalizedDom)}`);
      }
    }

    if (filters.before !== undefined) {
      conds.push('effective_date < ?');
      condParams.push(filters.before);
    }
    if (filters.after !== undefined) {
      conds.push('effective_date >= ?');
      condParams.push(filters.after);
    }

    if (includeThisTotal) {
      if (filters.unread && !alwaysUnread) conds.push('read_flag = 0');
      if (filters.read) conds.push('read_flag = 1');
      if (filters.saved) conds.push('saved_flag = 1');
      if (
        !alwaysEnabledFeed &&
        !hasExplicitFeed &&
        !filters.saved &&
        !filters.hidden &&
        !filters.rejected
      ) {
        conds.push('feed_enabled = 1');
      }
      if (!filters.hidden && !filters.rejected && !filters.saved) {
        if (alwaysUnread || filters.unread) {
          if (!(alwaysVisible && alwaysUnread)) {
            conds.push('hidden_flag = 0');
          }
        } else {
          conds.push(
            '(hidden_flag = 0 OR (read_flag = 1 AND pure_hide_on_open = 1))',
          );
        }
      }
      if (filters.excludeHidden && !(alwaysVisible && alwaysUnread)) {
        conds.push('hidden_flag = 0');
      }
      if (filters.hidden) conds.push('hidden_flag = 1');
      if (filters.rejected) {
        conds.push('(rejected_flag = 1 OR thumbs_down_flag = 1)');
      }

      const baseCondSql = conds.length > 0 ? conds.join(' AND ') : '1 = 1';
      selectColumns.push(
        `COUNT(CASE WHEN ${baseCondSql} THEN 1 END) AS t_${idx}`,
      );
      selectParams.push(...condParams);

      const unreadExtra: string[] = [];
      if (!filters.unread && !alwaysUnread) unreadExtra.push('read_flag = 0');
      if (
        !hasExplicitFeed &&
        !filters.saved &&
        (filters.hidden || filters.rejected)
      ) {
        unreadExtra.push('feed_enabled = 1');
      }
      if (!filters.rejected) {
        unreadExtra.push('rejected_flag = 0 AND thumbs_down_flag = 0');
      }
      const unreadCondParts = [...conds, ...unreadExtra];
      const unreadCondSql =
        unreadCondParts.length > 0 ? unreadCondParts.join(' AND ') : '1 = 1';
      selectColumns.push(
        `COUNT(CASE WHEN ${unreadCondSql} THEN 1 END) AS u_${idx}`,
      );
      selectParams.push(...condParams);
    } else {
      if (!alwaysUnread) conds.push('read_flag = 0');
      if (filters.read) conds.push('1 = 0');
      if (filters.saved) conds.push('saved_flag = 1');
      if (!alwaysEnabledFeed && !hasExplicitFeed && !filters.saved) {
        conds.push('feed_enabled = 1');
      }
      if (
        !(alwaysVisible && alwaysUnread) &&
        !filters.hidden &&
        !filters.rejected &&
        !filters.saved
      ) {
        conds.push('hidden_flag = 0');
      }
      if (filters.excludeHidden && !(alwaysVisible && alwaysUnread)) {
        conds.push('hidden_flag = 0');
      }
      if (filters.hidden) conds.push('hidden_flag = 1');
      if (filters.rejected) {
        conds.push('(rejected_flag = 1 OR thumbs_down_flag = 1)');
      } else if (!alwaysNotRejected) {
        conds.push('rejected_flag = 0 AND thumbs_down_flag = 0');
      }
      const unreadCondSql = conds.length > 0 ? conds.join(' AND ') : '1 = 1';
      selectColumns.push(
        `COUNT(CASE WHEN ${unreadCondSql} THEN 1 END) AS u_${idx}`,
      );
      selectParams.push(...condParams);
    }
  });

  const sql = `WITH ${ctes.join(',\n')}
SELECT ${selectColumns.join(',\n       ')}
FROM article_scan`;

  return {
    sql,
    params: [...cteParams, ...scanParams, ...selectParams],
    queryIncludesTotal,
  };
}

export function countSearchMatchesBatch(
  parsedQueries: Array<ParsedSearchQuery | null>,
  options: BatchCountOptions = {},
): SearchMatchCounts[] {
  const results: SearchMatchCounts[] = parsedQueries.map(() => ({
    unreadCount: 0,
    totalCount: 0,
  }));
  const validEntries: Array<{ index: number; parsed: ParsedSearchQuery }> = [];
  parsedQueries.forEach((parsed, index) => {
    if (parsed) validEntries.push({ index, parsed });
  });
  if (validEntries.length === 0) return results;

  const db = getDb();
  for (
    let offset = 0;
    offset < validEntries.length;
    offset += MAX_BATCH_COUNT_QUERIES
  ) {
    const chunk = validEntries.slice(offset, offset + MAX_BATCH_COUNT_QUERIES);
    const chunkIncludeTotal =
      typeof options.includeTotal === 'function'
        ? (parsed: ParsedSearchQuery, chunkIdx: number) =>
            (
              options.includeTotal as (
                parsed: ParsedSearchQuery,
                index: number,
              ) => boolean
            )(parsed, chunk[chunkIdx].index)
        : options.includeTotal;
    const { sql, params, queryIncludesTotal } = buildBatchCountQuery(
      chunk.map((entry) => entry.parsed),
      { includeTotal: chunkIncludeTotal },
    );
    const row = db.prepare(sql).get(...params) as
      Record<string, number> | undefined;
    chunk.forEach((entry, idx) => {
      results[entry.index] = {
        unreadCount: Number(row?.[`u_${idx}`] ?? 0),
        totalCount: queryIncludesTotal[idx]
          ? Number(row?.[`t_${idx}`] ?? 0)
          : 0,
      };
    });
  }

  return results;
}

export function countSearchMatches(rawQuery: string): SearchMatchCounts {
  const parsed = parseSearchQuery(rawQuery);
  const parts = buildQueryParts(parsed);
  const unreadConditions: string[] = ['a.read = 0'];
  const hasExplicitFeed = positiveFeedsOf(parsed.filters).length > 0;

  if (!hasExplicitFeed && !parsed.filters.saved) {
    unreadConditions.push('f.enabled = 1');
  }
  if (
    !parsed.filters.hidden &&
    !parsed.filters.rejected &&
    !parsed.filters.saved
  ) {
    unreadConditions.push('a.hidden = 0');
  }
  if (!parsed.filters.rejected) {
    unreadConditions.push(
      'COALESCE(a.rejected, 0) = 0 AND COALESCE(a.thumbs_down, 0) = 0',
    );
  }

  const db = getDb();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total,
              COUNT(CASE WHEN ${unreadConditions.join(' AND ')} THEN 1 END) AS unread
       ${parts.from}
       WHERE ${parts.where}`,
    )
    .get(...parts.params) as { total: number; unread: number } | undefined;

  return {
    unreadCount: Number(row?.unread ?? 0),
    totalCount: Number(row?.total ?? 0),
  };
}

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
  // and join by decoupled search_rowid + a.id so highlights stay accurate across
  // rowid-changing table operations or VACUUM.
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
                  highlight(article_search, 1, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS title_highlight,
                  highlight(article_search, 2, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS author_highlight,
                  snippet(article_search, 3, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}', '…', 32) AS summary_highlight,
                  snippet(article_search, 4, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}', '…', 32) AS content_highlight,
                  highlight(article_search, 5, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS feed_title_highlight,
                  highlight(article_search, 6, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS category_highlight,
                  m.relevance AS relevance,
                  m.effective_date AS effective_date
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
                  highlight(article_search, 1, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS title_highlight,
                  highlight(article_search, 2, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS author_highlight,
                  snippet(article_search, 3, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}', '…', 32) AS summary_highlight,
                  snippet(article_search, 4, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}', '…', 32) AS content_highlight,
                  highlight(article_search, 5, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS feed_title_highlight,
                  highlight(article_search, 6, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS category_highlight,
                  NULL AS relevance,
                  m.effective_date AS effective_date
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
                NULL AS title_highlight,
                NULL AS author_highlight,
                NULL AS summary_highlight,
                NULL AS content_highlight,
                NULL AS feed_title_highlight,
                NULL AS category_highlight,
                m.relevance AS relevance,
                m.effective_date AS effective_date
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
                NULL AS title_highlight,
                NULL AS author_highlight,
                NULL AS summary_highlight,
                NULL AS content_highlight,
                NULL AS feed_title_highlight,
                NULL AS category_highlight,
                NULL AS relevance,
                m.effective_date AS effective_date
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
            last.effective_date ?? last.published_at ?? last.fetched_at ?? 0,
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
