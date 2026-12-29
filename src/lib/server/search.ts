import type Database from 'better-sqlite3';
import { normalizeArticleTagKey } from '#lib/article-tags.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  buildPureHideOnOpenWhereClause,
  getPureHideOnOpenArticleIds,
  readOrderExpression,
} from '#lib/server/history.ts';
import {
  ACTIVE_INTERACTION_PREDICATE,
  hadPriorUnreadArticleState,
  hadPriorVisibleArticleState,
  queryKeysetNeighbors,
  queryWindowNeighbors,
} from '#lib/server/neighbor-window.ts';
import {
  getArticleHideReasonsMap,
  resolveAutoHideAttributionForArticles,
  type ArticleHideReason,
} from '#lib/server/preferences.ts';
import type { AutoHideAttributionFeature } from '#lib/utils/preference-format.ts';
import {
  effectiveScoreExpression,
  effectiveTimestampExpression,
  rankingScoreExpression,
} from '#lib/server/ranking.ts';
import {
  hasArticleReadingTimeColumn,
  normalizeReadingTimeMinutes,
  readingTimeSelectExpression,
} from '#lib/server/reading-time.ts';
import { resolvePreOpenScoreWatermark } from '#lib/server/score-history.ts';
import { getScoreHistoryWatermark } from '#lib/server/state-revision.ts';
import {
  EMPTY_SEARCH_QUERY_MESSAGE,
  extractStandaloneNegation,
  hasPositiveSearchTerms,
  isSearchSort,
  MAX_SEARCH_LENGTH,
  parseSearchQuery,
  parseSearchSort,
  resolveSearchSort,
  SearchQueryError,
  type ParsedSearchQuery,
  type SearchFilters,
  type SearchSort,
} from '#lib/search-query.ts';

export {
  EMPTY_SEARCH_QUERY_MESSAGE,
  isSearchSort,
  MAX_SEARCH_LENGTH,
  parseSearchQuery,
  parseSearchSort,
  resolveSearchSort,
  SearchQueryError,
  type ParsedSearchQuery,
  type SearchSort,
};

const DEFAULT_SEARCH_LIMIT = 25;
const MAX_SEARCH_LIMIT = 100;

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
  snoozedUntil?: number | null;
  hidden: number;
  hideOnOpen: boolean;
  hideReason: ArticleHideReason | null;
  matchedFeatures?: AutoHideAttributionFeature[];
  thumbsUp: number;
  boosted: number;
  thumbsDown: number;
  rejected: number;
  readAt: number | null;
  savedAt: number | null;
  hiddenAt: number | null;
  rejectedAt: number | null;
  stateVersion: number;
  heuristicScore: number | null;
  combinedScore: number | null;
  readingTimeMinutes: number | null;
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
  shId?: number;
};

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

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
      (cursor.snapshotAt !== undefined &&
        !Number.isFinite(cursor.snapshotAt)) ||
      (cursor.shId !== undefined && !isNonNegativeSafeInt(cursor.shId))
    ) {
      throw new Error('invalid');
    }
    return cursor;
  } catch {
    throw new SearchQueryError('Invalid search cursor');
  }
}

function dateExpression(): string {
  return effectiveTimestampExpression('a');
}

function sortDateExpression(parsed: ParsedSearchQuery): string {
  if (parsed.filters.read && !parsed.filters.unread) {
    return readOrderExpression('a');
  }
  return dateExpression();
}

// Column 0 is UNINDEXED article_id; columns 1..6 are title, author, summary,
// content, feed_title, and category.
const WEIGHTED_BM25_EXPRESSION =
  'bm25(article_search, 0.0, 8.0, 2.0, 3.0, 1.5, 0.35, 0.25)';

function hybridRelevanceExpression(
  alias = 'a',
  scoreWatermark?: number,
): string {
  const rawLexical = `MAX(0.0, -(${WEIGHTED_BM25_EXPRESSION}))`;
  const normalizedLexical = `((${rawLexical}) / ((${rawLexical}) + 1.5))`;
  const boundedEffective = `MIN(100.0, MAX(0.0, ${effectiveScoreExpression(alias, scoreWatermark)}))`;
  return `(60.0 * ${normalizedLexical} + 0.4 * ${boundedEffective})`;
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function feedPredicateSql(): string {
  return `(
    CASE
      WHEN EXISTS (
        SELECT 1 FROM feeds f_exact
        WHERE LOWER(TRIM(f_exact.id)) = LOWER(TRIM(?))
      )
        THEN LOWER(TRIM(f.id)) = LOWER(TRIM(?))
      WHEN EXISTS (
        SELECT 1 FROM feeds f_exact
        WHERE LOWER(TRIM(COALESCE(f_exact.title, ''))) = LOWER(TRIM(?))
           OR LOWER(TRIM(f_exact.url)) = LOWER(TRIM(?))
           OR LOWER(TRIM(COALESCE(f_exact.site_url, ''))) = LOWER(TRIM(?))
      )
        THEN (
          LOWER(TRIM(COALESCE(f.title, ''))) = LOWER(TRIM(?))
          OR LOWER(TRIM(f.url)) = LOWER(TRIM(?))
          OR LOWER(TRIM(COALESCE(f.site_url, ''))) = LOWER(TRIM(?))
        )
      ELSE LOWER(COALESCE(f.title, '')) LIKE ? ESCAPE '\\'
    END
  )`;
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
    feedValue,
    feedValue,
    feedValue,
    feedValue,
    `%${escapeLikePattern(trimmedLower)}%`,
  );
}

function categoryPredicateSql(): string {
  return "(lower_category(COALESCE(f.category, '')) = lower_category(?) OR LOWER(COALESCE(a.categories, '')) LIKE ? ESCAPE '\\')";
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

function appendStructuredFilterPredicates(
  conds: string[],
  params: Array<string | number>,
  filters: SearchFilters,
): void {
  if (filters.feed) {
    conds.push(feedPredicateSql());
    pushFeedPredicateParams(params, filters.feed);
  }
  if (filters.excludeFeeds && filters.excludeFeeds.length > 0) {
    for (const feedVal of filters.excludeFeeds) {
      conds.push(`NOT ${feedPredicateSql()}`);
      pushFeedPredicateParams(params, feedVal);
    }
  }

  if (filters.category) {
    conds.push(categoryPredicateSql());
    pushCategoryPredicateParams(params, filters.category);
  }
  if (filters.excludeCategories && filters.excludeCategories.length > 0) {
    for (const catVal of filters.excludeCategories) {
      conds.push(`NOT ${categoryPredicateSql()}`);
      pushCategoryPredicateParams(params, catVal);
    }
  }

  if (filters.tags && filters.tags.length > 0) {
    for (const tagVal of filters.tags) {
      const normalizedTag = normalizeArticleTagKey(tagVal);
      if (!normalizedTag) continue;
      conds.push(
        'EXISTS (SELECT 1 FROM article_tags at WHERE at.article_id = a.id AND at.normalized_tag = ?)',
      );
      params.push(normalizedTag);
    }
  }
  if (filters.excludeTags && filters.excludeTags.length > 0) {
    for (const tagVal of filters.excludeTags) {
      const normalizedTag = normalizeArticleTagKey(tagVal);
      if (!normalizedTag) continue;
      conds.push(
        'NOT EXISTS (SELECT 1 FROM article_tags at WHERE at.article_id = a.id AND at.normalized_tag = ?)',
      );
      params.push(normalizedTag);
    }
  }

  if (filters.has && filters.has.length > 0) {
    for (const hasVal of filters.has) {
      switch (hasVal) {
        case 'audio':
        case 'video':
          conds.push('a.enclosure_kind = ?');
          params.push(hasVal);
          break;
        case 'comments':
          conds.push("TRIM(COALESCE(a.comments_url, '')) <> ''");
          break;
        case 'notes':
          conds.push("TRIM(COALESCE(a.note, '')) <> ''");
          break;
        case 'highlights':
          conds.push(
            'EXISTS (SELECT 1 FROM article_highlights h WHERE h.article_id = a.id)',
          );
          break;
      }
    }
  }
  if (filters.excludeHas && filters.excludeHas.length > 0) {
    for (const hasVal of filters.excludeHas) {
      switch (hasVal) {
        case 'audio':
        case 'video':
          conds.push("COALESCE(a.enclosure_kind, '') <> ?");
          params.push(hasVal);
          break;
        case 'comments':
          conds.push("TRIM(COALESCE(a.comments_url, '')) = ''");
          break;
        case 'notes':
          conds.push("TRIM(COALESCE(a.note, '')) = ''");
          break;
        case 'highlights':
          conds.push(
            'NOT EXISTS (SELECT 1 FROM article_highlights h WHERE h.article_id = a.id)',
          );
          break;
      }
    }
  }

  if (filters.minutes && filters.minutes.length > 0) {
    if (!hasArticleReadingTimeColumn()) {
      conds.push('0 = 1');
    } else {
      for (const constraint of filters.minutes) {
        if (constraint.op === '..') {
          conds.push(
            '(a.reading_time_minutes IS NOT NULL AND a.reading_time_minutes >= ? AND a.reading_time_minutes <= ?)',
          );
          params.push(constraint.min, constraint.max);
        } else {
          conds.push(
            `(a.reading_time_minutes IS NOT NULL AND a.reading_time_minutes ${constraint.op} ?)`,
          );
          params.push(constraint.value);
        }
      }
    }
  }

  if (filters.url && filters.url.length > 0) {
    for (const urlVal of filters.url) {
      conds.push("LOWER(a.url) LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLikePattern(urlVal.trim().toLowerCase())}%`);
    }
  }
  if (filters.excludeUrl && filters.excludeUrl.length > 0) {
    for (const urlVal of filters.excludeUrl) {
      conds.push("LOWER(a.url) NOT LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLikePattern(urlVal.trim().toLowerCase())}%`);
    }
  }

  if (filters.domain && filters.domain.length > 0) {
    for (const domVal of filters.domain) {
      const normalizedDom = domVal.trim().toLowerCase();
      conds.push(
        `((${ARTICLE_URL_HOST_SQL}) = ? OR (${ARTICLE_URL_HOST_SQL}) LIKE ? ESCAPE '\\')`,
      );
      params.push(normalizedDom, `%.${escapeLikePattern(normalizedDom)}`);
    }
  }
  if (filters.excludeDomain && filters.excludeDomain.length > 0) {
    for (const domVal of filters.excludeDomain) {
      const normalizedDom = domVal.trim().toLowerCase();
      conds.push(
        `NOT ((${ARTICLE_URL_HOST_SQL}) = ? OR (${ARTICLE_URL_HOST_SQL}) LIKE ? ESCAPE '\\')`,
      );
      params.push(normalizedDom, `%.${escapeLikePattern(normalizedDom)}`);
    }
  }

  if (filters.before !== undefined) {
    conds.push(`${dateExpression()} < ?`);
    params.push(filters.before);
  }
  if (filters.after !== undefined) {
    conds.push(`${dateExpression()} >= ?`);
    params.push(filters.after);
  }
}

type QueryParts = {
  from: string;
  where: string;
  params: Array<string | number>;
  hasPositiveFts: boolean;
};

export type SearchFilterClauses = {
  searchJoin: string;
  whereParts: string[];
  params: Array<string | number>;
  hasPositiveFts: boolean;
};

function resolveStandaloneNegation(parsed: ParsedSearchQuery): string | null {
  if (parsed.standaloneNegation !== undefined) {
    return parsed.standaloneNegation;
  }
  return parsed.text ? extractStandaloneNegation(parsed.text) : null;
}

export function appendSearchFilterClauses(
  parsed: ParsedSearchQuery,
  options: {
    anchorArticleId?: string;
    includeUnreadArticleId?: string;
    constrainToVisibleStream?: boolean;
  } = {},
): SearchFilterClauses {
  const {
    anchorArticleId,
    includeUnreadArticleId,
    constrainToVisibleStream = false,
  } = options;
  const unreadAnchorId = anchorArticleId ?? includeUnreadArticleId;
  const { filters } = parsed;
  const params: Array<string | number> = [];
  const whereParts: string[] = [];
  const standaloneNegation = resolveStandaloneNegation(parsed);
  const hasPositiveFts = hasPositiveSearchTerms(parsed);
  const searchJoin = hasPositiveFts
    ? 'JOIN article_search ON article_search.article_id = a.id'
    : '';

  if (hasPositiveFts) {
    whereParts.push('article_search MATCH ?');
    params.push(parsed.text);
  } else if (standaloneNegation) {
    whereParts.push(
      'NOT EXISTS (SELECT 1 FROM article_search WHERE article_search.article_id = a.id AND article_search MATCH ?)',
    );
    params.push(standaloneNegation);
  }

  appendStructuredFilterPredicates(whereParts, params, filters);

  if (filters.unread) {
    if (unreadAnchorId && !filters.read) {
      whereParts.push('(a.read = 0 OR a.id = ?)');
      params.push(unreadAnchorId);
    } else {
      whereParts.push('a.read = 0');
    }
  }
  if (filters.read) {
    if (anchorArticleId && !filters.unread) {
      whereParts.push('(a.read = 1 OR a.id = ?)');
      params.push(anchorArticleId);
    } else {
      whereParts.push('a.read = 1');
    }
  }
  if (filters.saved) {
    if (anchorArticleId) {
      whereParts.push('(a.saved = 1 OR a.id = ?)');
      params.push(anchorArticleId);
    } else {
      whereParts.push('a.saved = 1');
    }
  }
  if (filters.excludeHidden) {
    if (anchorArticleId) {
      whereParts.push('(a.hidden = 0 OR a.id = ?)');
      params.push(anchorArticleId);
    } else {
      whereParts.push('a.hidden = 0');
    }
  }
  if (constrainToVisibleStream) {
    if (
      !filters.feed &&
      !filters.saved &&
      !filters.hidden &&
      !filters.rejected
    ) {
      whereParts.push('f.enabled = 1');
    }
    // Hidden/rejected articles are discoverable through an explicit state filter,
    // saved bookmarks remain findable under is:saved even if previously hidden,
    // and read stories hidden solely via automatic hide_on_open remain searchable
    // in default keyword and is:read queries.
    if (!filters.hidden && !filters.rejected && !filters.saved) {
      whereParts.push('a.cleared_at IS NULL');
      if (anchorArticleId) {
        whereParts.push(
          '(COALESCE(a.rejected, 0) = 0 OR a.id = ?)',
          '(a.thumbs_down = 0 OR a.id = ?)',
        );
        params.push(anchorArticleId, anchorArticleId);
      } else {
        whereParts.push('a.rejected = 0', 'a.thumbs_down = 0');
      }

      if (!filters.excludeHidden) {
        const unreadOnly = Boolean(filters.unread && !filters.read);
        if (anchorArticleId) {
          if (unreadOnly) {
            whereParts.push('(a.hidden = 0 OR a.id = ?)');
            params.push(anchorArticleId);
          } else {
            whereParts.push(
              `(a.hidden = 0 OR (a.read = 1 AND ${buildPureHideOnOpenWhereClause('a')}) OR a.id = ?)`,
            );
            params.push(anchorArticleId);
          }
        } else if (unreadOnly) {
          whereParts.push('a.hidden = 0');
        } else {
          whereParts.push(
            `(a.hidden = 0 OR (a.read = 1 AND ${buildPureHideOnOpenWhereClause('a')}))`,
          );
        }
      }
    }
  }
  if (filters.hidden) {
    if (anchorArticleId) {
      whereParts.push(
        '((a.hidden = 1 AND (a.cleared_at IS NULL OR a.saved = 1)) OR a.id = ?)',
      );
      params.push(anchorArticleId);
    } else {
      whereParts.push(
        '(a.hidden = 1 AND (a.cleared_at IS NULL OR a.saved = 1))',
      );
    }
  }
  if (filters.rejected) {
    if (anchorArticleId) {
      whereParts.push(
        '(((a.rejected = 1 OR a.thumbs_down = 1) AND (a.cleared_at IS NULL OR a.saved = 1)) OR a.id = ?)',
      );
      params.push(anchorArticleId);
    } else {
      whereParts.push(
        '((a.rejected = 1 OR a.thumbs_down = 1) AND (a.cleared_at IS NULL OR a.saved = 1))',
      );
    }
  }

  return { searchJoin, whereParts, params, hasPositiveFts };
}

function buildQueryParts(
  parsed: ParsedSearchQuery,
  anchorArticleId?: string,
): QueryParts {
  const clauses = appendSearchFilterClauses(parsed, {
    anchorArticleId,
    constrainToVisibleStream: true,
  });
  const from = clauses.searchJoin
    ? `FROM articles a JOIN feeds f ON f.id = a.feed_id ${clauses.searchJoin}`
    : 'FROM articles a JOIN feeds f ON f.id = a.feed_id';

  return {
    from,
    where: ['1 = 1', ...clauses.whereParts].join(' AND '),
    params: clauses.params,
    hasPositiveFts: clauses.hasPositiveFts,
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
  a.categories, a.published_at, a.fetched_at, a.read, a.saved, a.snoozed_until,
  a.hidden, a.thumbs_up, a.boosted, a.thumbs_down, a.rejected,
  a.read_at, a.saved_at, a.hidden_at, a.rejected_at, a.state_version,
  a.heuristic_score, a.combined_score,
  f.title AS feed_title, f.url AS feed_url, f.category AS feed_category,
  f.open_mode AS feed_open_mode
`;

function baseArticleColumnsSql(db: Database.Database): string {
  return `${BASE_ARTICLE_COLUMNS}, ${readingTimeSelectExpression(db, 'a')}`;
}

const HIGHLIGHT_START = '\uFDD0';
const HIGHLIGHT_END = '\uFDD1';
const HIGHLIGHT_PAIR_PATTERN = /\uFDD0([^\uFDD0\uFDD1]*)\uFDD1/g;

const FTS_HIGHLIGHT_COLUMNS = `
  highlight(article_search, 1, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS title_highlight,
  highlight(article_search, 2, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS author_highlight,
  snippet(article_search, 3, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}', '…', 32) AS summary_highlight,
  snippet(article_search, 4, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}', '…', 32) AS content_highlight,
  highlight(article_search, 5, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS feed_title_highlight,
  highlight(article_search, 6, '${HIGHLIGHT_START}', '${HIGHLIGHT_END}') AS category_highlight
`;

const NULL_HIGHLIGHT_COLUMNS = `
  NULL AS title_highlight,
  NULL AS author_highlight,
  NULL AS summary_highlight,
  NULL AS content_highlight,
  NULL AS feed_title_highlight,
  NULL AS category_highlight
`;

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

function toSearchArticle(
  row: Record<string, unknown>,
  hideOnOpen = false,
  hideReason: ArticleHideReason | null = null,
  matchedFeatures?: AutoHideAttributionFeature[],
): SearchArticle {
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
    snoozedUntil: (row.snoozed_until as number | null) ?? null,
    hidden: Number(row.hidden),
    hideOnOpen,
    hideReason,
    ...(matchedFeatures && matchedFeatures.length > 0
      ? { matchedFeatures }
      : {}),
    thumbsUp: Number(row.thumbs_up),
    boosted: Number(row.boosted || 0),
    thumbsDown: Number(row.thumbs_down),
    rejected: Number(row.rejected || row.thumbs_down),
    readAt: (row.read_at as number | null) ?? null,
    savedAt: (row.saved_at as number | null) ?? null,
    hiddenAt: (row.hidden_at as number | null) ?? null,
    rejectedAt: (row.rejected_at as number | null) ?? null,
    stateVersion: Number(row.state_version || 0),
    heuristicScore: (row.heuristic_score as number | null) ?? null,
    combinedScore: (row.combined_score as number | null) ?? null,
    readingTimeMinutes: normalizeReadingTimeMinutes(row.reading_time_minutes),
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

export type SearchMatchCounts = {
  unreadCount: number;
  totalCount: number;
};

export type BatchCountOptions = {
  includeTotal?: boolean;
  includeReadOnlyTotal?: boolean;
};

export type BuiltBatchCountQuery = {
  sql: string;
  params: Array<string | number>;
};

const MAX_QUERIES_PER_BATCH = 400;

function isReadOnlyParsedQuery(parsed: ParsedSearchQuery): boolean {
  return Boolean(parsed.filters.read && !parsed.filters.unread);
}

function buildBatchCountBaseConditions(
  parsed: ParsedSearchQuery,
  exprParams: Array<string | number>,
  positiveFtsMap: Map<string, string>,
  negatedFtsMap: Map<string, string>,
): string[] {
  const conds: string[] = [];
  if (parsed.text) {
    const standaloneNegation = resolveStandaloneNegation(parsed);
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
  appendStructuredFilterPredicates(conds, exprParams, parsed.filters);
  return conds;
}

export function buildBatchCountQuery(
  queries: ParsedSearchQuery[],
  options: BatchCountOptions = {},
): BuiltBatchCountQuery {
  if (queries.length === 0) {
    return { sql: 'SELECT 1 WHERE 0', params: [] };
  }

  const includeTotal = options.includeTotal ?? true;
  const includeReadOnlyTotal = Boolean(options.includeReadOnlyTotal);
  const needAnyTotal =
    includeTotal ||
    (includeReadOnlyTotal && queries.some((q) => isReadOnlyParsedQuery(q)));

  const positiveFtsMap = new Map<string, string>();
  const negatedFtsMap = new Map<string, string>();
  const cteDefs: string[] = [];
  const cteParams: Array<string | number> = [];

  for (const parsed of queries) {
    if (!parsed.text) continue;
    const standaloneNegation = resolveStandaloneNegation(parsed);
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
  const alwaysUnread = needAnyTotal
    ? queries.every((q) => Boolean(q.filters.unread && !q.filters.read))
    : true;
  const alwaysVisible = queries.every(
    (q) => !q.filters.hidden && !q.filters.rejected && !q.filters.saved,
  );
  const alwaysNotRejected = needAnyTotal
    ? false
    : queries.every((q) => !q.filters.rejected);
  const alwaysEnabledFeed = queries.every(
    (q) =>
      !q.filters.feed &&
      !q.filters.saved &&
      !q.filters.hidden &&
      !q.filters.rejected,
  );

  if (alwaysUnread) outerWhere.push('a.read = 0');
  if (alwaysVisible) {
    outerWhere.push(
      alwaysUnread
        ? 'a.hidden = 0'
        : `a.cleared_at IS NULL AND (a.hidden = 0 OR (a.read = 1 AND ${buildPureHideOnOpenWhereClause('a')}))`,
    );
  }
  if (alwaysNotRejected) {
    outerWhere.push('a.rejected = 0', 'a.thumbs_down = 0');
  }
  if (alwaysEnabledFeed) outerWhere.push('f.enabled = 1');

  const withPrefix = cteDefs.length > 0 ? `WITH ${cteDefs.join(', ')}\n` : '';
  const whereClause =
    outerWhere.length > 0 ? `\nWHERE ${outerWhere.join(' AND ')}` : '';
  const exprParams: Array<string | number> = [];

  if (!needAnyTotal) {
    const selectCols = queries.map((parsed, index) => {
      const { filters } = parsed;
      if (filters.read) {
        return `0 AS u_${index}`;
      }
      const conds = buildBatchCountBaseConditions(
        parsed,
        exprParams,
        positiveFtsMap,
        negatedFtsMap,
      );
      if (!alwaysUnread) conds.push('a.read = 0');
      if (filters.saved) conds.push('a.saved = 1');
      if (!filters.feed && !filters.saved && !alwaysEnabledFeed) {
        conds.push('f.enabled = 1');
      }
      if (filters.hidden) {
        conds.push('a.hidden = 1', '(a.cleared_at IS NULL OR a.saved = 1)');
      } else if (
        filters.excludeHidden ||
        (!filters.rejected && !filters.saved && !alwaysVisible)
      ) {
        conds.push('a.hidden = 0');
      }
      if (filters.rejected) {
        conds.push(
          '(a.rejected = 1 OR a.thumbs_down = 1)',
          '(a.cleared_at IS NULL OR a.saved = 1)',
        );
      } else if (!alwaysNotRejected) {
        conds.push('a.rejected = 0 AND a.thumbs_down = 0');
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
    'a.rejected AS rejected_flag',
    'a.thumbs_down AS thumbs_down_flag',
    'f.enabled AS feed_enabled',
  ];
  const innerMatchCols = queries.map((parsed, index) => {
    const { filters } = parsed;
    const conds = buildBatchCountBaseConditions(
      parsed,
      exprParams,
      positiveFtsMap,
      negatedFtsMap,
    );
    if (filters.unread && !alwaysUnread) conds.push('a.read = 0');
    if (filters.read) conds.push('a.read = 1');
    if (filters.saved) conds.push('a.saved = 1');
    if (
      !filters.feed &&
      !filters.saved &&
      !filters.hidden &&
      !filters.rejected &&
      !alwaysEnabledFeed
    ) {
      conds.push('f.enabled = 1');
    }
    if (filters.excludeHidden) {
      conds.push('a.hidden = 0');
      if (
        !filters.hidden &&
        !filters.rejected &&
        !filters.saved &&
        !alwaysVisible &&
        !alwaysUnread
      ) {
        conds.push('a.cleared_at IS NULL');
      }
    } else if (
      !filters.hidden &&
      !filters.rejected &&
      !filters.saved &&
      !alwaysVisible
    ) {
      conds.push(
        alwaysUnread
          ? 'a.hidden = 0'
          : `a.cleared_at IS NULL AND (a.hidden = 0 OR (a.read = 1 AND ${buildPureHideOnOpenWhereClause('a')}))`,
      );
    }
    if (filters.hidden) {
      conds.push('a.hidden = 1', '(a.cleared_at IS NULL OR a.saved = 1)');
    }
    if (filters.rejected) {
      conds.push(
        '(a.rejected = 1 OR a.thumbs_down = 1)',
        '(a.cleared_at IS NULL OR a.saved = 1)',
      );
    }

    const matchExpr =
      conds.length > 0
        ? `CASE WHEN ${conds.join(' AND ')} THEN 1 ELSE 0 END`
        : '1';
    return `${matchExpr} AS m_${index}`;
  });

  const outerSelectCols = queries.flatMap((parsed, index) => {
    const { filters } = parsed;
    const shouldEmitTotal =
      includeTotal || (includeReadOnlyTotal && isReadOnlyParsedQuery(parsed));
    const totalCol = shouldEmitTotal
      ? `COALESCE(SUM(m_${index}), 0) AS t_${index}`
      : `0 AS t_${index}`;
    if (filters.read) {
      return [totalCol, `0 AS u_${index}`];
    }
    const unreadExtra: string[] = [`m_${index} = 1`];
    if (!filters.unread && !alwaysUnread) unreadExtra.push('read_flag = 0');
    if (
      !filters.feed &&
      !filters.saved &&
      !alwaysEnabledFeed &&
      (filters.hidden || filters.rejected)
    ) {
      unreadExtra.push('feed_enabled = 1');
    }
    if (!filters.rejected && !alwaysNotRejected) {
      unreadExtra.push('rejected_flag = 0 AND thumbs_down_flag = 0');
    }
    if (
      !filters.hidden &&
      !filters.rejected &&
      !filters.saved &&
      !filters.excludeHidden
    ) {
      unreadExtra.push('hidden_flag = 0');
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
  const includeReadOnlyTotal = Boolean(options.includeReadOnlyTotal);
  const db = getDb();
  const results: SearchMatchCounts[] = [];

  for (
    let offset = 0;
    offset < queries.length;
    offset += MAX_QUERIES_PER_BATCH
  ) {
    const chunk = queries.slice(offset, offset + MAX_QUERIES_PER_BATCH);
    const built = buildBatchCountQuery(chunk, {
      includeTotal,
      includeReadOnlyTotal,
    });
    const row = db.prepare(built.sql).get(...built.params) as
      Record<string, number | null> | undefined;
    for (let index = 0; index < chunk.length; index += 1) {
      const wantTotal =
        includeTotal ||
        (includeReadOnlyTotal && isReadOnlyParsedQuery(chunk[index]));
      results.push({
        unreadCount: Number(row?.[`u_${index}`] ?? 0),
        totalCount: wantTotal ? Number(row?.[`t_${index}`] ?? 0) : 0,
      });
    }
  }

  return results;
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

  const isOldest = sort === 'oldest';
  const chronoDirection = isOldest ? 'ASC' : 'DESC';
  const chronoCursorWhere = decodedCursor
    ? isOldest
      ? ` AND ${expression} >= ? AND (${expression}, a.id) > (?, ?)`
      : ` AND ${expression} <= ? AND (${expression}, a.id) < (?, ?)`
    : '';
  const chronoCursorParams = decodedCursor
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
  const currentScoreWatermark =
    sort === 'relevance' ? getScoreHistoryWatermark(db) : undefined;
  const snapshotShId =
    sort === 'relevance'
      ? decodedCursor
        ? decodedCursor.shId
        : currentScoreWatermark
      : undefined;
  const scoreWatermark =
    sort === 'relevance' &&
    decodedCursor &&
    isNonNegativeSafeInt(snapshotShId) &&
    currentScoreWatermark !== undefined &&
    currentScoreWatermark > snapshotShId
      ? snapshotShId
      : undefined;

  const totalWhere =
    sort === 'relevance' ? `${parts.where} AND a.fetched_at <= ?` : parts.where;
  const totalParams =
    sort === 'relevance' ? [...parts.params, snapshotAt] : parts.params;
  const totalRow = options.cursor
    ? null
    : (db
        .prepare(`SELECT COUNT(*) AS total ${parts.from} WHERE ${totalWhere}`)
        .get(...totalParams) as { total: number });

  // Defer highlight() and snippet() evaluation until after LIMIT so FTS5 only
  // formats the paginated page rather than every matched row entering ORDER BY.
  let rows: Record<string, unknown>[];
  if (parts.hasPositiveFts) {
    if (sort === 'relevance') {
      const scoreExpr = hybridRelevanceExpression('a', scoreWatermark);
      rows = db
        .prepare(
          `WITH scored AS MATERIALIZED (
             SELECT article_search.rowid AS search_rowid,
                    a.id,
                    ${scoreExpr} AS relevance,
                    ${expression} AS effective_date
             ${parts.from}
             WHERE ${parts.where} AND a.fetched_at <= ?
           ),
           matched AS (
             SELECT search_rowid, id, relevance, effective_date
             FROM scored
             ${relevanceCursorWhere}
             ORDER BY relevance DESC, effective_date DESC, id DESC
             LIMIT ?
           )
           SELECT ${baseArticleColumnsSql(db)},
                  ${FTS_HIGHLIGHT_COLUMNS},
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
          snapshotAt,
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
             WHERE ${parts.where}${chronoCursorWhere}
             ORDER BY effective_date ${chronoDirection}, a.id ${chronoDirection}
             LIMIT ?
           )
           SELECT ${baseArticleColumnsSql(db)},
                  ${FTS_HIGHLIGHT_COLUMNS},
                  NULL AS relevance,
                  m.effective_date AS effective_date
           FROM matched m
           JOIN articles a ON a.id = m.id
           JOIN feeds f ON f.id = a.feed_id
           JOIN article_search ON article_search.rowid = m.search_rowid
           WHERE article_search MATCH ?
           ORDER BY m.effective_date ${chronoDirection}, a.id ${chronoDirection}`,
        )
        .all(
          ...parts.params,
          ...chronoCursorParams,
          limit + 1,
          parsed.text,
        ) as Record<string, unknown>[];
    }
  } else if (sort === 'relevance') {
    const scoreExpr = rankingScoreExpression('a', snapshotAt, scoreWatermark);
    rows = db
      .prepare(
        `WITH scored AS MATERIALIZED (
           SELECT a.id,
                  ${scoreExpr} AS relevance,
                  ${expression} AS effective_date
           ${parts.from}
           WHERE ${parts.where} AND a.fetched_at <= ?
         ),
         matched AS (
           SELECT id, relevance, effective_date
           FROM scored
           ${relevanceCursorWhere}
           ORDER BY relevance DESC, effective_date DESC, id DESC
           LIMIT ?
         )
         SELECT ${baseArticleColumnsSql(db)},
                ${NULL_HIGHLIGHT_COLUMNS},
                m.relevance AS relevance,
                m.effective_date AS effective_date
         FROM matched m
         JOIN articles a ON a.id = m.id
         JOIN feeds f ON f.id = a.feed_id
         ORDER BY m.relevance DESC, m.effective_date DESC, a.id DESC`,
      )
      .all(
        ...parts.params,
        snapshotAt,
        ...relevanceCursorParams,
        limit + 1,
      ) as Record<string, unknown>[];
  } else {
    const recentFrom = parts.from.replace(
      /^FROM\s+articles a JOIN feeds f\b/i,
      'FROM articles a CROSS JOIN feeds f',
    );
    rows = db
      .prepare(
        `WITH matched AS (
           SELECT a.id,
                  ${expression} AS effective_date
           ${recentFrom}
           WHERE ${parts.where}${chronoCursorWhere}
           ORDER BY effective_date ${chronoDirection}, a.id ${chronoDirection}
           LIMIT ?
         )
         SELECT ${baseArticleColumnsSql(db)},
                ${NULL_HIGHLIGHT_COLUMNS},
                NULL AS relevance,
                m.effective_date AS effective_date
         FROM matched m
         JOIN articles a ON a.id = m.id
         JOIN feeds f ON f.id = a.feed_id
         ORDER BY m.effective_date ${chronoDirection}, a.id ${chronoDirection}`,
      )
      .all(...parts.params, ...chronoCursorParams, limit + 1) as Record<
      string,
      unknown
    >[];
  }

  const hasMore = rows.length > limit;
  const resultRows = hasMore ? rows.slice(0, limit) : rows;
  const pureHideOnOpenCandidates = resultRows
    .filter(
      (row) =>
        Boolean(row.read) &&
        Boolean(row.hidden) &&
        !row.rejected &&
        !row.thumbs_down,
    )
    .map((row) => String(row.id));
  const pureHideOnOpenIds =
    pureHideOnOpenCandidates.length > 0
      ? getPureHideOnOpenArticleIds(pureHideOnOpenCandidates, db)
      : new Set<string>();
  const hiddenReasonCandidateIds = resultRows
    .filter(
      (row) =>
        Boolean(row.hidden) ||
        Boolean(row.rejected) ||
        Boolean(row.thumbs_down),
    )
    .map((row) => String(row.id));
  const hideReasonsMap =
    hiddenReasonCandidateIds.length > 0
      ? getArticleHideReasonsMap(hiddenReasonCandidateIds, db)
      : new Map<string, ArticleHideReason | null>();
  const preferenceHiddenIds = hiddenReasonCandidateIds.filter(
    (id) => hideReasonsMap.get(id) === 'preference_model',
  );
  const attributionByArticleId =
    preferenceHiddenIds.length > 0
      ? resolveAutoHideAttributionForArticles(db, preferenceHiddenIds)
      : new Map<string, AutoHideAttributionFeature[]>();
  const articles = resultRows.map((row) => {
    const id = String(row.id);
    const hideReason = hideReasonsMap.get(id) ?? null;
    const matchedFeatures =
      hideReason === 'preference_model'
        ? attributionByArticleId.get(id)
        : undefined;
    return toSearchArticle(
      row,
      pureHideOnOpenIds.has(id),
      hideReason,
      matchedFeatures,
    );
  });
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
          shId:
            sort === 'relevance' && isNonNegativeSafeInt(snapshotShId)
              ? snapshotShId
              : undefined,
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

function hadPriorSearchState(
  db: Database.Database,
  articleId: string,
  stateField: 'read' | 'saved' | 'hidden' | 'rejected',
): boolean {
  const historyExpr =
    stateField === 'rejected'
      ? "(json_extract(ash.before_state, '$.rejected') = 1 OR json_extract(ash.before_state, '$.thumbsDown') = 1)"
      : `json_extract(ash.before_state, '$.${stateField}') = 1`;
  const interactionTypes =
    stateField === 'rejected'
      ? "('thumbs_down', 'reject', 'unreject', 'unhide', 'restore')"
      : stateField === 'saved'
        ? "('save', 'unsave')"
        : stateField === 'hidden'
          ? "('hide', 'unhide', 'restore')"
          : "('read', 'unread', 'open')";

  const row = db
    .prepare(
      `
      SELECT
        EXISTS (
          SELECT 1
          FROM article_state_history ash
          WHERE ash.article_id = ?
            AND json_valid(ash.before_state) = 1
            AND ${historyExpr}
            AND ash.undone_at IS NULL
        ) AS had_history,
        EXISTS (
          SELECT 1
          FROM user_interactions ui
          WHERE ui.article_id = ?
            AND ui.interaction_type IN ${interactionTypes}
            AND ${ACTIVE_INTERACTION_PREDICATE}
        ) AS had_interaction
    `,
    )
    .get(articleId, articleId) as
    { had_history: number; had_interaction: number } | undefined;
  return Boolean(row?.had_history || row?.had_interaction);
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
    const db = options.db ?? getDb();
    const rawQuery = options.query || '';
    const parsed = parseSearchQuery(rawQuery);
    const liveParts = buildQueryParts(parsed);
    const anchoredParts = buildQueryParts(parsed, articleId);
    const rawSort = options.sort;
    const sort = resolveSearchSort(parsed, parseSearchSort(rawSort));
    const expression = sortDateExpression(parsed);

    const target = db
      .prepare(
        `
        SELECT ${expression} AS ts,
               a.read,
               a.saved,
               a.hidden,
               a.rejected,
               a.thumbs_down,
               a.cleared_at,
               CASE
                 WHEN a.read = 1 AND ${buildPureHideOnOpenWhereClause('a')} THEN 1
                 ELSE 0
               END AS is_pure_hide_on_open
        ${anchoredParts.from}
        WHERE a.id = ? AND ${anchoredParts.where}
      `,
      )
      .get(articleId, ...anchoredParts.params) as
      | {
          ts: number;
          read: number;
          saved: number;
          hidden: number;
          rejected: number;
          thumbs_down: number;
          cleared_at: number | null;
          is_pure_hide_on_open: number;
        }
      | undefined;
    if (!target) {
      return { previous: null, next: null };
    }

    const { filters } = parsed;
    if (
      (filters.unread && filters.read) ||
      (filters.hidden && filters.excludeHidden)
    ) {
      return { previous: null, next: null };
    }

    const requiresVisibleStream =
      filters.excludeHidden ||
      (!filters.hidden && !filters.rejected && !filters.saved);
    const allowsPureHideOnOpen =
      !filters.excludeHidden && !(filters.unread && !filters.read);
    const isHiddenWithoutExemption =
      Boolean(target.hidden) &&
      !(allowsPureHideOnOpen && Boolean(target.is_pure_hide_on_open));
    const isRejectedInVisibleStream =
      !filters.hidden &&
      !filters.rejected &&
      !filters.saved &&
      Boolean(target.rejected || target.thumbs_down);

    if (
      requiresVisibleStream &&
      (target.cleared_at !== null ||
        ((isHiddenWithoutExemption || isRejectedInVisibleStream) &&
          !hadPriorVisibleArticleState(db, articleId)))
    ) {
      return { previous: null, next: null };
    }
    if (
      filters.unread &&
      target.read &&
      !hadPriorUnreadArticleState(db, articleId)
    ) {
      return { previous: null, next: null };
    }
    if (
      filters.saved &&
      !target.saved &&
      !hadPriorSearchState(db, articleId, 'saved')
    ) {
      return { previous: null, next: null };
    }
    if (filters.hidden && target.cleared_at !== null && !target.saved) {
      return { previous: null, next: null };
    }
    if (
      filters.hidden &&
      !target.hidden &&
      !hadPriorSearchState(db, articleId, 'hidden')
    ) {
      return { previous: null, next: null };
    }
    if (filters.rejected && target.cleared_at !== null && !target.saved) {
      return { previous: null, next: null };
    }
    if (
      filters.rejected &&
      !target.rejected &&
      !target.thumbs_down &&
      !hadPriorSearchState(db, articleId, 'rejected')
    ) {
      return { previous: null, next: null };
    }
    if (
      filters.read &&
      !target.read &&
      !hadPriorSearchState(db, articleId, 'read')
    ) {
      return { previous: null, next: null };
    }

    if (sort === 'recent' && !liveParts.hasPositiveFts) {
      const fromWithoutKeyword = liveParts.from
        .replace(/^FROM\s+/i, '')
        .replace(
          /^articles a JOIN feeds f\b/i,
          'articles a CROSS JOIN feeds f',
        );
      return queryKeysetNeighbors(db, {
        fromClause: fromWithoutKeyword,
        whereClause: liveParts.where,
        whereParams: liveParts.params,
        sortExpr: expression,
        idExpr: 'a.id',
        targetSortValue: target.ts,
        articleId,
      });
    }

    const scoreWatermark =
      sort === 'relevance' &&
      target.read !== 0 &&
      hadPriorUnreadArticleState(db, articleId)
        ? resolvePreOpenScoreWatermark(db, articleId)
        : undefined;
    const scoreExpr =
      sort === 'relevance'
        ? anchoredParts.hasPositiveFts
          ? hybridRelevanceExpression('a', scoreWatermark)
          : rankingScoreExpression('a', Date.now(), scoreWatermark)
        : null;
    const matchedCte = scoreExpr
      ? `matched AS MATERIALIZED (
           SELECT a.id,
                  ${scoreExpr} AS relevance,
                  ${expression} AS effective_date
           ${anchoredParts.from}
           WHERE ${anchoredParts.where}
         )`
      : `matched AS (
           SELECT a.id,
                  ${expression} AS effective_date
           ${anchoredParts.from}
           WHERE ${anchoredParts.where}
         )`;
    const orderBy = scoreExpr
      ? 'relevance DESC, effective_date DESC, id DESC'
      : sort === 'oldest'
        ? 'effective_date ASC, id ASC'
        : 'effective_date DESC, id DESC';

    return queryWindowNeighbors(db, {
      withCtes: [matchedCte],
      fromClause: 'matched',
      orderBy,
      params: anchoredParts.params,
      articleId,
    });
  } catch {
    return { previous: null, next: null };
  }
}
