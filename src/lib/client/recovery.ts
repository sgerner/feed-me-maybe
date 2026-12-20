import { SvelteURLSearchParams } from 'svelte/reactivity';
import {
  matchesOfflineVisibility,
  OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
  resolveOfflineHideReason,
  type OfflineArticle,
  type OfflineHideReason,
} from '#lib/offline/index.ts';
import {
  clearOfflineSearchTokenCache,
  EMPTY_SEARCH_QUERY_MESSAGE,
  searchCachedArticles,
  SearchQueryError,
  stripSearchHtml,
  type CachedSearchableArticle,
  type SearchFeedMetadata,
} from '#lib/search-query.ts';
import type { AutoHideAttributionFeature } from '#lib/utils/preference-format.ts';

const registeredWindowClearListeners = new WeakSet<
  (type: string, listener: () => void) => void
>();

function ensureWindowOfflineSearchClearListener(): void {
  if (
    typeof window !== 'undefined' &&
    (window as unknown) !== (globalThis as unknown) &&
    typeof window.addEventListener === 'function' &&
    !registeredWindowClearListeners.has(window.addEventListener)
  ) {
    registeredWindowClearListeners.add(window.addEventListener);
    window.addEventListener(
      OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
      clearOfflineSearchTokenCache,
    );
  }
}

ensureWindowOfflineSearchClearListener();

export type HideReason = OfflineHideReason;

export type RecoveryReasonFilter = 'actionable' | 'all' | HideReason;

export type RecoveryReasonCounts = {
  actionable: number;
  all: number;
  preference_model: number;
  filter_rule: number;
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

export type RecoveryCachedArticle = OfflineArticle & {
  scope?: string | null;
  updatedAt?: number | null;
};

export type RecoveryArticle = {
  id: string;
  title: string;
  url: string;
  externalUrl?: string | null;
  commentsUrl?: string | null;
  author?: string | null;
  summary?: string | null;
  feedId?: string;
  feedTitle: string;
  read: boolean;
  saved: boolean;
  hidden: boolean;
  rejected: boolean;
  thumbsDown: boolean;
  thumbsUp?: boolean;
  boosted?: boolean;
  hideReason?: HideReason;
  matchedFeatures?: AutoHideAttributionFeature[];
  filterRuleMatch?: string | null;
  filterRuleType?: 'block' | 'keep' | null;
  filterRuleScope?: 'global' | 'feed' | null;
  stateChangedAt?: number | null;
  cached?: RecoveryCachedArticle;
};

const MAX_RECOVERY_EXCERPT_CHARS = 280;

function formatRecoveryExcerpt(
  value: string | null | undefined,
): string | null {
  const plain = stripSearchHtml(value);
  if (!plain) return null;
  if (plain.length <= MAX_RECOVERY_EXCERPT_CHARS) return plain;
  let prefix = plain.slice(0, MAX_RECOVERY_EXCERPT_CHARS - 1);
  const lastCode = prefix.charCodeAt(prefix.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    prefix = prefix.slice(0, -1);
  }
  return `${prefix.trimEnd()}…`;
}

export const REASON_OPTIONS: ReadonlyArray<{
  value: RecoveryReasonFilter;
  label: string;
}> = [
  { value: 'actionable', label: 'Actionable' },
  { value: 'preference_model', label: 'Auto-hidden' },
  { value: 'filter_rule', label: 'Filter rule' },
  { value: 'manual_hide', label: 'Manual' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'hide_on_open', label: 'Hidden on open' },
  { value: 'all', label: 'All' },
];

export const EMPTY_COUNTS: RecoveryReasonCounts = {
  actionable: 0,
  all: 0,
  preference_model: 0,
  filter_rule: 0,
  manual_hide: 0,
  rejected: 0,
  hide_on_open: 0,
};

export function effectiveHideReason(article: RecoveryArticle): HideReason {
  return (
    resolveOfflineHideReason({
      hidden: article.hidden || true,
      rejected: article.rejected,
      thumbs_down: article.thumbsDown,
      hide_reason: article.hideReason,
    }) ?? 'manual_hide'
  );
}

function matchesActiveReason(
  reason: HideReason,
  filter: RecoveryReasonFilter,
): boolean {
  if (filter === 'all') return true;
  if (filter === 'actionable') return reason !== 'hide_on_open';
  return reason === filter;
}

export function matchesActiveRecoveryFilter(
  article: Pick<
    RecoveryArticle,
    'hidden' | 'rejected' | 'thumbsDown' | 'hideReason'
  >,
  filters: {
    reason: RecoveryReasonFilter;
    kind?: 'hidden' | null;
  },
): boolean {
  if (filters.kind === 'hidden') {
    return Boolean(article.hidden);
  }
  return matchesActiveReason(
    effectiveHideReason(article as RecoveryArticle),
    filters.reason,
  );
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
  const isHiddenOrRejected = Boolean(
    article.hidden || article.rejected || article.thumbsDown,
  );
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
  const resolvedExternalUrl =
    article.externalUrl !== undefined
      ? article.externalUrl
      : article.cached?.external_url;
  const resolvedCommentsUrl =
    article.commentsUrl !== undefined
      ? article.commentsUrl
      : article.cached?.comments_url;
  const resolvedAuthor =
    article.author !== undefined ? article.author : article.cached?.author;
  const resolvedSummary =
    article.cached?.summary !== undefined
      ? article.cached.summary
      : article.summary;
  const {
    matched_features: cachedMatchedFeatures,
    filter_rule_match: cachedFilterRuleMatch,
    filter_rule_type: cachedFilterRuleType,
    filter_rule_scope: cachedFilterRuleScope,
    ...cachedWithoutMatchedFeatures
  } = article.cached ?? {};
  const resolvedMatchedFeatures =
    isHiddenOrRejected && reason === 'preference_model'
      ? article.matchedFeatures !== undefined
        ? article.matchedFeatures
        : cachedMatchedFeatures
      : undefined;
  const resolvedFilterRuleMatch =
    isHiddenOrRejected && reason === 'filter_rule'
      ? article.filterRuleMatch !== undefined
        ? article.filterRuleMatch
        : cachedFilterRuleMatch
      : undefined;
  const resolvedFilterRuleType =
    isHiddenOrRejected && reason === 'filter_rule'
      ? article.filterRuleType !== undefined
        ? article.filterRuleType
        : cachedFilterRuleType
      : undefined;
  const resolvedFilterRuleScope =
    isHiddenOrRejected && reason === 'filter_rule'
      ? article.filterRuleScope !== undefined
        ? article.filterRuleScope
        : cachedFilterRuleScope
      : undefined;
  return {
    ...cachedWithoutMatchedFeatures,
    id: article.id,
    url: article.url,
    ...(resolvedExternalUrl !== undefined
      ? { external_url: resolvedExternalUrl }
      : {}),
    ...(resolvedCommentsUrl !== undefined
      ? { comments_url: resolvedCommentsUrl }
      : {}),
    title: article.title,
    ...(resolvedAuthor !== undefined ? { author: resolvedAuthor } : {}),
    ...(resolvedSummary !== undefined ? { summary: resolvedSummary } : {}),
    ...(article.feedId ? { feed_id: article.feedId } : {}),
    feed_title: article.feedTitle,
    ...(feedCategory !== undefined ? { feed_category: feedCategory } : {}),
    ...(feedEnabled !== undefined && feedEnabled !== null
      ? { feed_enabled: Boolean(feedEnabled) }
      : {}),
    read: Boolean(article.read),
    saved: Boolean(article.saved),
    hidden: Boolean(article.hidden),
    rejected: Boolean(article.rejected || article.thumbsDown),
    thumbs_down: Boolean(article.thumbsDown),
    ...(typeof article.thumbsUp === 'boolean'
      ? { thumbs_up: article.thumbsUp }
      : {}),
    ...(typeof article.boosted === 'boolean'
      ? { boosted: article.boosted }
      : {}),
    hide_reason: isHiddenOrRejected ? reason : null,
    ...(Array.isArray(resolvedMatchedFeatures) &&
    resolvedMatchedFeatures.length > 0
      ? { matched_features: resolvedMatchedFeatures }
      : {}),
    ...(typeof resolvedFilterRuleMatch === 'string' &&
    resolvedFilterRuleMatch.trim()
      ? {
          filter_rule_match: resolvedFilterRuleMatch.trim(),
          ...(resolvedFilterRuleType === 'block' ||
          resolvedFilterRuleType === 'keep'
            ? { filter_rule_type: resolvedFilterRuleType }
            : {}),
          ...(resolvedFilterRuleScope === 'global' ||
          resolvedFilterRuleScope === 'feed'
            ? { filter_rule_scope: resolvedFilterRuleScope }
            : {}),
        }
      : {}),
    ...(article.stateChangedAt !== undefined
      ? { state_changed_at: article.stateChangedAt }
      : {}),
  };
}

export function mapCachedToRecoveryArticle(
  item: RecoveryCachedArticle,
  feedMetaById?: ReadonlyMap<string, SearchFeedMetadata>,
): RecoveryArticle {
  const rejected = Boolean(item.thumbs_down || item.rejected);
  const hideReason: HideReason =
    resolveOfflineHideReason(item) ?? (rejected ? 'rejected' : 'manual_hide');
  const feedMeta = item.feed_id ? feedMetaById?.get(item.feed_id) : undefined;
  return {
    id: item.id,
    title: item.title,
    url: item.url,
    externalUrl: item.external_url?.trim() || null,
    commentsUrl: item.comments_url?.trim() || null,
    // Lazy so title:/author: scoped offline queries never read summary or body.
    get author() {
      return stripSearchHtml(item.author) || null;
    },
    get summary() {
      return formatRecoveryExcerpt(item.summary);
    },
    feedId: item.feed_id ?? undefined,
    feedTitle: item.feed_title || feedMeta?.title || 'Unknown source',
    read: Boolean(item.read),
    saved: Boolean(item.saved),
    hidden: Boolean(item.hidden),
    rejected,
    thumbsDown: Boolean(item.thumbs_down),
    thumbsUp: Boolean(item.thumbs_up),
    ...(item.boosted !== undefined ? { boosted: Boolean(item.boosted) } : {}),
    hideReason,
    ...(hideReason === 'preference_model' &&
    Array.isArray(item.matched_features) &&
    item.matched_features.length > 0
      ? { matchedFeatures: item.matched_features }
      : {}),
    ...(hideReason === 'filter_rule' &&
    typeof item.filter_rule_match === 'string' &&
    item.filter_rule_match.trim()
      ? {
          filterRuleMatch: item.filter_rule_match.trim(),
          ...(item.filter_rule_type === 'block' ||
          item.filter_rule_type === 'keep'
            ? { filterRuleType: item.filter_rule_type }
            : {}),
          ...(item.filter_rule_scope === 'global' ||
          item.filter_rule_scope === 'feed'
            ? { filterRuleScope: item.filter_rule_scope }
            : {}),
        }
      : {}),
    stateChangedAt:
      item.state_changed_at ??
      item.updatedAt ??
      item.fetched_at ??
      item.published_at ??
      null,
    cached: item,
  };
}

function toCachedSearchableArticle(
  article: RecoveryArticle,
): CachedSearchableArticle {
  ensureWindowOfflineSearchClearListener();
  const cached = article.cached;
  const rawFeedTitle =
    cached?.feed_title !== undefined
      ? cached.feed_title
      : article.feedTitle && article.feedTitle !== 'Unknown source'
        ? article.feedTitle
        : null;
  return {
    id: article.id,
    scope: cached?.scope ?? null,
    url: article.url,
    title: article.title,
    get author() {
      return cached?.author ?? article.author ?? null;
    },
    get summary() {
      return cached?.summary ?? article.summary ?? null;
    },
    get content() {
      return cached?.content ?? null;
    },
    categories: cached?.categories ?? null,
    published_at: cached?.published_at ?? null,
    fetched_at: cached?.fetched_at ?? null,
    updatedAt: cached?.updatedAt ?? null,
    updated_at: cached?.updated_at ?? null,
    feed_id: article.feedId ?? cached?.feed_id ?? null,
    feed_title: rawFeedTitle,
    feed_url: cached?.feed_url ?? null,
    feed_site_url: cached?.feed_site_url ?? null,
    feed_category: cached?.feed_category ?? null,
    feed_enabled: cached?.feed_enabled ?? null,
    cleared_at: cached?.cleared_at ?? null,
    read: article.read,
    saved: article.saved,
    hidden: article.hidden,
    thumbs_up: article.thumbsUp ?? cached?.thumbs_up ?? false,
    thumbs_down: article.thumbsDown,
    rejected: article.rejected,
  };
}

export function matchesOfflineRecoveryQuery(
  article: RecoveryArticle,
  filters: {
    feedId: string;
    appliedQuery: string;
  },
  feedMetadata: ReadonlyArray<SearchFeedMetadata> = [],
): boolean {
  if (filters.feedId && article.feedId !== filters.feedId) {
    return false;
  }
  const trimmed = filters.appliedQuery.trim();
  if (!trimmed) return true;
  try {
    const result = searchCachedArticles([toCachedSearchableArticle(article)], {
      query: trimmed,
      sort: 'recent',
      feeds: feedMetadata,
      constrainToVisibleStream: false,
    });
    return result.articles.length > 0;
  } catch {
    return false;
  }
}

export type OfflineRecoveryProjection = {
  articles: RecoveryArticle[];
  reasonCounts: RecoveryReasonCounts;
  feeds: RecoveryFeedOption[];
  errorMessage?: string;
};

export function projectOfflineRecovery(
  cached: Array<RecoveryCachedArticle>,
  filters: {
    reason: RecoveryReasonFilter;
    kind?: 'hidden' | null;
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

  const previousFeedById = new Map(
    previousFeeds.filter((feed) => Boolean(feed?.id)).map((f) => [f.id, f]),
  );

  const mapped: RecoveryArticle[] = hiddenOrRejected
    .map((item) => mapCachedToRecoveryArticle(item, feedMetaById))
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
    const prior = previousFeedById.get(filters.feedId);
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
  const trimmedQuery = filters.appliedQuery.trim();
  if (trimmedQuery) {
    try {
      const searchable = mapped.map(toCachedSearchableArticle);
      const searchResult = searchCachedArticles(searchable, {
        query: trimmedQuery,
        sort: 'recent',
        feeds: feedMetadata,
        constrainToVisibleStream: false,
      });
      const matchedIds = new Set(searchResult.articles.map((item) => item.id));
      queryMatched = mapped.filter((article) => matchedIds.has(article.id));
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
    const prior = previousFeedById.get(id);
    const enabled = resolveFeedEnabled(id, article, prior);
    const entry =
      feedMap[id] ||
      (feedMap[id] = {
        id,
        title: article.feedTitle || 'Unknown source',
        enabled,
        count: 0,
      });
    if (matchesActiveRecoveryFilter(article, filters)) {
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
    matchesActiveRecoveryFilter(item, filters),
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
  selectedKind?: 'hidden' | null;
  selectedFeedId: string;
  appliedQuery: string;
  hideOnOpenCount: number;
}): RecoveryEmptyStateDescription {
  const {
    nextCursor,
    selectedReason,
    selectedKind = null,
    selectedFeedId,
    appliedQuery,
    hideOnOpenCount,
  } = options;
  const hasExplicitFilter = Boolean(
    appliedQuery.trim() ||
    selectedFeedId ||
    selectedKind === 'hidden' ||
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

  if (
    selectedKind !== 'hidden' &&
    selectedReason === 'actionable' &&
    hideOnOpenCount > 0
  ) {
    return {
      heading: 'No actionable hidden or rejected articles',
      subtitle: `${hideOnOpenCount} ${hideOnOpenCount === 1 ? 'article was' : 'articles were'} hidden automatically after opening.`,
      showResetFilters: Boolean(appliedQuery.trim() || selectedFeedId),
      showHiddenOnOpen: true,
    };
  }

  if (appliedQuery.trim() || selectedFeedId || selectedKind === 'hidden') {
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

export {
  isTransientHttpStatus,
  isTransientNetworkError,
} from '#lib/offline/transient.ts';

export type RecoveryCompensatingMutationInput = {
  articleId: string;
  type: 'hide' | 'thumbs_down' | 'unthumbs_up';
  blockedStatus?: number;
};

export function buildCompensatingRecoveryUndoMutations(
  snapshotArticles: ReadonlyArray<RecoveryArticle>,
  actionKind: 'restore' | 'boost' = 'restore',
  options?: { blockedStatus?: number },
): RecoveryCompensatingMutationInput[] {
  const blockedStatus = options?.blockedStatus;
  const mutations: RecoveryCompensatingMutationInput[] = [];
  for (const item of snapshotArticles) {
    const wasRejected = Boolean(
      item.rejected ||
      item.thumbsDown ||
      effectiveHideReason(item) === 'rejected',
    );
    if (wasRejected) {
      mutations.push({
        articleId: item.id,
        type: 'thumbs_down',
        ...(blockedStatus !== undefined ? { blockedStatus } : {}),
      });
      continue;
    }
    if (actionKind === 'boost' && !item.thumbsUp) {
      mutations.push({
        articleId: item.id,
        type: 'unthumbs_up',
        ...(blockedStatus !== undefined ? { blockedStatus } : {}),
      });
    }
    mutations.push({
      articleId: item.id,
      type: 'hide',
      ...(blockedStatus !== undefined ? { blockedStatus } : {}),
    });
  }
  return mutations;
}

export function applyCompensatingUndoToRecoveryArticle(
  item: RecoveryArticle,
  actionKind: 'restore' | 'boost' = 'restore',
): RecoveryArticle {
  const wasRejected = Boolean(
    item.rejected ||
    item.thumbsDown ||
    effectiveHideReason(item) === 'rejected',
  );
  if (wasRejected) {
    return {
      ...item,
      hidden: true,
      rejected: true,
      thumbsDown: true,
      thumbsUp: false,
      hideReason: 'rejected',
    };
  }
  return {
    ...item,
    hidden: true,
    rejected: false,
    thumbsDown: false,
    ...(actionKind === 'boost' && !item.thumbsUp ? { thumbsUp: false } : {}),
    hideReason: 'manual_hide',
  };
}
