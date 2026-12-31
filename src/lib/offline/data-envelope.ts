import { normalizeArticleTagLabel } from '../article-tags.ts';
import { normalizeCategory } from '../category.ts';
import {
  parseHistoryDateRange,
  parseHistorySort,
  resolveHistoryDateBounds,
  sanitizeHistoryDateInput,
} from '../history-filters.ts';
import { extractInitialSubscribeUrl } from '../share-target.ts';
import type {
  CachedArticle,
  CachedLayoutFeedSummary,
  OfflineArticle,
  OfflineArticleSort,
  OfflineFeedFilter,
} from './types.ts';

export interface OfflineDataEnvelopeOptions {
  scope?: string;
  userId?: string;
  articleOpenMode?: string;
  hideOnOpen?: boolean;
  defaultArticleSort?: OfflineArticleSort;
  defaultFeedFilter?: OfflineFeedFilter;
  layoutSummary?: CachedLayoutFeedSummary | null;
  cachedArticle?: OfflineArticle | CachedArticle | null;
}

export interface OfflineDataEnvelope {
  type: 'data';
  nodes: [Record<string, unknown> | null, Record<string, unknown> | null];
}

const ALLOWED_RETURN_STREAM_PATHS = new Set([
  '/',
  '/saved',
  '/history',
  '/search',
  '/digest',
  '/recovery',
  '/today',
  '/feeds',
  '/highlights',
  '/snoozed',
]);

export function validateOfflineReturnPath(rawFrom: string | null): string {
  if (!rawFrom) return '/';
  const trimmed = rawFrom.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return '/';
  try {
    const parsed = new URL(trimmed, 'http://feed-me-maybe.local');
    if (parsed.origin !== 'http://feed-me-maybe.local') return '/';
    const isAllowed =
      ALLOWED_RETURN_STREAM_PATHS.has(parsed.pathname) ||
      /^\/feeds\/[^/]+$/.test(parsed.pathname);
    if (!isAllowed) return '/';
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return '/';
  }
}

export function flattenDevalueData(root: Record<string, unknown>): unknown[] {
  const out: unknown[] = [];
  const primitiveIndex = new Map<string | number | boolean | null, number>();

  function encode(value: unknown): number {
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' &&
        Number.isFinite(value) &&
        !Object.is(value, -0))
    ) {
      const existing = primitiveIndex.get(value);
      if (existing !== undefined) return existing;
      const index = out.length;
      out.push(value);
      primitiveIndex.set(value, index);
      return index;
    }
    if (Array.isArray(value)) {
      const index = out.length;
      const placeholder: number[] = [];
      out.push(placeholder);
      for (const item of value) {
        placeholder.push(encode(item === undefined ? null : item));
      }
      return index;
    }
    if (value && typeof value === 'object') {
      const index = out.length;
      const record: Record<string, number> = {};
      out.push(record);
      for (const [key, entry] of Object.entries(value)) {
        if (entry === undefined) continue;
        record[key] = encode(entry);
      }
      return index;
    }
    return encode(null);
  }

  encode(root);
  return out;
}

export function buildOfflineArticlePayload(
  cached: OfflineArticle | CachedArticle,
): Record<string, unknown> {
  const explicitHide =
    cached.hide_reason === 'manual_hide' ||
    (Boolean(cached.hidden) &&
      cached.hide_reason !== 'hide_on_open' &&
      cached.hide_reason !== 'preference_model' &&
      cached.hide_reason !== 'filter_rule' &&
      !cached.hide_on_open &&
      !cached.rejected &&
      !cached.thumbs_down);
  return {
    id: cached.id,
    feed_id: cached.feed_id ?? null,
    url: cached.url,
    external_url: cached.external_url ?? null,
    comments_url: cached.comments_url ?? null,
    title: cached.title,
    author: cached.author ?? null,
    categories: cached.categories ?? null,
    user_tags: Array.isArray(cached.user_tags) ? cached.user_tags : [],
    ...(cached.note !== undefined ? { note: cached.note } : {}),
    ...(cached.note_updated_at !== undefined
      ? { note_updated_at: cached.note_updated_at }
      : {}),
    summary: cached.summary ?? null,
    content: cached.content ?? null,
    body_origin: cached.body_origin ?? null,
    image_url: cached.image_url ?? null,
    enclosure_url: cached.enclosure_url ?? null,
    enclosure_type: cached.enclosure_type ?? null,
    enclosure_kind: cached.enclosure_kind ?? null,
    enclosure_length: cached.enclosure_length ?? null,
    enclosure_duration_seconds: cached.enclosure_duration_seconds ?? null,
    published_at: cached.published_at ?? null,
    fetched_at: cached.fetched_at ?? null,
    feed_title: cached.feed_title ?? null,
    feed_url: cached.feed_url ?? null,
    feed_site_url: cached.feed_site_url ?? null,
    feed_category: cached.feed_category ?? null,
    feed_enabled: cached.feed_enabled ?? true,
    feed_hide_globally: Boolean(cached.feed_hide_globally),
    snoozed_until:
      typeof cached.snoozed_until === 'number' &&
      Number.isFinite(cached.snoozed_until)
        ? cached.snoozed_until
        : null,
    feed_snoozed_until:
      typeof cached.feed_snoozed_until === 'number' &&
      Number.isFinite(cached.feed_snoozed_until)
        ? cached.feed_snoozed_until
        : null,
    feed_open_mode: cached.feed_open_mode ?? 'app',
    feed_audio_playback_rate: cached.feed_audio_playback_rate ?? null,
    feed_audio_skip_intro_secs: cached.feed_audio_skip_intro_secs ?? null,
    feed_audio_skip_outro_secs: cached.feed_audio_skip_outro_secs ?? null,
    read: Boolean(cached.read),
    read_at: cached.read_at ?? null,
    ai_summary: cached.ai_summary ?? null,
    thumbs_up: Boolean(cached.thumbs_up),
    boosted: Boolean(cached.boosted),
    thumbs_down: Boolean(cached.thumbs_down),
    saved: Boolean(cached.saved),
    hidden: Boolean(cached.hidden),
    hide_reason: cached.hide_reason ?? null,
    explicitly_hidden: explicitHide,
    rejected: Boolean(cached.rejected || cached.thumbs_down),
    archive_url: cached.archive_url ?? null,
    reading_time_minutes: cached.reading_time_minutes ?? null,
    reading_progress_ratio: cached.reading_progress_ratio ?? null,
    reading_checkpoint_heading_id: cached.reading_checkpoint_heading_id ?? null,
    reading_checkpoint_heading_text:
      cached.reading_checkpoint_heading_text ?? null,
    reading_checkpoint_updated_at: cached.reading_checkpoint_updated_at ?? null,
  };
}

function normalizeOfflineCheckpointHeading(
  value: unknown,
  maxLength: number,
): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLength);
}

function buildOfflineReadingCheckpoint(
  cached: OfflineArticle | CachedArticle,
): {
  ratio: number;
  headingId: string | null;
  headingText: string | null;
  updatedAt: number;
} | null {
  if (
    typeof cached.reading_progress_ratio !== 'number' ||
    !Number.isFinite(cached.reading_progress_ratio)
  ) {
    return null;
  }
  const ratio =
    Math.round(
      Math.min(1, Math.max(0, cached.reading_progress_ratio)) * 10000,
    ) / 10000;
  const updatedAt =
    typeof cached.reading_checkpoint_updated_at === 'number' &&
    Number.isFinite(cached.reading_checkpoint_updated_at) &&
    cached.reading_checkpoint_updated_at > 0
      ? Math.floor(cached.reading_checkpoint_updated_at)
      : 0;
  return {
    ratio,
    headingId: normalizeOfflineCheckpointHeading(
      cached.reading_checkpoint_heading_id,
      200,
    ),
    headingText: normalizeOfflineCheckpointHeading(
      cached.reading_checkpoint_heading_text,
      240,
    ),
    updatedAt,
  };
}

export const OFFLINE_CAPABLE_STATIC_PATHS = new Set([
  '/',
  '/saved',
  '/history',
  '/search',
  '/feeds',
  '/digest',
  '/recovery',
  '/highlights',
  '/snoozed',
]);

export function isOfflineCapableRoutePath(pathname: string): boolean {
  if (!pathname.startsWith('/')) return false;
  const routePath = pathname.replace(/\/__data\.json$/, '') || '/';
  return (
    OFFLINE_CAPABLE_STATIC_PATHS.has(routePath) ||
    /^\/feeds\/[^/]+$/.test(routePath) ||
    /^\/articles\/[^/]+$/.test(routePath)
  );
}

export function buildOfflineDataEnvelope(
  url: URL,
  options: OfflineDataEnvelopeOptions = {},
): OfflineDataEnvelope | null {
  const routePath = url.pathname.replace(/\/__data\.json$/, '') || '/';
  if (!isOfflineCapableRoutePath(routePath)) {
    return null;
  }
  const feedDetailMatch = /^\/feeds\/([^/]+)$/.exec(routePath);
  const articleDetailMatch = /^\/articles\/([^/]+)$/.exec(routePath);
  const isStreamRoute = routePath === '/' || routePath === '/saved';
  const isHistoryRoute = routePath === '/history';
  const isSearchRoute = routePath === '/search';
  const isFeedsListRoute = routePath === '/feeds';
  const isDigestRoute = routePath === '/digest';
  const isRecoveryRoute = routePath === '/recovery';
  const isHighlightsRoute = routePath === '/highlights';
  const isSnoozedRoute = routePath === '/snoozed';

  let decodedFeedId = '';
  if (feedDetailMatch) {
    try {
      decodedFeedId = decodeURIComponent(feedDetailMatch[1]);
    } catch {
      return null;
    }
    if (!decodedFeedId) return null;
  }

  let decodedArticleId = '';
  if (articleDetailMatch) {
    try {
      decodedArticleId = decodeURIComponent(articleDetailMatch[1]);
    } catch {
      return null;
    }
    if (!decodedArticleId) return null;
  }

  const layoutSummary = options.layoutSummary;
  const rawDefaultSort =
    options.defaultArticleSort ??
    layoutSummary?.globalSettings?.defaultArticleSort;
  const rawDefaultFilter =
    options.defaultFeedFilter ??
    layoutSummary?.globalSettings?.defaultFeedFilter;
  const defaultArticleSort =
    rawDefaultSort === 'newest' || rawDefaultSort === 'oldest'
      ? rawDefaultSort
      : 'ranked';
  const defaultFeedFilter = rawDefaultFilter === 'unread' ? 'unread' : 'all';
  const hasStreamDefaults =
    rawDefaultSort !== undefined || rawDefaultFilter !== undefined;
  const isGlobalStreamRoute = routePath === '/' || Boolean(feedDetailMatch);
  const matchedFeed = feedDetailMatch
    ? layoutSummary?.feeds?.find((item) => item.id === decodedFeedId)
    : undefined;
  const feedDefaultSort =
    matchedFeed?.default_sort === 'ranked' ||
    matchedFeed?.default_sort === 'newest' ||
    matchedFeed?.default_sort === 'oldest'
      ? matchedFeed.default_sort
      : null;

  const category = url.searchParams.get('category')?.trim() || '';
  const rawSort = url.searchParams.get('sort');
  const sort =
    rawSort === 'ranked'
      ? 'ranked'
      : rawSort === 'newest' || rawSort === 'latest'
        ? 'newest'
        : rawSort === 'oldest'
          ? 'oldest'
          : routePath === '/saved'
            ? 'newest'
            : feedDetailMatch
              ? (feedDefaultSort ?? defaultArticleSort)
              : isGlobalStreamRoute
                ? defaultArticleSort
                : 'ranked';
  const invalidated = url.searchParams.get('x-sveltekit-invalidated') || '';
  const skipPageNode = invalidated.length >= 2 && invalidated[1] === '0';
  if (
    articleDetailMatch &&
    !skipPageNode &&
    (!options.cachedArticle || options.cachedArticle.id !== decodedArticleId)
  ) {
    return null;
  }

  const resolvedScope = options.scope || options.userId || 'admin';
  const feedCategories = Array.isArray(layoutSummary?.feedCategories)
    ? layoutSummary.feedCategories.filter(
        (item): item is string => typeof item === 'string' && item.length > 0,
      )
    : [];
  const totalFeeds =
    typeof layoutSummary?.totalFeeds === 'number' &&
    Number.isFinite(layoutSummary.totalFeeds) &&
    layoutSummary.totalFeeds >= 0
      ? Math.floor(layoutSummary.totalFeeds)
      : 0;
  const pausedFeeds =
    typeof layoutSummary?.pausedFeeds === 'number' &&
    Number.isFinite(layoutSummary.pausedFeeds) &&
    layoutSummary.pausedFeeds >= 0
      ? Math.min(totalFeeds, Math.floor(layoutSummary.pausedFeeds))
      : 0;
  const articleOpenMode =
    layoutSummary?.globalSettings?.articleOpenMode ||
    options.articleOpenMode ||
    'app';
  const hideOnOpen =
    layoutSummary?.globalSettings?.hideOnOpen !== undefined
      ? Boolean(layoutSummary.globalSettings.hideOnOpen)
      : Boolean(options.hideOnOpen);
  const categoryStartIndex = hasStreamDefaults ? 12 : 10;
  const categoryIndices = feedCategories.map(
    (_, index) => categoryStartIndex + index,
  );
  const layoutNode = invalidated.startsWith('1')
    ? {
        type: 'data',
        data: hasStreamDefaults
          ? [
              {
                feeds: 1,
                totalFeeds: 2,
                pausedFeeds: 3,
                feedCategories: 4,
                pinnedSearches: 1,
                savedSearches: 1,
                userId: 5,
                globalSettings: 6,
                offlineFallback: 11,
              },
              [],
              totalFeeds,
              pausedFeeds,
              categoryIndices,
              resolvedScope,
              {
                articleOpenMode: 7,
                hideOnOpen: 8,
                defaultArticleSort: 9,
                defaultFeedFilter: 10,
              },
              articleOpenMode,
              hideOnOpen,
              defaultArticleSort,
              defaultFeedFilter,
              true,
              ...feedCategories,
            ]
          : [
              {
                feeds: 1,
                totalFeeds: 2,
                pausedFeeds: 3,
                feedCategories: 4,
                pinnedSearches: 1,
                savedSearches: 1,
                userId: 5,
                globalSettings: 6,
                offlineFallback: 9,
              },
              [],
              totalFeeds,
              pausedFeeds,
              categoryIndices,
              resolvedScope,
              { articleOpenMode: 7, hideOnOpen: 8 },
              articleOpenMode,
              hideOnOpen,
              true,
              ...feedCategories,
            ],
        uses: { dependencies: ['app:reader-counts'] },
      }
    : null;

  let pageNode: Record<string, unknown> | null = null;
  if (isStreamRoute) {
    pageNode = {
      type: 'data',
      data: [
        {
          category: 1,
          sort: 2,
          articles: 3,
          page: 4,
          totalPages: 4,
          totalArticles: 5,
          initialHasMore: 6,
          snapshotAt: 5,
          offlineFallback: 7,
        },
        category,
        sort,
        [],
        1,
        0,
        false,
        true,
      ],
      uses: { url: 1 },
    };
  } else if (isHistoryRoute) {
    const historyFeedId = url.searchParams.get('feedId')?.trim() || '';
    const historyCategory = normalizeCategory(url.searchParams.get('category'));
    const historyRange = parseHistoryDateRange(url.searchParams.get('range'));
    const historyFrom =
      historyRange === 'custom'
        ? sanitizeHistoryDateInput(url.searchParams.get('from'))
        : '';
    const historyTo =
      historyRange === 'custom'
        ? sanitizeHistoryDateInput(url.searchParams.get('to'))
        : '';
    const historySort = parseHistorySort(url.searchParams.get('sort'));
    const { readAfter, readBefore, invalidCustomRange } =
      resolveHistoryDateBounds({
        range: historyRange,
        from: historyFrom,
        to: historyTo,
      });
    pageNode = {
      type: 'data',
      data: flattenDevalueData({
        articles: [],
        page: 1,
        totalPages: 1,
        totalArticles: 0,
        initialHasMore: false,
        nextCursor: null,
        snapshotAt: 0,
        feedId: historyFeedId,
        category: historyCategory,
        range: historyRange,
        from: historyFrom,
        to: historyTo,
        sort: historySort,
        readAfter,
        readBefore,
        invalidCustomRange,
        offlineFallback: true,
      }),
      uses: { url: 1 },
    };
  } else if (isSearchRoute) {
    pageNode = {
      type: 'data',
      data: [{ savedSearches: 1, offlineFallback: 2 }, [], true],
      uses: { dependencies: ['app:reader-counts'] },
    };
  } else if (isFeedsListRoute) {
    const initialSubscribeUrl = extractInitialSubscribeUrl(url.searchParams);
    pageNode = {
      type: 'data',
      data: flattenDevalueData({
        feeds: [],
        userId: resolvedScope,
        initialSubscribeUrl,
        offlineFallback: true,
      }),
      uses: { url: 1 },
    };
  } else if (isDigestRoute) {
    const rawDays = (
      url.searchParams.get('days') ??
      url.searchParams.get('windowDays') ??
      '7'
    ).trim();
    const parsedDays = /^\d+$/.test(rawDays) ? Number(rawDays) : NaN;
    const windowDays =
      Number.isInteger(parsedDays) && parsedDays >= 1 && parsedDays <= 30
        ? parsedDays
        : 7;
    const digestCategory = category || null;
    const rawFeed = (
      url.searchParams.get('feedId') ??
      url.searchParams.get('feed') ??
      ''
    ).trim();
    const digestFeedId = !digestCategory && rawFeed ? rawFeed : null;
    pageNode = {
      type: 'data',
      data: flattenDevalueData({
        windowDays,
        category: digestCategory,
        feedId: digestFeedId,
        offlineFallback: true,
      }),
      uses: { url: 1 },
    };
  } else if (isRecoveryRoute) {
    pageNode = null;
  } else if (isHighlightsRoute) {
    const q = (url.searchParams.get('q') ?? '').trim();
    const feedId = (url.searchParams.get('feedId') ?? '').trim();
    const tag = normalizeArticleTagLabel(url.searchParams.get('tag') ?? '');
    pageNode = {
      type: 'data',
      data: flattenDevalueData({
        highlights: [],
        total: 0,
        hasMore: false,
        nextCursor: null,
        filters: { q, feedId, tag },
        feeds: [],
        tags: [],
        offlineFallback: true,
      }),
      uses: { url: 1 },
    };
  } else if (isSnoozedRoute) {
    pageNode = {
      type: 'data',
      data: flattenDevalueData({
        articles: [],
        total: 0,
        snapshotAt: Date.now(),
        offlineFallback: true,
      }),
      uses: { url: 1 },
    };
  } else if (feedDetailMatch) {
    const showHiddenContent = url.searchParams.get('showHidden') === '1';
    const rawUnread = url.searchParams.get('unread');
    const unreadOnly =
      rawUnread === '1' || rawUnread === 'true'
        ? true
        : rawUnread === '0' || rawUnread === 'false'
          ? false
          : defaultFeedFilter === 'unread';
    pageNode = {
      type: 'data',
      data: [
        {
          feed: 1,
          articles: 5,
          page: 6,
          totalPages: 6,
          hiddenContentLimit: 7,
          showHiddenContent: 8,
          unreadOnly: 9,
          sort: 10,
          snapshotAt: 3,
          feedId: 2,
          proxyAvailable: 11,
          offlineFallback: 4,
        },
        {
          id: 2,
          error_count: 3,
          enabled: 4,
          saved_count: 3,
          default_sort: 12,
        },
        decodedFeedId,
        0,
        true,
        [],
        1,
        null,
        showHiddenContent,
        unreadOnly,
        sort,
        false,
        feedDefaultSort,
      ],
      uses: { params: ['id'], url: 1 },
    };
  } else if (articleDetailMatch && options.cachedArticle) {
    const readingCheckpoint = buildOfflineReadingCheckpoint(
      options.cachedArticle,
    );
    pageNode = {
      type: 'data',
      data: flattenDevalueData({
        article: buildOfflineArticlePayload(options.cachedArticle),
        effectiveMode: 'app',
        neighbors: { previous: null, next: null },
        returnPath: validateOfflineReturnPath(url.searchParams.get('from')),
        archiveFailed: url.searchParams.get('mode') === 'archive',
        markedReadOnOpen: false,
        crawlStatus: 'idle',
        offlineFallback: true,
        ...(readingCheckpoint ? { readingCheckpoint } : {}),
      }),
      uses: { params: ['id'], url: 1 },
    };
  }

  if (skipPageNode) pageNode = { type: 'skip' };
  return {
    type: 'data',
    nodes: [layoutNode, pageNode],
  };
}
