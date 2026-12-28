import crypto from 'node:crypto';
import { validateArticleTag } from '#lib/article-tags.ts';
import { normalizeCategory } from '#lib/category.ts';
import { quoteSearchTokenIfNeeded } from '#lib/search-query.ts';
import {
  normalizeSyndicationFormat,
  SYNDICATION_MIME_TYPES,
  type SyndicationFormat,
} from '#lib/syndication.ts';
import { sanitizeHtml } from '#lib/utils/format.ts';
import { getArticleTagsMap } from '#lib/server/article-tags.ts';
import {
  NO_REFERRER_POLICY,
  PRIVATE_NO_STORE_CACHE_CONTROL,
} from '#lib/server/auth/tokens.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  DigestQueryError,
  DigestSnapshotNotFoundError,
  getWeeklyDigestArticles,
  parseDigestQuery,
  projectDigestResponse,
} from '#lib/server/digest.ts';
import { parseJsonTextArray, stripHtml } from '#lib/server/normalization.ts';
import {
  buildGlobalStreamFilter,
  chronologicalOrderByClause,
  parseArticleSort,
  parseSavedArticleSort,
  queryGlobalArticlePage,
  rankingScoreExpression,
  savedOrderByClause,
} from '#lib/server/ranking.ts';
import {
  searchArticles,
  SearchQueryError,
  type SearchSort,
} from '#lib/server/search.ts';

const DEFAULT_FEED_LIMIT = 50;
const MAX_FEED_LIMIT = 100;
const EPOCH_FALLBACK_MS = 0;

export class SyndicationRequestError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'SyndicationRequestError';
    this.status = status;
  }
}

type SyndicationEntry = {
  id: string;
  url: string;
  externalUrl: string | null;
  title: string;
  author: string | null;
  feedTitle: string | null;
  summaryText: string;
  contentHtml: string;
  imageUrl: string | null;
  tags: string[];
  publishedAtMs: number;
  updatedAtMs: number;
};

export type SyndicationFeedModel = {
  streamKey: string;
  feedUrn: string;
  title: string;
  description: string;
  homePageUrl: string;
  selfUrl: string;
  lastModifiedSec: number;
  items: SyndicationEntry[];
};

type ArticleEnrichmentRow = {
  id: string;
  feed_id: string;
  url: string;
  external_url: string | null;
  title: string;
  author: string | null;
  summary: string | null;
  ai_summary: string | null;
  content: string | null;
  image_url: string | null;
  categories: string | null;
  published_at: number | null;
  fetched_at: number;
  saved_at: number | null;
  updated_at: number | null;
  feed_title: string | null;
  feed_category: string | null;
};

// Strip illegal XML 1.0 control characters (keeps \t, \n, \r).
function stripInvalidXmlChars(value: string): string {
  let clean = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd)
    ) {
      clean += value[i];
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        clean += value[i] + value[i + 1];
        i += 1;
      }
    }
  }
  return clean;
}

function escapeXml(value: string): string {
  return stripInvalidXmlChars(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeCdata(value: string): string {
  return stripInvalidXmlChars(value).replace(/]]>/g, ']]]]><![CDATA[>');
}

function parseFeedLimit(url: URL): number {
  const raw = url.searchParams.get('limit');
  if (raw === null || raw === '') return DEFAULT_FEED_LIMIT;
  if (!/^\d{1,4}$/.test(raw)) {
    throw new SyndicationRequestError('limit must be a positive integer', 400);
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new SyndicationRequestError('limit must be at least 1', 400);
  }
  return Math.min(MAX_FEED_LIMIT, parsed);
}

function redactTokenFromUrl(url: URL): string {
  const copy = new URL(url.toString());
  copy.searchParams.delete('token');
  return copy.toString();
}

function safeHttpUrl(
  candidate: string | null | undefined,
  fallbackOrigin: string,
  articleId: string,
): string {
  const trimmed = (candidate ?? '').trim();
  if (trimmed) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.toString();
      }
    } catch {
      // Fall back to internal reader URL below.
    }
  }
  return `${fallbackOrigin.replace(/\/+$/, '')}/articles/${encodeURIComponent(articleId)}`;
}

function buildEntryTags(
  feedTitle: string | null | undefined,
  feedCategory: string | null | undefined,
  rawCategories: string | null | undefined,
  extraTags: string[] = [],
  personalTags: string[] = [],
): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  const pushTag = (raw: string | null | undefined) => {
    const clean = stripInvalidXmlChars((raw ?? '').trim());
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    tags.push(clean);
  };

  for (const personal of personalTags) pushTag(personal);
  for (const extra of extraTags) pushTag(extra);
  pushTag(feedCategory);
  for (const cat of parseJsonTextArray(rawCategories)) {
    pushTag(cat);
  }
  pushTag(feedTitle);
  return tags;
}

function toSyndicationEntry(
  row: ArticleEnrichmentRow,
  origin: string,
  options: {
    briefingPrefixText?: string;
    extraTags?: string[];
    personalTags?: string[];
  } = {},
): SyndicationEntry {
  const url = safeHttpUrl(row.url, origin, row.id);
  const externalUrlRaw = (row.external_url ?? '').trim();
  let externalUrl: string | null = null;
  if (externalUrlRaw) {
    try {
      const parsedExt = new URL(externalUrlRaw);
      if (parsedExt.protocol === 'http:' || parsedExt.protocol === 'https:') {
        externalUrl = parsedExt.toString();
      }
    } catch {
      externalUrl = null;
    }
  }

  const imageRaw = (row.image_url ?? '').trim();
  let imageUrl: string | null = null;
  if (imageRaw) {
    try {
      const parsedImg = new URL(imageRaw);
      if (parsedImg.protocol === 'http:' || parsedImg.protocol === 'https:') {
        imageUrl = parsedImg.toString();
      }
    } catch {
      imageUrl = null;
    }
  }

  const baseSummary =
    stripHtml(row.ai_summary ?? '').trim() ||
    stripHtml(row.summary ?? '').trim() ||
    stripHtml(row.content ?? '')
      .trim()
      .slice(0, 320);

  const prefixText = stripInvalidXmlChars(
    (options.briefingPrefixText ?? '').trim(),
  );
  const summaryText = stripInvalidXmlChars(
    prefixText
      ? baseSummary
        ? `${prefixText} — ${baseSummary}`
        : prefixText
      : baseSummary,
  );

  const rawBodyHtml = (row.content ?? '').trim() || (row.summary ?? '').trim();
  let sanitizedBody = rawBodyHtml ? sanitizeHtml(rawBodyHtml, url).trim() : '';
  if (!sanitizedBody && baseSummary) {
    sanitizedBody = `<p>${escapeXml(baseSummary)}</p>`;
  }
  if (prefixText) {
    const prefixHtml = `<p><strong>${escapeXml(prefixText)}</strong></p>`;
    sanitizedBody = sanitizedBody
      ? `${prefixHtml}\n${sanitizedBody}`
      : prefixHtml;
  }

  const publishedAtMs = Number(row.published_at ?? row.fetched_at ?? 0) || 0;
  const updatedAtMs =
    Math.max(
      publishedAtMs,
      Number(row.updated_at ?? 0) || 0,
      Number(row.saved_at ?? 0) || 0,
    ) || publishedAtMs;

  const cleanTitle =
    stripInvalidXmlChars(stripHtml(row.title || 'Untitled').trim()) ||
    'Untitled';
  const cleanAuthor = stripInvalidXmlChars((row.author ?? '').trim()) || null;
  const cleanFeedTitle =
    stripInvalidXmlChars((row.feed_title ?? '').trim()) || null;

  return {
    id: row.id,
    url,
    externalUrl,
    title: cleanTitle,
    author: cleanAuthor,
    feedTitle: cleanFeedTitle,
    summaryText,
    contentHtml: stripInvalidXmlChars(sanitizedBody),
    imageUrl,
    tags: buildEntryTags(
      row.feed_title,
      row.feed_category,
      row.categories,
      options.extraTags,
      options.personalTags,
    ),
    publishedAtMs,
    updatedAtMs,
  };
}

function mapRowsToSyndicationEntries(
  rows: ArticleEnrichmentRow[],
  origin: string,
  db: ReturnType<typeof getDb>,
  getOptions?: (row: ArticleEnrichmentRow) => {
    briefingPrefixText?: string;
    extraTags?: string[];
  },
): SyndicationEntry[] {
  if (rows.length === 0) return [];
  const personalTagsMap = getArticleTagsMap(
    rows.map((row) => row.id),
    db,
  );
  return rows.map((row) => {
    const extra = getOptions ? getOptions(row) : {};
    return toSyndicationEntry(row, origin, {
      ...extra,
      personalTags: personalTagsMap.get(row.id) ?? [],
    });
  });
}

function fetchArticlesByIdsPreservingOrder(
  ids: string[],
): ArticleEnrichmentRow[] {
  if (ids.length === 0) return [];
  const db = getDb();
  const placeholders = ids.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT a.id, a.feed_id, a.url, a.external_url, a.title, a.author,
              a.summary, am.summary AS ai_summary, a.content, a.image_url,
              a.categories, a.published_at, a.fetched_at, a.saved_at, a.updated_at,
              f.title AS feed_title, f.category AS feed_category
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       LEFT JOIN article_ai_metadata am
         ON am.article_id = a.id AND am.analysis_status = 'ready'
       WHERE a.id IN (${placeholders})`,
    )
    .all(...ids) as ArticleEnrichmentRow[];

  const byId = new Map(rows.map((row) => [row.id, row]));
  const ordered: ArticleEnrichmentRow[] = [];
  for (const id of ids) {
    const found = byId.get(id);
    if (found) ordered.push(found);
  }
  return ordered;
}

function computeLastModifiedSec(
  items: SyndicationEntry[],
  fallbackMs = EPOCH_FALLBACK_MS,
): number {
  let maxMs = fallbackMs;
  for (const item of items) {
    if (item.updatedAtMs > maxMs) maxMs = item.updatedAtMs;
    if (item.publishedAtMs > maxMs) maxMs = item.publishedAtMs;
  }
  return Math.max(0, Math.floor(maxMs / 1000) * 1000);
}

export type ParsedSyndicationRoute = {
  stream: 'saved' | 'tag' | 'category' | 'search' | 'briefing';
  format: SyndicationFormat;
  pathTarget: string | null;
};

function stripFormatSuffix(
  segment: string,
  allowEmptyStem = false,
): {
  stem: string;
  format: SyndicationFormat | null;
} {
  const match = /^(.*)\.(rss|atom|json|xml)$/i.exec(segment);
  if (!match || (!allowEmptyStem && !match[1])) {
    return { stem: segment, format: null };
  }
  return {
    stem: match[1] ?? '',
    format: normalizeSyndicationFormat(match[2]),
  };
}

export function parseSyndicationRoute(
  rawStreamParam: string,
  url: URL,
): ParsedSyndicationRoute {
  const rawSegments = rawStreamParam
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean);

  if (rawSegments.length === 0) {
    throw new SyndicationRequestError('Unknown syndication stream', 404);
  }

  const queryFormatRaw = url.searchParams.get('format');
  let queryFormat: SyndicationFormat | null = null;
  if (queryFormatRaw !== null && queryFormatRaw !== '') {
    queryFormat = normalizeSyndicationFormat(queryFormatRaw);
    if (!queryFormat) {
      throw new SyndicationRequestError(
        'format must be rss, atom, or json',
        400,
      );
    }
  }

  let head = rawSegments[0]!;
  let pathTarget: string | null = null;
  let extFormat: SyndicationFormat | null;

  if (rawSegments.length === 1) {
    const stripped = stripFormatSuffix(head);
    head = stripped.stem;
    extFormat = stripped.format;
  } else {
    const headPreview = head.toLowerCase();
    if (
      rawSegments.length > 2 &&
      headPreview !== 'tag' &&
      headPreview !== 'tags'
    ) {
      throw new SyndicationRequestError('Unknown syndication stream', 404);
    }
    const targetSegment =
      rawSegments.length > 2 ? rawSegments.slice(1).join('/') : rawSegments[1]!;
    const strippedTarget = stripFormatSuffix(targetSegment, true);
    pathTarget = strippedTarget.stem;
    extFormat = strippedTarget.format;
  }

  const headLower = head.toLowerCase();
  let stream: ParsedSyndicationRoute['stream'];
  if (headLower === 'saved') {
    if (pathTarget !== null) {
      throw new SyndicationRequestError('Unknown syndication stream', 404);
    }
    stream = 'saved';
  } else if (headLower === 'tag' || headLower === 'tags') {
    stream = 'tag';
  } else if (headLower === 'category' || headLower === 'categories') {
    stream = 'category';
  } else if (headLower === 'search' || headLower === 'searches') {
    stream = 'search';
  } else if (headLower === 'briefing' || headLower === 'digest') {
    if (pathTarget !== null) {
      throw new SyndicationRequestError('Unknown syndication stream', 404);
    }
    stream = 'briefing';
  } else {
    throw new SyndicationRequestError('Unknown syndication stream', 404);
  }

  const format: SyndicationFormat = queryFormat ?? extFormat ?? 'rss';
  return { stream, format, pathTarget };
}

export async function resolveSyndicationFeed(
  parsedRoute: ParsedSyndicationRoute,
  url: URL,
  signal?: AbortSignal,
): Promise<SyndicationFeedModel> {
  const db = getDb();
  const origin = url.origin;
  const selfUrl = redactTokenFromUrl(url);
  const limit = parseFeedLimit(url);

  if (parsedRoute.stream === 'saved') {
    const feedId = url.searchParams.get('feedId')?.trim() || null;
    const rawTag = url.searchParams.get('tag');
    let tagLabel: string | null = null;
    let tagKey: string | null = null;
    if (rawTag !== null && rawTag.trim() !== '') {
      const validatedTag = validateArticleTag(rawTag);
      if (!validatedTag.ok) {
        throw new SyndicationRequestError(validatedTag.error, 400);
      }
      tagLabel = validatedTag.value.tag;
      tagKey = validatedTag.value.normalizedTag;
    }
    const unreadOnly = url.searchParams.get('unread') === '1';
    const sort = parseSavedArticleSort(url.searchParams.get('sort'));
    const params: unknown[] = [];
    let where = unreadOnly ? 'a.saved = 1 AND +a.read = 0' : 'a.saved = 1';
    if (feedId) {
      where += ' AND a.feed_id = ?';
      params.push(feedId);
    }
    if (tagKey) {
      where +=
        ' AND EXISTS (SELECT 1 FROM article_tags at WHERE at.article_id = a.id AND at.normalized_tag = ?)';
      params.push(tagKey);
    }
    const rows = db
      .prepare(
        `SELECT a.id, a.feed_id, a.url, a.external_url, a.title, a.author,
                a.summary, am.summary AS ai_summary, a.content, a.image_url,
                a.categories, a.published_at, a.fetched_at, a.saved_at, a.updated_at,
                f.title AS feed_title, f.category AS feed_category
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         LEFT JOIN article_ai_metadata am
           ON am.article_id = a.id AND am.analysis_status = 'ready'
         WHERE ${where}
         ORDER BY ${savedOrderByClause('a', sort)}
         LIMIT ?`,
      )
      .all(...params, limit) as ArticleEnrichmentRow[];

    const items = mapRowsToSyndicationEntries(rows, origin, db);
    const streamKeyParts = ['saved'];
    if (feedId) streamKeyParts.push(`feed:${feedId}`);
    if (tagKey) streamKeyParts.push(`tag:${tagKey}`);
    if (unreadOnly) streamKeyParts.push('unread:1');
    if (sort !== 'newest') streamKeyParts.push(`sort:${sort}`);
    const homeParams = new URLSearchParams();
    if (tagLabel) homeParams.set('tag', tagLabel);
    if (unreadOnly) homeParams.set('unread', '1');
    if (sort !== 'newest') homeParams.set('sort', sort);
    const homeQs = homeParams.toString();
    const feedUrnParts = ['urn:feed-me-maybe:syndication:saved'];
    if (feedId) feedUrnParts.push(feedId);
    if (tagKey) feedUrnParts.push(`tag:${encodeURIComponent(tagKey)}`);
    return {
      streamKey: streamKeyParts.join(':'),
      feedUrn: feedUrnParts.join(':'),
      title: tagLabel
        ? `Feed Me Maybe · Saved Articles (#${tagLabel})`
        : 'Feed Me Maybe · Saved Articles',
      description: tagLabel
        ? `Curated saved bookmarks tagged #${tagLabel} from Feed Me Maybe.`
        : 'Curated saved bookmarks from Feed Me Maybe.',
      homePageUrl: homeQs ? `${origin}/saved?${homeQs}` : `${origin}/saved`,
      selfUrl,
      lastModifiedSec: computeLastModifiedSec(items),
      items,
    };
  }

  if (parsedRoute.stream === 'tag') {
    const rawTag = url.searchParams.get('tag') ?? parsedRoute.pathTarget ?? '';
    const validatedTag = validateArticleTag(rawTag);
    if (!validatedTag.ok) {
      throw new SyndicationRequestError(validatedTag.error, 400);
    }
    const { tag: tagLabel, normalizedTag: tagKey } = validatedTag.value;
    const rawSort = url.searchParams.get('sort');
    const sort = rawSort ? parseArticleSort(rawSort) : 'newest';
    const unreadOnly = url.searchParams.get('unread') === '1';

    const { whereClause, params } = buildGlobalStreamFilter({
      unreadOnly,
    });
    const orderBy =
      sort === 'ranked'
        ? `${rankingScoreExpression('a')} DESC, ${chronologicalOrderByClause('newest', 'a')}`
        : chronologicalOrderByClause(sort, 'a');

    const rows = db
      .prepare(
        `SELECT a.id, a.feed_id, a.url, a.external_url, a.title, a.author,
                a.summary, am.summary AS ai_summary, a.content, a.image_url,
                a.categories, a.published_at, a.fetched_at, a.saved_at, a.updated_at,
                f.title AS feed_title, f.category AS feed_category
         FROM articles a
         JOIN article_tags at ON at.article_id = a.id
         JOIN feeds f ON f.id = a.feed_id
         LEFT JOIN article_ai_metadata am
           ON am.article_id = a.id AND am.analysis_status = 'ready'
         WHERE at.normalized_tag = ? AND f.enabled = 1 AND (${whereClause})
         ORDER BY ${orderBy}
         LIMIT ?`,
      )
      .all(tagKey, ...params, limit) as ArticleEnrichmentRow[];

    const items = mapRowsToSyndicationEntries(rows, origin, db);
    const homeParams = new URLSearchParams({
      q: `tag:${quoteSearchTokenIfNeeded(tagLabel)}`,
    });
    return {
      streamKey: `tag:${tagKey}:sort:${sort}:unread:${unreadOnly ? 1 : 0}`,
      feedUrn: `urn:feed-me-maybe:syndication:tag:${encodeURIComponent(tagKey)}`,
      title: `Feed Me Maybe · #${tagLabel}`,
      description: `Articles tagged #${tagLabel} from Feed Me Maybe.`,
      homePageUrl: `${origin}/search?${homeParams.toString()}`,
      selfUrl,
      lastModifiedSec: computeLastModifiedSec(items),
      items,
    };
  }

  if (parsedRoute.stream === 'category') {
    const rawCategory =
      url.searchParams.get('category') ??
      url.searchParams.get('name') ??
      parsedRoute.pathTarget ??
      '';
    const category = normalizeCategory(rawCategory);
    if (!category) {
      throw new SyndicationRequestError('category is required', 400);
    }

    const rawSort = url.searchParams.get('sort');
    const sort = rawSort ? parseArticleSort(rawSort) : 'newest';
    const unreadOnly = url.searchParams.get('unread') === '1';

    let rows: ArticleEnrichmentRow[];
    if (sort === 'ranked') {
      const page = queryGlobalArticlePage(db, {
        category,
        unreadOnly,
        sort: 'ranked',
        limit,
        offset: 0,
      });
      rows = fetchArticlesByIdsPreservingOrder(
        page.articles.map((article) => String(article.id)),
      );
    } else {
      const { whereClause, params } = buildGlobalStreamFilter({
        category,
        unreadOnly,
      });
      rows = db
        .prepare(
          `SELECT a.id, a.feed_id, a.url, a.external_url, a.title, a.author,
                  a.summary, am.summary AS ai_summary, a.content, a.image_url,
                  a.categories, a.published_at, a.fetched_at, a.saved_at, a.updated_at,
                  f.title AS feed_title, f.category AS feed_category
           FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           LEFT JOIN article_ai_metadata am
             ON am.article_id = a.id AND am.analysis_status = 'ready'
           WHERE f.enabled = 1 AND (${whereClause})
           ORDER BY ${chronologicalOrderByClause(sort, 'a')}
           LIMIT ?`,
        )
        .all(...params, limit) as ArticleEnrichmentRow[];
    }

    const items = mapRowsToSyndicationEntries(rows, origin, db);
    return {
      streamKey: `category:${category.toLowerCase()}:sort:${sort}:unread:${unreadOnly ? 1 : 0}`,
      feedUrn: `urn:feed-me-maybe:syndication:category:${encodeURIComponent(category.toLowerCase())}`,
      title: `Feed Me Maybe · ${category}`,
      description: `Curated "${category}" stream from Feed Me Maybe.`,
      homePageUrl: `${origin}/?category=${encodeURIComponent(category)}`,
      selfUrl,
      lastModifiedSec: computeLastModifiedSec(items),
      items,
    };
  }

  if (parsedRoute.stream === 'search') {
    const searchId = (
      url.searchParams.get('id') ??
      parsedRoute.pathTarget ??
      ''
    ).trim();
    const rawSortParam = url.searchParams.get('sort');
    if (
      rawSortParam &&
      rawSortParam !== 'recent' &&
      rawSortParam !== 'oldest' &&
      rawSortParam !== 'relevance'
    ) {
      throw new SyndicationRequestError(
        'sort must be recent, oldest, or relevance',
        400,
      );
    }

    let queryText: string;
    let searchSort: SearchSort | undefined = rawSortParam
      ? (rawSortParam as SearchSort)
      : undefined;
    let streamTitle: string;
    let streamDescription: string;
    let streamKey: string;
    let feedUrn: string;
    let fallbackUpdatedMs = EPOCH_FALLBACK_MS;

    if (searchId) {
      const savedRow = db
        .prepare(
          'SELECT id, name, query, description, sort, updated_at FROM saved_searches WHERE id = ?',
        )
        .get(searchId) as
        | {
            id: string;
            name: string;
            query: string;
            description: string | null;
            sort: string | null;
            updated_at: number;
          }
        | undefined;
      if (!savedRow) {
        throw new SyndicationRequestError('Saved search not found', 404);
      }
      queryText = savedRow.query;
      if (!searchSort) {
        searchSort =
          savedRow.sort === 'recent' || savedRow.sort === 'oldest'
            ? savedRow.sort
            : 'relevance';
      }
      streamTitle = `Feed Me Maybe · ${savedRow.name}`;
      streamDescription = savedRow.description?.trim()
        ? savedRow.description.trim()
        : `Saved search "${savedRow.name}" (${savedRow.query}) from Feed Me Maybe.`;
      streamKey = `search:id:${savedRow.id}:sort:${searchSort}`;
      feedUrn = `urn:feed-me-maybe:syndication:search:${encodeURIComponent(savedRow.id)}`;
      fallbackUpdatedMs = Number(savedRow.updated_at || 0);
    } else {
      queryText = (
        url.searchParams.get('q') ??
        url.searchParams.get('query') ??
        ''
      ).trim();
      if (!queryText) {
        throw new SyndicationRequestError(
          'Saved search id or search query q is required',
          400,
        );
      }
      streamTitle = `Feed Me Maybe · Search: ${queryText}`;
      streamDescription = `Search results for "${queryText}" from Feed Me Maybe.`;
      streamKey = `search:q:${queryText}:sort:${searchSort ?? 'auto'}`;
      feedUrn = `urn:feed-me-maybe:syndication:search-query:${crypto.createHash('sha256').update(queryText).digest('hex').slice(0, 16)}`;
    }

    let searchResult;
    try {
      searchResult = searchArticles({
        query: queryText,
        sort: searchSort,
        limit,
      });
    } catch (err: unknown) {
      if (err instanceof SearchQueryError) {
        throw new SyndicationRequestError(err.message, 400);
      }
      throw err;
    }

    const rows = fetchArticlesByIdsPreservingOrder(
      searchResult.articles.map((article) => article.id),
    );
    const items = mapRowsToSyndicationEntries(rows, origin, db);
    const searchParamsOut = new URLSearchParams({ q: queryText });
    if (searchResult.sort) searchParamsOut.set('sort', searchResult.sort);

    return {
      streamKey,
      feedUrn,
      title: streamTitle,
      description: streamDescription,
      homePageUrl: `${origin}/search?${searchParamsOut.toString()}`,
      selfUrl,
      lastModifiedSec: computeLastModifiedSec(items, fallbackUpdatedMs),
      items,
    };
  }

  // Briefing / Weekly Digest stream
  let digestQuery;
  try {
    digestQuery = parseDigestQuery(url);
  } catch (err: unknown) {
    if (err instanceof DigestQueryError) {
      throw new SyndicationRequestError(err.message, 400);
    }
    throw err;
  }

  let projected;
  try {
    const rawDigest = await getWeeklyDigestArticles({
      ...digestQuery,
      forceRefresh: false,
      signal,
    });
    projected = projectDigestResponse(rawDigest);
  } catch (err: unknown) {
    if (err instanceof DigestQueryError) {
      throw new SyndicationRequestError(err.message, 400);
    }
    if (err instanceof DigestSnapshotNotFoundError) {
      throw new SyndicationRequestError(err.message, 404);
    }
    throw err;
  }

  const storyAnnotations = new Map<
    string,
    { reason: string; section: string }
  >();
  const orderedIds: string[] = [];
  const pushDigestStory = (
    articleId: string,
    reason: string,
    section: string,
  ) => {
    if (!storyAnnotations.has(articleId)) {
      storyAnnotations.set(articleId, { reason, section });
      orderedIds.push(articleId);
    }
  };

  for (const story of projected.topStories) {
    pushDigestStory(story.article.id, story.reason, 'Top Story');
  }
  for (const story of projected.missedStories) {
    pushDigestStory(story.article.id, story.reason, 'Worth Catching Up');
  }
  if (orderedIds.length === 0) {
    for (const article of projected.allArticles.slice(0, limit)) {
      pushDigestStory(article.id, '', 'Briefing');
    }
  }

  const boundedIds = orderedIds.slice(0, limit);
  const rows = fetchArticlesByIdsPreservingOrder(boundedIds);
  const items = mapRowsToSyndicationEntries(rows, origin, db, (row) => {
    const meta = storyAnnotations.get(row.id);
    const prefix = meta?.reason?.trim()
      ? `${meta.section}: ${meta.reason.trim()}`
      : '';
    return {
      briefingPrefixText: prefix,
      extraTags: meta?.section ? [meta.section] : [],
    };
  });

  const headline = projected.headline?.trim() || 'Weekly Briefing';
  const summaryParts = [
    projected.summary?.trim() || '',
    ...(projected.takeaways ?? []).map((item) => `• ${item}`),
  ].filter(Boolean);
  const description =
    summaryParts.join(' ') ||
    `Curated ${projected.windowDays}-day briefing from Feed Me Maybe.`;

  const digestHomeParams = new URLSearchParams();
  if (projected.windowDays !== 7) {
    digestHomeParams.set('days', String(projected.windowDays));
  }
  if (projected.category) digestHomeParams.set('category', projected.category);
  if (projected.feedId) digestHomeParams.set('feedId', projected.feedId);
  const digestHomeQs = digestHomeParams.toString();

  return {
    streamKey: `briefing:days:${projected.windowDays}:cat:${projected.category ?? ''}:feed:${projected.feedId ?? ''}:sig:${projected.signature ?? ''}`,
    feedUrn: `urn:feed-me-maybe:syndication:briefing:${projected.windowDays}:${encodeURIComponent(projected.category ?? projected.feedId ?? 'all')}`,
    title: `Feed Me Maybe · ${headline}`,
    description,
    homePageUrl: digestHomeQs
      ? `${origin}/digest?${digestHomeQs}`
      : `${origin}/digest`,
    selfUrl,
    lastModifiedSec: computeLastModifiedSec(
      items,
      Number(projected.generatedAt || 0),
    ),
    items,
  };
}

function renderRss2Feed(feed: SyndicationFeedModel): string {
  const buildDate = new Date(feed.lastModifiedSec).toUTCString();
  const itemsXml = feed.items
    .map((item) => {
      const pubDate = new Date(item.publishedAtMs).toUTCString();
      const categoriesXml = item.tags
        .map((tag) => `      <category>${escapeXml(tag)}</category>`)
        .join('\n');
      const creatorName = item.author || item.feedTitle;
      const creatorXml = creatorName
        ? `\n      <dc:creator>${escapeXml(creatorName)}</dc:creator>`
        : '';
      const contentXml = item.contentHtml
        ? `\n      <content:encoded><![CDATA[${escapeCdata(item.contentHtml)}]]></content:encoded>`
        : '';

      return [
        '    <item>',
        `      <guid isPermaLink="false">urn:feed-me-maybe:article:${escapeXml(item.id)}</guid>`,
        `      <title>${escapeXml(item.title)}</title>`,
        `      <link>${escapeXml(item.url)}</link>`,
        `      <pubDate>${escapeXml(pubDate)}</pubDate>${creatorXml}`,
        ...(categoriesXml ? [categoriesXml] : []),
        `      <description>${escapeXml(item.summaryText)}</description>${contentXml}`,
        '    </item>',
      ].join('\n');
    })
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">',
    '  <channel>',
    `    <title>${escapeXml(feed.title)}</title>`,
    `    <link>${escapeXml(feed.homePageUrl)}</link>`,
    `    <description>${escapeXml(feed.description)}</description>`,
    `    <lastBuildDate>${escapeXml(buildDate)}</lastBuildDate>`,
    '    <generator>Feed Me Maybe</generator>',
    `    <atom:link href="${escapeXml(feed.selfUrl)}" rel="self" type="application/rss+xml" />`,
    ...(itemsXml ? [itemsXml] : []),
    '  </channel>',
    '</rss>',
    '',
  ].join('\n');
}

function renderAtom1Feed(feed: SyndicationFeedModel): string {
  const updatedIso = new Date(feed.lastModifiedSec).toISOString();
  const entriesXml = feed.items
    .map((item) => {
      const publishedIso = new Date(item.publishedAtMs).toISOString();
      const entryUpdatedIso = new Date(item.updatedAtMs).toISOString();
      const authorName = item.author || item.feedTitle || 'Feed Me Maybe';
      const categoriesXml = item.tags
        .map((tag) => `    <category term="${escapeXml(tag)}" />`)
        .join('\n');
      const externalLinkXml =
        item.externalUrl && item.externalUrl !== item.url
          ? `\n    <link href="${escapeXml(item.externalUrl)}" rel="related" />`
          : '';
      const contentXml = item.contentHtml
        ? `\n    <content type="html">${escapeXml(item.contentHtml)}</content>`
        : '';

      return [
        '  <entry>',
        `    <id>urn:feed-me-maybe:article:${escapeXml(item.id)}</id>`,
        `    <title>${escapeXml(item.title)}</title>`,
        `    <link href="${escapeXml(item.url)}" rel="alternate" />${externalLinkXml}`,
        `    <published>${escapeXml(publishedIso)}</published>`,
        `    <updated>${escapeXml(entryUpdatedIso)}</updated>`,
        `    <author><name>${escapeXml(authorName)}</name></author>`,
        ...(categoriesXml ? [categoriesXml] : []),
        `    <summary type="text">${escapeXml(item.summaryText)}</summary>${contentXml}`,
        '  </entry>',
      ].join('\n');
    })
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `  <id>${escapeXml(feed.feedUrn)}</id>`,
    `  <title>${escapeXml(feed.title)}</title>`,
    `  <subtitle>${escapeXml(feed.description)}</subtitle>`,
    `  <updated>${escapeXml(updatedIso)}</updated>`,
    '  <author><name>Feed Me Maybe</name></author>',
    '  <generator>Feed Me Maybe</generator>',
    `  <link href="${escapeXml(feed.selfUrl)}" rel="self" type="application/atom+xml" />`,
    `  <link href="${escapeXml(feed.homePageUrl)}" rel="alternate" type="text/html" />`,
    ...(entriesXml ? [entriesXml] : []),
    '</feed>',
    '',
  ].join('\n');
}

function renderJsonFeed11(feed: SyndicationFeedModel): string {
  const payload = {
    version: 'https://jsonfeed.org/version/1.1',
    title: stripInvalidXmlChars(feed.title),
    home_page_url: feed.homePageUrl,
    feed_url: feed.selfUrl,
    description: stripInvalidXmlChars(feed.description),
    items: feed.items.map((item) => {
      const authorName = item.author || item.feedTitle;
      return {
        id: item.id,
        url: item.url,
        ...(item.externalUrl && item.externalUrl !== item.url
          ? { external_url: item.externalUrl }
          : {}),
        title: item.title,
        ...(item.contentHtml ? { content_html: item.contentHtml } : {}),
        ...(item.summaryText ? { summary: item.summaryText } : {}),
        ...(item.imageUrl ? { image: item.imageUrl } : {}),
        date_published: new Date(item.publishedAtMs).toISOString(),
        date_modified: new Date(item.updatedAtMs).toISOString(),
        ...(authorName ? { authors: [{ name: authorName }] } : {}),
        ...(item.tags.length > 0 ? { tags: item.tags } : {}),
      };
    }),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function computeSyndicationEtag(
  feed: SyndicationFeedModel,
  format: SyndicationFormat,
): string {
  const digest = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        format,
        streamKey: feed.streamKey,
        title: feed.title,
        description: feed.description,
        homePageUrl: feed.homePageUrl,
        lastModifiedSec: feed.lastModifiedSec,
        items: feed.items.map((item) => ({
          id: item.id,
          url: item.url,
          externalUrl: item.externalUrl,
          title: item.title,
          author: item.author,
          feedTitle: item.feedTitle,
          summaryText: item.summaryText,
          contentHtml: item.contentHtml,
          imageUrl: item.imageUrl,
          tags: item.tags,
          publishedAtMs: item.publishedAtMs,
          updatedAtMs: item.updatedAtMs,
        })),
      }),
    )
    .digest('hex')
    .slice(0, 32);
  return `"${digest}"`;
}

function normalizeWeakOrStrongEtag(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
}

function isSyndicationNotModified(
  request: Request,
  etag: string,
  lastModifiedSec: number,
): boolean {
  const ifNoneMatch = request.headers.get('if-none-match');
  if (ifNoneMatch !== null && ifNoneMatch.trim() !== '') {
    const target = normalizeWeakOrStrongEtag(etag);
    const candidates = ifNoneMatch.split(',').map((part) => part.trim());
    for (const candidate of candidates) {
      if (candidate === '*') return true;
      if (normalizeWeakOrStrongEtag(candidate) === target) return true;
    }
    return false;
  }

  const ifModifiedSince = request.headers.get('if-modified-since');
  if (ifModifiedSince !== null && ifModifiedSince.trim() !== '') {
    const parsedMs = Date.parse(ifModifiedSince);
    if (Number.isFinite(parsedMs) && lastModifiedSec <= parsedMs) {
      return true;
    }
  }

  return false;
}

export function buildSyndicationHttpResponse(
  request: Request,
  feed: SyndicationFeedModel,
  format: SyndicationFormat,
): Response {
  const etag = computeSyndicationEtag(feed, format);
  const lastModifiedHeader = new Date(feed.lastModifiedSec).toUTCString();
  const baseHeaders: Record<string, string> = {
    ETag: etag,
    'Last-Modified': lastModifiedHeader,
    'Cache-Control': PRIVATE_NO_STORE_CACHE_CONTROL,
    'Referrer-Policy': NO_REFERRER_POLICY,
  };

  if (isSyndicationNotModified(request, etag, feed.lastModifiedSec)) {
    return new Response(null, {
      status: 304,
      headers: baseHeaders,
    });
  }

  const body =
    format === 'atom'
      ? renderAtom1Feed(feed)
      : format === 'json'
        ? renderJsonFeed11(feed)
        : renderRss2Feed(feed);

  return new Response(request.method === 'HEAD' ? null : body, {
    status: 200,
    headers: {
      ...baseHeaders,
      'Content-Type': SYNDICATION_MIME_TYPES[format],
    },
  });
}
