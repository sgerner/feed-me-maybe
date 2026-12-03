import { SvelteURLSearchParams } from 'svelte/reactivity';
import {
  matchesOfflineVisibility,
  resolveOfflineHideReason,
  type OfflineArticle,
  type OfflineHideReason,
} from '#lib/offline/index.ts';
import {
  EMPTY_SEARCH_QUERY_MESSAGE,
  matchesOfflineTextQuery,
  parseSearchQuery,
  SearchQueryError,
  type SearchFeedMetadata,
} from '#lib/search-query.ts';

export type HideReason = OfflineHideReason;

export type RecoveryReasonFilter = 'actionable' | 'all' | HideReason;

export type RecoveryReasonCounts = {
  actionable: number;
  all: number;
  preference_model: number;
  manual_hide: number;
  rejected: number;
  hide_on_open: number;
};

export type RecoveryFeedOption = {
  id: string;
  title: string;
  enabled: boolean;
  count: number;
};

export type RecoveryArticle = {
  id: string;
  title: string;
  url: string;
  feedId?: string;
  feedTitle: string;
  read: boolean;
  saved: boolean;
  hidden: boolean;
  rejected: boolean;
  thumbsDown: boolean;
  hideReason?: HideReason;
  stateChangedAt?: number | null;
  cached?: OfflineArticle;
};

export const REASON_OPTIONS: ReadonlyArray<{
  value: RecoveryReasonFilter;
  label: string;
}> = [
  { value: 'actionable', label: 'Actionable' },
  { value: 'preference_model', label: 'Auto-hidden' },
  { value: 'manual_hide', label: 'Manual' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'hide_on_open', label: 'Hidden on open' },
  { value: 'all', label: 'All' },
];

export const EMPTY_COUNTS: RecoveryReasonCounts = {
  actionable: 0,
  all: 0,
  preference_model: 0,
  manual_hide: 0,
  rejected: 0,
  hide_on_open: 0,
};

export function effectiveHideReason(article: RecoveryArticle): HideReason {
  if (article.rejected || article.thumbsDown) return 'rejected';
  if (article.hideReason) return article.hideReason;
  return 'manual_hide';
}

export function matchesActiveReason(
  reason: HideReason,
  filter: RecoveryReasonFilter,
): boolean {
  if (filter === 'all') return true;
  if (filter === 'actionable') return reason !== 'hide_on_open';
  return reason === filter;
}

export function compareRecoveryOrder(
  left: RecoveryArticle,
  right: RecoveryArticle,
): number {
  const leftTime = left.stateChangedAt ?? 0;
  const rightTime = right.stateChangedAt ?? 0;
  if (rightTime !== leftTime) return rightTime - leftTime;
  return right.id.localeCompare(left.id);
}

export type ParsedRecoveryUrlFilters = {
  reason: RecoveryReasonFilter;
  feedId: string;
  searchInput: string;
  appliedQuery: string;
};

export function parseRecoveryUrlFilters(
  searchParams: Pick<URLSearchParams, 'get'>,
): ParsedRecoveryUrlFilters {
  const rawReason = searchParams.get('reason')?.trim().toLowerCase();
  const reason: RecoveryReasonFilter =
    rawReason && REASON_OPTIONS.some((option) => option.value === rawReason)
      ? (rawReason as RecoveryReasonFilter)
      : 'actionable';
  const feedId = searchParams.get('feedId')?.trim() || '';
  const rawQuery = searchParams.get('q');
  const searchInput = rawQuery ?? '';
  const appliedQuery = (rawQuery ?? '').trim();

  return {
    reason,
    feedId,
    searchInput,
    appliedQuery,
  };
}

export function buildRecoveryUrlSearch(filters: {
  reason: RecoveryReasonFilter;
  feedId: string;
  appliedQuery: string;
}): string {
  const params = new SvelteURLSearchParams();
  if (filters.reason !== 'actionable') {
    params.set('reason', filters.reason);
  }
  if (filters.feedId) {
    params.set('feedId', filters.feedId);
  }
  if (filters.appliedQuery.trim()) {
    params.set('q', filters.appliedQuery.trim());
  }
  const queryString = params.toString();
  return queryString ? `?${queryString}` : '';
}

export function toOfflineCacheArticle(
  article: RecoveryArticle,
  feeds: ReadonlyArray<RecoveryFeedOption | SearchFeedMetadata> = [],
): OfflineArticle {
  const reason = effectiveHideReason(article);
  const matchingFeeds = article.feedId
    ? feeds.filter((feed) => feed.id === article.feedId)
    : [];
  const categorySource = matchingFeeds.find(
    (feed): feed is SearchFeedMetadata =>
      'category' in feed && feed.category !== undefined,
  );
  const enabledSource = matchingFeeds.find(
    (feed) => feed.enabled !== undefined && feed.enabled !== null,
  );
  const feedCategory =
    article.cached?.feed_category ?? categorySource?.category;
  const feedEnabled = article.cached?.feed_enabled ?? enabledSource?.enabled;
  return {
    ...article.cached,
    id: article.id,
    url: article.url,
    title: article.title,
    ...(article.feedId ? { feed_id: article.feedId } : {}),
    feed_title: article.feedTitle,
    ...(feedCategory !== undefined ? { feed_category: feedCategory } : {}),
    ...(feedEnabled !== undefined && feedEnabled !== null
      ? { feed_enabled: Boolean(feedEnabled) }
      : {}),
    read: article.read,
    saved: article.saved,
    hidden: article.hidden,
    rejected: article.rejected,
    thumbs_down: article.thumbsDown,
    hide_reason: reason,
    ...(article.stateChangedAt !== undefined
      ? { state_changed_at: article.stateChangedAt }
      : {}),
  };
}

function matchesOfflineSearchFilters(
  article: RecoveryArticle,
  rawQuery: string,
  feedMetaById?: ReadonlyMap<string, SearchFeedMetadata>,
): { matched: boolean; emptyMatch?: boolean } {
  const trimmed = rawQuery.trim();
  if (!trimmed) return { matched: true };

  const parsed = parseSearchQuery(trimmed);
  const { filters, tokens } = parsed;
  const cached = article.cached;
  const feedMeta = article.feedId
    ? feedMetaById?.get(article.feedId)
    : undefined;

  if (filters.feed) {
    const needle = filters.feed.trim().toLowerCase();
    const feedId = (article.feedId || '').trim().toLowerCase();
    const feedTitle = (article.feedTitle || feedMeta?.title || '')
      .trim()
      .toLowerCase();
    const feedUrl = (cached?.feed_url || feedMeta?.url || '')
      .trim()
      .toLowerCase();
    const feedSiteUrl = (cached?.feed_site_url || feedMeta?.site_url || '')
      .trim()
      .toLowerCase();
    const matchesFeed =
      feedId === needle ||
      feedTitle === needle ||
      feedUrl === needle ||
      feedSiteUrl === needle ||
      feedTitle.includes(needle);
    if (!matchesFeed) return { matched: false };
  }

  if (filters.category) {
    const needle = filters.category.trim().toLowerCase();
    const feedCategory = (cached?.feed_category || feedMeta?.category || '')
      .trim()
      .toLowerCase();
    const articleCategories = (cached?.categories || '').toLowerCase();
    const matchesCategory =
      feedCategory === needle || articleCategories.includes(needle);
    if (!matchesCategory) return { matched: false };
  }

  const effectiveDate =
    cached?.published_at ?? cached?.fetched_at ?? article.stateChangedAt ?? 0;
  if (filters.before !== undefined && effectiveDate >= filters.before) {
    return { matched: false };
  }
  if (filters.after !== undefined && effectiveDate < filters.after) {
    return { matched: false };
  }

  if (filters.unread && article.read) return { matched: false };
  if (filters.read && !article.read) return { matched: false };
  if (filters.saved && !article.saved) return { matched: false };
  if (filters.hidden && !article.hidden) return { matched: false };
  if (filters.rejected && !article.rejected && !article.thumbsDown) {
    return { matched: false };
  }

  const blob = [
    article.title,
    article.feedTitle || feedMeta?.title || '',
    cached?.author || '',
    cached?.summary || '',
    cached?.content || '',
    cached?.feed_category || feedMeta?.category || '',
    cached?.categories || '',
  ].join(' ');

  return { matched: matchesOfflineTextQuery(tokens, blob) };
}

export type OfflineRecoveryProjection = {
  articles: RecoveryArticle[];
  reasonCounts: RecoveryReasonCounts;
  feeds: RecoveryFeedOption[];
  errorMessage?: string;
};

export function projectOfflineRecovery(
  cached: Array<OfflineArticle & { updatedAt?: number }>,
  filters: {
    reason: RecoveryReasonFilter;
    feedId: string;
    appliedQuery: string;
  },
  previousFeeds: RecoveryFeedOption[] = [],
  feedMetadata: ReadonlyArray<SearchFeedMetadata> = [],
): OfflineRecoveryProjection {
  const feedMetaById = new Map(
    feedMetadata.filter((feed) => Boolean(feed?.id)).map((f) => [f.id, f]),
  );

  const hiddenOrRejected = cached.filter(
    (item) =>
      item.cleared_at == null &&
      (matchesOfflineVisibility(item, 'hidden') ||
        matchesOfflineVisibility(item, 'rejected')),
  );

  const mapped: RecoveryArticle[] = hiddenOrRejected
    .map((item) => {
      const rejected = Boolean(item.thumbs_down || item.rejected);
      const hideReason: HideReason =
        resolveOfflineHideReason(item) ??
        (rejected ? 'rejected' : 'manual_hide');
      const feedMeta = item.feed_id
        ? feedMetaById.get(item.feed_id)
        : undefined;
      return {
        id: item.id,
        title: item.title,
        url: item.url,
        feedId: item.feed_id ?? undefined,
        feedTitle: item.feed_title || feedMeta?.title || 'Unknown source',
        read: Boolean(item.read),
        saved: Boolean(item.saved),
        hidden: Boolean(item.hidden),
        rejected,
        thumbsDown: Boolean(item.thumbs_down),
        hideReason,
        stateChangedAt:
          item.state_changed_at ??
          item.updatedAt ??
          item.fetched_at ??
          item.published_at ??
          null,
        cached: item,
      };
    })
    .sort(compareRecoveryOrder);

  const resolveFeedEnabled = (
    feedId: string,
    article?: RecoveryArticle,
    prior?: RecoveryFeedOption,
  ): boolean => {
    if (article?.cached?.feed_enabled != null) {
      return (
        article.cached.feed_enabled !== false &&
        article.cached.feed_enabled !== 0
      );
    }
    if (prior) return prior.enabled;
    const meta = feedMetaById.get(feedId);
    if (meta?.enabled != null) {
      return meta.enabled !== false && meta.enabled !== 0;
    }
    return true;
  };

  const buildSelectedOnlyFeeds = (): RecoveryFeedOption[] => {
    if (!filters.feedId) return [];
    const anyFromSelected = mapped.find((a) => a.feedId === filters.feedId);
    const prior = previousFeeds.find((f) => f.id === filters.feedId);
    const meta = feedMetaById.get(filters.feedId);
    return [
      {
        id: filters.feedId,
        title:
          anyFromSelected?.feedTitle ||
          prior?.title ||
          meta?.title ||
          'Selected feed',
        enabled: resolveFeedEnabled(filters.feedId, anyFromSelected, prior),
        count: 0,
      },
    ];
  };

  let queryMatched: RecoveryArticle[] = mapped;
  if (filters.appliedQuery.trim()) {
    try {
      queryMatched = mapped.filter(
        (article) =>
          matchesOfflineSearchFilters(
            article,
            filters.appliedQuery,
            feedMetaById,
          ).matched,
      );
    } catch (error) {
      if (error instanceof SearchQueryError) {
        if (error.message === EMPTY_SEARCH_QUERY_MESSAGE) {
          return {
            articles: [],
            reasonCounts: { ...EMPTY_COUNTS },
            feeds: buildSelectedOnlyFeeds(),
          };
        }
        return {
          articles: [],
          reasonCounts: { ...EMPTY_COUNTS },
          feeds: buildSelectedOnlyFeeds(),
          errorMessage: error.message,
        };
      }
      throw error;
    }
  }

  const feedMap: Record<string, RecoveryFeedOption> = Object.create(null);
  for (const article of queryMatched) {
    const id = article.feedId || '';
    if (!id) continue;
    const prior = previousFeeds.find((f) => f.id === id);
    const enabled = resolveFeedEnabled(id, article, prior);
    const entry =
      feedMap[id] ||
      (feedMap[id] = {
        id,
        title: article.feedTitle || 'Unknown source',
        enabled,
        count: 0,
      });
    if (matchesActiveReason(effectiveHideReason(article), filters.reason)) {
      entry.count += 1;
    }
  }

  if (filters.feedId && !feedMap[filters.feedId]) {
    const fallback = buildSelectedOnlyFeeds()[0];
    if (fallback) {
      feedMap[filters.feedId] = fallback;
    }
  }

  const feeds = Object.values(feedMap).sort(
    (a, b) =>
      a.title.toLowerCase().localeCompare(b.title.toLowerCase()) ||
      a.id.localeCompare(b.id),
  );

  const feedAndQueryMatched = filters.feedId
    ? queryMatched.filter((article) => article.feedId === filters.feedId)
    : queryMatched;

  const reasonCounts: RecoveryReasonCounts = { ...EMPTY_COUNTS };
  for (const item of feedAndQueryMatched) {
    const reason = effectiveHideReason(item);
    reasonCounts[reason] += 1;
    reasonCounts.all += 1;
    if (reason !== 'hide_on_open') reasonCounts.actionable += 1;
  }

  const articles = feedAndQueryMatched.filter((item) =>
    matchesActiveReason(effectiveHideReason(item), filters.reason),
  );

  return {
    articles,
    reasonCounts,
    feeds,
  };
}

export type RecoveryEmptyStateDescription = {
  heading: string;
  subtitle: string;
  showResetFilters: boolean;
  showHiddenOnOpen: boolean;
};

export function describeRecoveryEmptyState(options: {
  nextCursor: string | null;
  selectedReason: RecoveryReasonFilter;
  selectedFeedId: string;
  appliedQuery: string;
  hideOnOpenCount: number;
}): RecoveryEmptyStateDescription {
  const {
    nextCursor,
    selectedReason,
    selectedFeedId,
    appliedQuery,
    hideOnOpenCount,
  } = options;
  const hasExplicitFilter = Boolean(
    appliedQuery.trim() ||
    selectedFeedId ||
    (selectedReason !== 'actionable' && selectedReason !== 'all'),
  );

  if (nextCursor) {
    return {
      heading: 'More recovery articles available',
      subtitle:
        'Load the next page to continue reviewing hidden and rejected articles.',
      showResetFilters: hasExplicitFilter,
      showHiddenOnOpen: false,
    };
  }

  if (selectedReason === 'actionable' && hideOnOpenCount > 0) {
    return {
      heading: 'No actionable hidden or rejected articles',
      subtitle: `${hideOnOpenCount} ${hideOnOpenCount === 1 ? 'article was' : 'articles were'} hidden automatically after opening.`,
      showResetFilters: Boolean(appliedQuery.trim() || selectedFeedId),
      showHiddenOnOpen: true,
    };
  }

  if (appliedQuery.trim() || selectedFeedId) {
    return {
      heading: 'No matching recovery articles',
      subtitle: 'Try adjusting your search query, feed filter, or hide reason.',
      showResetFilters: true,
      showHiddenOnOpen: false,
    };
  }

  return {
    heading: 'No hidden or rejected articles',
    subtitle: 'Articles you restore will appear in your feeds again.',
    showResetFilters: hasExplicitFilter,
    showHiddenOnOpen: false,
  };
}
