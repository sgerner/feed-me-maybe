<script lang="ts">
  import { fromAction } from 'svelte/attachments';
  import { getContext, onDestroy, onMount, tick, untrack } from 'svelte';
  import { SvelteSet, SvelteURLSearchParams } from 'svelte/reactivity';
  import { afterNavigate, beforeNavigate, goto } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import type { PageProps } from './$types';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import PaginationControl from '#lib/components/PaginationControl.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import FeedToolbar, {
    type FeedToolbarMarkAllReadConfig,
  } from '#lib/components/FeedToolbar.svelte';
  import SpinnerButton from '#lib/components/SpinnerButton.svelte';
  import ToggleButton from '#lib/components/ToggleButton.svelte';
  import {
    buildSignInHref,
    clearSessionExpired,
    isSessionExpired,
    markSessionExpired,
    subscribeSessionAuth,
  } from '#lib/client/auth.ts';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import { readSessionFeedToken } from '#lib/client/feed-token-session.ts';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import {
    createSavedSearchesLoader,
    normalizeSavedSearchItem,
    sortSavedSearches,
    type SavedSearchItem,
  } from '#lib/client/saved-searches.ts';
  import {
    createFocusGuard,
    escapeDismiss,
    findArticleCardAnchor,
    findElementById,
    focusElement,
    guardAriaDisabledClick,
    restorePaginationFocus,
  } from '#lib/utils/focus.ts';
  import {
    applyTriageActionToArticle,
    invalidateReaderCounts,
    matchesSearchStateFilters,
    OFFLINE_SYNC_RECONCILED_EVENT,
    type ReaderHideReason,
    type ScopedMarkReadResponse,
  } from '#lib/client/triage.ts';
  import type { AutoHideAttributionFeature } from '#lib/utils/preference-format.ts';
  import {
    getCachedArticles,
    hasSyntheticOfflineFallback,
    isTransientHttpStatus,
    OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
    reconcileArticlesWithOfflineState,
    searchCachedArticles,
    type OfflineArticle,
  } from '#lib/offline/index.ts';
  import {
    applyOperatorSuggestionToQuery,
    clearQueryFilters,
    deriveToolbarStateFromQuery,
    getSearchOperatorSuggestions,
    parseSearchQuery,
    SearchQueryError,
    setQueryCategoryFilter,
    setQueryCustomDateRange,
    setQueryDatePreset,
    setQueryFeedFilter,
    setQueryScope,
    setQueryStateFilter,
    stripIncompleteTrailingOperators,
    toggleQueryFeedExclusion,
    tokenizeSearchInput,
    type FeedPickerOption,
    type SearchDatePresetValue,
    type SearchOperatorSuggestion,
    type SearchScope,
  } from '#lib/search-dsl.ts';
  import {
    READER_QUEUE_STORAGE_KEY,
    readDismissedQueueIds,
    type ReaderQueuePagination,
  } from '#lib/reader-queue.ts';
  import {
    applyMatchCountDelta,
    buildSearchOriginUrl,
    canonicalizeSearchQuery,
    findActiveSavedSearchId,
    formatFeedPickerLabel,
    isReadOnlySearchQuery,
    isSavedSearchLoaded,
    isSearchSort,
    parseSearchSort,
    resolveEffectiveSearchSort,
    SEARCH_STATE_FILTERS,
    type SearchSort,
    type SearchStateFilter,
  } from '#lib/search-query.ts';
  import {
    applyFeedStateMutationToSearches,
    describeSearchReturnTarget,
    FEED_STATE_SYNC_EVENT,
    type FeedStateSyncEventDetail,
    SHELL_FEED_STATE_CONTEXT_KEY,
    type ShellFeedStateContext,
    type UrlLike,
  } from '#lib/utils/sidebar-state.ts';
  import {
    buildSyndicationUrl,
    buildTokensSettingsHref,
    type SyndicationFormat,
  } from '#lib/syndication.ts';

  let { data: pageData }: Partial<PageProps> = $props();

  type Article = {
    id: string;
    feed_id?: string | null;
    url: string;
    external_url?: string | null;
    comments_url?: string | null;
    title: string;
    author?: string | null;
    categories?: string | null;
    summary?: string | null;
    image_url?: string | null;
    published_at?: number | null;
    fetched_at?: number | null;
    reading_time_minutes?: number | null;
    feed_title?: string | null;
    feed_title_highlight?: string | null;
    title_highlight?: string | null;
    summary_highlight?: string | null;
    content_highlight?: string | null;
    feed_site_url?: string | null;
    feed_category?: string | null;
    feed_open_mode?: string | null;
    feed_url?: string | null;
    feed_enabled?: boolean | number | null;
    saved?: boolean | null;
    snoozed_until?: number | null;
    read?: boolean | null;
    read_at?: number | null;
    hidden?: boolean | null;
    hide_reason?: ReaderHideReason | null;
    matched_features?: AutoHideAttributionFeature[];
    rejected?: boolean | null;
    hide_on_open?: boolean | null;
    thumbs_up?: boolean | null;
    boosted?: boolean | null;
    thumbs_down?: boolean | null;
  };

  type SavedSearchErrorField = 'name' | 'query' | 'sort' | 'form';

  type SearchResponse = {
    articles?: Article[];
    total?: number;
    totalArticles?: number;
    nextCursor?: string | null;
    sort?: SearchSort;
  };

  type SearchSessionSnapshot = {
    scope: string;
    articles: Article[];
    nextCursor: string | null;
    total: number;
    sort: SearchSort;
    activeSearchQuery: string;
    activeSearchSort: SearchSort;
    scrollTop: number;
    awaitingReaderReturn?: boolean;
  };

  const MAX_SNAPSHOT_ITEMS = 250;
  const SEARCH_SNAPSHOT_KEY_PREFIX = 'feed-me-maybe:search-snapshot:';
  const ARTICLE_LIST_SCROLL_KEY_PREFIX = 'feed-me-maybe:article-list-scroll:';
  const RECENT_SEARCHES_KEY_PREFIX = 'feed-me-maybe:recent-searches:';
  const MAX_RECENT_SEARCHES = 8;

  const FILTERS = SEARCH_STATE_FILTERS;

  const SCOPE_OPTIONS: ReadonlyArray<{ value: SearchScope; label: string }> = [
    { value: 'all', label: 'All fields' },
    { value: 'title', label: 'Title' },
    { value: 'content', label: 'Content' },
    { value: 'author', label: 'Author' },
    { value: 'domain', label: 'Domain' },
    { value: 'url', label: 'URL' },
  ];

  const DATE_PRESET_OPTIONS: ReadonlyArray<{
    value: SearchDatePresetValue;
    label: string;
  }> = [
    { value: '', label: 'Any time' },
    { value: '24h', label: 'Last 24 hours' },
    { value: '7d', label: 'Last 7 days' },
    { value: '30d', label: 'Last 30 days' },
    { value: 'P1Y', label: 'Past year' },
    { value: 'custom', label: 'Custom range' },
  ];

  const SORT_OPTIONS: Array<{ value: SearchSort; label: string }> = [
    { value: 'relevance', label: 'Relevance' },
    { value: 'recent', label: 'Newest' },
    { value: 'oldest', label: 'Oldest' },
  ];

  function sortLabel(value: SearchSort): string {
    if (value === 'recent') return 'Newest';
    if (value === 'oldest') return 'Oldest';
    return 'Relevance';
  }

  const shellFeedState = getContext<ShellFeedStateContext | undefined>(
    SHELL_FEED_STATE_CONTEXT_KEY,
  );
  const SortLabelUnused = sortLabel;
  void SortLabelUnused;

  function offlineScope(): string {
    return (
      shellFeedState?.getUserId() || String(pageStore.data?.userId || 'admin')
    );
  }

  function canQueryUseRelevance(rawQuery: string): boolean {
    const trimmed = rawQuery.trim();
    if (!trimmed) return false;
    return resolveEffectiveSearchSort(trimmed, 'relevance') === 'relevance';
  }

  const initialSavedSearches = sortSavedSearches(
    untrack(() => {
      const isOfflineShell = hasSyntheticOfflineFallback(
        pageData,
        pageStore.data,
      );
      const pageItems = pageData?.savedSearches;
      const cachedItems = shellFeedState?.getSavedSearches();
      if (isOfflineShell && cachedItems?.length) return cachedItems;
      if (
        Array.isArray(pageItems) &&
        (!isOfflineShell || pageItems.length > 0)
      ) {
        return pageItems;
      }
      return (
        ((pageStore.data?.savedSearches ||
          pageData?.pinnedSearches ||
          pageStore.data?.pinnedSearches) as
          Partial<SavedSearchItem>[] | undefined) ||
        shellFeedState?.getSavedSearches() ||
        []
      );
    }).map(normalizeSavedSearchItem),
  );

  let query = $state('');
  let sort = $state<SearchSort>('relevance');
  let activeSearchQuery = $state('');
  let activeSearchSort = $state<SearchSort>('relevance');
  let preferredSort = $state<SearchSort | null>(null);
  let returnStreamUrl = $state<UrlLike | null>(null);
  let articles = $state<Article[]>([]);
  let baseTotal = $state(0);
  let snapshotCountDelta = $state(0);
  const total = $derived(applyMatchCountDelta(baseTotal, snapshotCountDelta));
  let nextCursor = $state<string | null>(null);
  let boundedNextCursor = $state<string | null>(null);
  let loading = $state(false);
  let loadingMore = $state(false);
  let searched = $state(false);
  let offlineResults = $state(false);
  let browserOffline = $state(
    typeof navigator !== 'undefined' && navigator.onLine === false,
  );
  let refreshingLive = $state(false);
  let errorMessage = $state('');
  let searchUnauthorized = $state(false);
  let loadMoreError = $state('');
  let loadMoreUnauthorized = $state(false);
  let savedSearchUnauthorized = $state(false);
  let statusAnnouncement = $state('');
  let savedSearches = $state<SavedSearchItem[]>(initialSavedSearches);
  let showSaveSearch = $state(false);
  let savingSearch = $state(false);
  let pinningSavedSearchIds = $state<Record<string, boolean>>({});
  let deletingSavedSearchIds = $state<Record<string, boolean>>({});
  let showSavedSearchDetails = $state(initialSavedSearches.length > 0);
  let autoExpandedSavedSearches = initialSavedSearches.length > 0;
  let showFilters = $state(false);
  let customDateMode = $state(false);
  let customDateFromInput = $state('');
  let customDateToInput = $state('');
  let recentSearches = $state<string[]>([]);
  let saveSearchName = $state('');
  let saveSearchPinned = $state(true);
  let pendingRelevanceRefreshCount = $state(0);
  let savedSearchError = $state('');
  let savedSearchErrorId = $state<string | null>(null);
  let savedSearchErrorField = $state<SavedSearchErrorField | null>(null);
  let editingSavedSearchId = $state<string | null>(null);
  let editingSavedSearchName = $state('');
  let searchInputEl = $state<HTMLInputElement | null>(null);
  let searchSubmitButtonEl = $state<HTMLButtonElement | null>(null);
  let matchingFeedsEl = $state<HTMLDivElement | null>(null);
  let retrySearchButtonEl = $state<HTMLButtonElement | null>(null);
  let offlineRefreshButtonEl = $state<HTMLButtonElement | null>(null);
  let inputFocused = $state(false);
  let suggestionsDismissed = $state(false);
  let cursorIndex = $state(0);
  let activeSuggestionIndex = $state(-1);
  let saveSearchToggleEl = $state<HTMLButtonElement | null>(null);
  let saveSearchFormEl = $state<HTMLFormElement | null>(null);
  let saveSearchNameInputEl = $state<HTMLInputElement | null>(null);
  let loadMoreButtonEl = $state<HTMLButtonElement | null>(null);
  let toolbarRef = $state<{ triggerMarkAllRead: () => void } | null>(null);
  let lastMarkReadArticles: Article[] = [];
  let editingSavedSearchQuery = $state('');
  let editingSavedSearchSort = $state<SearchSort>('relevance');
  let editingSavedSearchPinned = $state(false);
  let lastAppliedUrlSearch: string | null = null;
  let reloadingSameUrlFromNav = false;
  let lastServerSavedSearchesRef: unknown = untrack(
    () => pageData?.savedSearches ?? pageStore.data?.savedSearches,
  );
  let searchSequence = 0;
  let refreshLiveSequence = 0;
  let searchController: AbortController | null = null;
  let loadMoreController: AbortController | null = null;
  let liveSearchController: AbortController | null = null;
  let liveSearchTimer: ReturnType<typeof setTimeout> | null = null;
  const seenSearchArticleIds = new SvelteSet<string>();
  const pendingLiveCandidateIds = new SvelteSet<string>();
  let scrollContainerEl: HTMLElement | null = null;
  let lastKnownScrollTop = 0;
  let restoringSearchScroll = false;
  let scrollSnapshotTimer: ReturnType<typeof setTimeout> | null = null;
  let awaitingReaderReturnFlag = false;

  const savedSearchesLoader = createSavedSearchesLoader({
    onLoaded: (next) => {
      savedSearches = next;
      if (next.length > 0 && !autoExpandedSavedSearches) {
        showSavedSearchDetails = true;
        autoExpandedSavedSearches = true;
      }
    },
  });

  const availableFeeds = $derived.by<FeedPickerOption[]>(() => {
    const pageFeeds = pageStore.data.feeds as
      | Array<{
          id?: unknown;
          title?: unknown;
          category?: unknown;
          url?: unknown;
          site_url?: unknown;
        }>
      | undefined;
    const rawFeeds = pageFeeds?.length
      ? pageFeeds
      : (shellFeedState?.getFeeds() ?? []);
    return rawFeeds
      .map((feed) => ({
        id: String(feed.id || '').trim(),
        title: String(feed.title || feed.id || '').trim(),
        category:
          typeof feed.category === 'string' ? feed.category.trim() : null,
        url: typeof feed.url === 'string' ? feed.url.trim() : null,
        site_url:
          typeof feed.site_url === 'string' ? feed.site_url.trim() : null,
      }))
      .filter((feed) => Boolean(feed.id && feed.title));
  });

  const availableCategories = $derived.by<string[]>(() => {
    const rawCategories =
      (pageStore.data.feedCategories as string[] | undefined) || [];
    if (rawCategories.length > 0) {
      return rawCategories.map((c) => String(c).trim()).filter(Boolean);
    }
    const unique: string[] = [];
    for (const feed of availableFeeds) {
      if (feed.category && !unique.includes(feed.category)) {
        unique.push(feed.category);
      }
    }
    return unique.sort((a, b) => a.localeCompare(b));
  });

  const derivedToolbar = $derived(
    deriveToolbarStateFromQuery(query, availableFeeds, availableCategories),
  );
  const activeFilter = $derived(derivedToolbar.stateFilter);
  const activeScope = $derived(derivedToolbar.scope);
  const activeFeed = $derived(derivedToolbar.feedValue);
  const activeCategory = $derived(derivedToolbar.categoryValue);
  const activeDatePreset = $derived(derivedToolbar.datePreset);
  const showCustomDateRange = $derived(
    customDateMode || activeDatePreset === 'custom',
  );
  const selectedDatePreset = $derived<SearchDatePresetValue>(
    showCustomDateRange ? 'custom' : activeDatePreset,
  );
  const customDateRangeInvalid = $derived(
    Boolean(
      customDateFromInput &&
      customDateToInput &&
      customDateFromInput > customDateToInput,
    ),
  );
  const hasResettableFilters = $derived(
    derivedToolbar.activeFilterCount > 0 || customDateMode,
  );
  const activeFeedOption = $derived(
    activeFeed
      ? (availableFeeds.find(
          (feed) =>
            feed.id.trim().toLowerCase() === activeFeed.trim().toLowerCase(),
        ) ?? null)
      : null,
  );
  const returnStreamTarget = $derived(
    describeSearchReturnTarget(returnStreamUrl, availableFeeds),
  );
  const currentBuiltQuery = $derived(stripIncompleteTrailingOperators(query));
  const canSortByRelevance = $derived(canQueryUseRelevance(currentBuiltQuery));
  const effectiveSort = $derived<SearchSort>(
    resolveEffectiveSearchSort(
      currentBuiltQuery,
      searched ? sort : preferredSort,
    ),
  );
  const editingCanSortByRelevance = $derived(
    canQueryUseRelevance(editingSavedSearchQuery),
  );

  const operatorSuggestions = $derived<SearchOperatorSuggestion[]>(
    inputFocused
      ? getSearchOperatorSuggestions(
          query,
          cursorIndex,
          availableFeeds,
          availableCategories,
          8,
        )
      : [],
  );
  const showOperatorSuggestions = $derived(
    inputFocused && !suggestionsDismissed && operatorSuggestions.length > 0,
  );
  const showRecentSearches = $derived(
    inputFocused && !suggestionsDismissed && recentSearches.length > 0,
  );
  const showFocusPanel = $derived(
    showOperatorSuggestions || showRecentSearches,
  );

  $effect(() => {
    const preset = derivedToolbar.datePreset;
    const derivedFrom = derivedToolbar.customDateFrom;
    const derivedTo = derivedToolbar.customDateTo;
    if (preset === 'custom') {
      customDateMode = true;
      customDateFromInput = derivedFrom;
      customDateToInput = derivedTo;
    } else if (preset !== '') {
      customDateMode = false;
      customDateFromInput = '';
      customDateToInput = '';
    } else if (!untrack(() => customDateMode)) {
      customDateFromInput = '';
      customDateToInput = '';
    }
  });

  function recentSearchesStorageKey(scope = offlineScope()): string {
    return `${RECENT_SEARCHES_KEY_PREFIX}${scope}`;
  }

  function normalizeRecentSearchList(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const seen = new SvelteSet<string>();
    const normalized: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      normalized.push(trimmed);
      if (normalized.length >= MAX_RECENT_SEARCHES) break;
    }
    return normalized;
  }

  function readRecentSearches(scope = offlineScope()): string[] {
    if (typeof localStorage === 'undefined') return [];
    try {
      const raw = localStorage.getItem(recentSearchesStorageKey(scope));
      if (!raw) return [];
      return normalizeRecentSearchList(JSON.parse(raw));
    } catch {
      return [];
    }
  }

  function writeRecentSearches(items: string[], scope = offlineScope()): void {
    if (typeof localStorage === 'undefined') return;
    try {
      const key = recentSearchesStorageKey(scope);
      if (items.length === 0) {
        localStorage.removeItem(key);
      } else {
        localStorage.setItem(key, JSON.stringify(items));
      }
    } catch {
      // Ignore storage failures in private browsing or quota-exhausted environments.
    }
  }

  function recordRecentSearch(rawQuery: string): void {
    const trimmed = rawQuery.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    const next = [
      trimmed,
      ...recentSearches.filter((item) => item.toLowerCase() !== lower),
    ].slice(0, MAX_RECENT_SEARCHES);
    recentSearches = next;
    writeRecentSearches(next);
  }

  function removeRecentSearch(targetQuery: string): void {
    const lower = targetQuery.trim().toLowerCase();
    const next = recentSearches.filter((item) => item.toLowerCase() !== lower);
    recentSearches = next;
    writeRecentSearches(next);
  }

  function clearRecentSearches(): void {
    recentSearches = [];
    writeRecentSearches([]);
  }

  function clearAllRecentSearchesStorage(): void {
    recentSearches = [];
    if (typeof localStorage === 'undefined') return;
    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && key.startsWith(RECENT_SEARCHES_KEY_PREFIX)) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) {
        localStorage.removeItem(key);
      }
      localStorage.removeItem(recentSearchesStorageKey());
    } catch {
      // Ignore storage failures in private browsing or restricted environments.
    }
  }

  function applyRecentSearch(recentQuery: string): void {
    const trimmed = recentQuery.trim();
    if (!trimmed) return;
    query = trimmed;
    cursorIndex = trimmed.length;
    suggestionsDismissed = true;
    activeSuggestionIndex = -1;
    showFilters = true;
    resetSearchScrollAndSnapshot();
    void runSearch(true, { allowIncompleteStrip: true });
  }

  $effect(() => {
    const scope = offlineScope();
    recentSearches = readRecentSearches(scope);
  });

  afterNavigate((navigation) => {
    if (navigation.to?.url.pathname !== '/search') {
      returnStreamUrl = null;
      return;
    }
    const fromUrl = navigation.from?.url;
    if (fromUrl && fromUrl.pathname !== '/search') {
      returnStreamUrl = fromUrl;
    }
  });

  onMount(() => {
    if (
      !returnStreamUrl &&
      typeof document !== 'undefined' &&
      typeof window !== 'undefined' &&
      document.referrer
    ) {
      try {
        const refUrl = new URL(document.referrer);
        if (
          refUrl.origin === window.location.origin &&
          refUrl.pathname !== '/search'
        ) {
          returnStreamUrl = refUrl;
        }
      } catch {
        // Ignore invalid referrer URLs.
      }
    }
    const unsubscribeSessionAuth = subscribeSessionAuth((expired) => {
      if (!expired) {
        searchUnauthorized = false;
        loadMoreUnauthorized = false;
        savedSearchUnauthorized = false;
      }
    });
    const handleFeedStateSync = (event: Event) => {
      const detail = (event as CustomEvent<FeedStateSyncEventDetail>).detail;
      if (!detail || detail.phase !== 'apply') return;
      if (
        detail.mutation.type !== 'rename_category' &&
        detail.mutation.type !== 'clear_category'
      ) {
        return;
      }
      savedSearches = sortSavedSearches(
        applyFeedStateMutationToSearches(savedSearches, detail.mutation),
      );
    };
    window.addEventListener(FEED_STATE_SYNC_EVENT, handleFeedStateSync);
    const syncBrowserOffline = () => {
      browserOffline =
        typeof navigator !== 'undefined' && navigator.onLine === false;
    };
    syncBrowserOffline();
    const handleOnline = () => {
      syncBrowserOffline();
      if (
        searched &&
        offlineResults &&
        !browserOffline &&
        !searchUnauthorized &&
        !isSessionExpired()
      ) {
        void refreshLiveSearch({ silent: true });
      }
    };
    const handleOffline = () => {
      syncBrowserOffline();
    };
    const handleOfflineSyncReconciled = (event: Event) => {
      syncBrowserOffline();
      const detailScope = (event as CustomEvent<{ scope?: string } | undefined>)
        .detail?.scope;
      if (detailScope && detailScope !== offlineScope()) return;
      if (
        searched &&
        offlineResults &&
        !browserOffline &&
        !searchUnauthorized &&
        !isSessionExpired()
      ) {
        void refreshLiveSearch({ silent: true });
      }
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener(
      OFFLINE_SYNC_RECONCILED_EVENT,
      handleOfflineSyncReconciled,
    );
    return () => {
      unsubscribeSessionAuth();
      window.removeEventListener(FEED_STATE_SYNC_EVENT, handleFeedStateSync);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener(
        OFFLINE_SYNC_RECONCILED_EVENT,
        handleOfflineSyncReconciled,
      );
    };
  });

  function parseReaderHideReason(value: unknown): ReaderHideReason | null {
    return value === 'preference_model' ||
      value === 'filter_rule' ||
      value === 'manual_hide' ||
      value === 'rejected' ||
      value === 'hide_on_open' ||
      value === 'cleared'
      ? value
      : null;
  }

  function toListArticle(article: Record<string, unknown>): Article {
    const rejected = Boolean(
      article.rejected ?? article.thumbsDown ?? article.thumbs_down,
    );
    const thumbsDown = Boolean(
      article.thumbsDown ?? article.thumbs_down ?? article.rejected,
    );
    return {
      id: String(article.id),
      feed_id:
        (article.feedId as string | null) ??
        (article.feed_id as string | null) ??
        null,
      url: String(article.url || ''),
      external_url:
        (article.externalUrl as string | null) ??
        (article.external_url as string | null) ??
        null,
      comments_url:
        (article.commentsUrl as string | null) ??
        (article.comments_url as string | null) ??
        null,
      title: String(article.title || 'Untitled'),
      author: (article.author as string | null) ?? null,
      categories: (article.categories as string | null) ?? null,
      summary: (article.summary as string | null) ?? null,
      image_url:
        (article.imageUrl as string | null) ??
        (article.image_url as string | null) ??
        null,
      published_at:
        (article.publishedAt as number | null) ??
        (article.published_at as number | null) ??
        null,
      fetched_at:
        (article.fetchedAt as number | null) ??
        (article.fetched_at as number | null) ??
        null,
      feed_title:
        (article.feedTitle as string | null) ??
        (article.feed_title as string | null) ??
        null,
      feed_title_highlight:
        (article.feedTitleHighlight as string | null) ??
        (article.feed_title_highlight as string | null) ??
        null,
      title_highlight:
        (article.titleHighlight as string | null) ??
        (article.title_highlight as string | null) ??
        null,
      summary_highlight:
        (article.summaryHighlight as string | null) ??
        (article.summary_highlight as string | null) ??
        null,
      content_highlight:
        (article.contentHighlight as string | null) ??
        (article.content_highlight as string | null) ??
        null,
      feed_site_url:
        (article.feedSiteUrl as string | null) ??
        (article.feed_site_url as string | null) ??
        null,
      feed_category:
        (article.feedCategory as string | null) ??
        (article.feed_category as string | null) ??
        null,
      feed_open_mode:
        (article.feedOpenMode as string | null) ??
        (article.feed_open_mode as string | null) ??
        null,
      feed_url:
        (article.feedUrl as string | null) ??
        (article.feed_url as string | null) ??
        null,
      feed_enabled:
        (article.feedEnabled as boolean | number | null) ??
        (article.feed_enabled as boolean | number | null) ??
        null,
      read: Boolean(article.read),
      read_at:
        (article.readAt as number | null) ??
        (article.read_at as number | null) ??
        null,
      reading_time_minutes:
        (article.readingTimeMinutes as number | null) ??
        (article.reading_time_minutes as number | null) ??
        null,
      saved: Boolean(article.saved),
      snoozed_until:
        (article.snoozedUntil as number | null) ??
        (article.snoozed_until as number | null) ??
        null,
      hidden: Boolean(article.hidden),
      hide_reason: parseReaderHideReason(
        article.hideReason ?? article.hide_reason,
      ),
      matched_features: Array.isArray(
        article.matchedFeatures ?? article.matched_features,
      )
        ? ((article.matchedFeatures ??
            article.matched_features) as AutoHideAttributionFeature[])
        : undefined,
      rejected,
      hide_on_open: Boolean(article.hideOnOpen ?? article.hide_on_open),
      thumbs_up: Boolean(article.thumbsUp ?? article.thumbs_up),
      boosted: Boolean(article.boosted),
      thumbs_down: thumbsDown,
    };
  }

  const matchedFeeds = $derived.by(() => {
    const seen: Record<string, { id: string; title: string }> =
      Object.create(null);
    for (const article of articles) {
      const feedId = article.feed_id?.trim();
      if (!feedId || seen[feedId]) continue;
      seen[feedId] = {
        id: feedId,
        title: article.feed_title?.trim() || 'Feed',
      };
    }
    return Object.values(seen);
  });

  const activeSearchOrigin = $derived(
    buildSearchOriginUrl(activeSearchQuery, activeSearchSort),
  );

  const searchQueuePagination = $derived<ReaderQueuePagination | null>(
    searched && !offlineResults
      ? {
          kind: 'search',
          nextCursor,
          query: activeSearchQuery,
          sort: activeSearchSort,
        }
      : null,
  );

  const activeParsedFilters = $derived.by(() => {
    if (!searched || !activeSearchQuery) return null;
    try {
      return parseSearchQuery(activeSearchQuery).filters;
    } catch {
      return null;
    }
  });
  const isActiveUnreadOnlySearch = $derived(
    Boolean(activeParsedFilters?.unread && !activeParsedFilters?.read),
  );

  function resetLiveSearchState(nextArticles?: readonly Article[]): void {
    if (liveSearchTimer) {
      clearTimeout(liveSearchTimer);
      liveSearchTimer = null;
    }
    liveSearchController?.abort();
    liveSearchController = null;
    pendingLiveCandidateIds.clear();
    pendingRelevanceRefreshCount = 0;
    seenSearchArticleIds.clear();
    if (nextArticles) {
      for (const item of nextArticles) {
        seenSearchArticleIds.add(item.id);
      }
    }
  }

  function handleSnapshotCountDelta(delta: number): void {
    snapshotCountDelta = Math.max(-baseTotal, snapshotCountDelta + delta);
  }

  function matchesActiveSearchArticle(article: Article): boolean {
    const filters = activeParsedFilters ?? {};
    if (filters.excludeHidden && article.hidden) return false;
    return matchesSearchStateFilters(article, filters);
  }

  function buildSearchQuery(stripIncomplete = false): string {
    return stripIncomplete
      ? stripIncompleteTrailingOperators(query)
      : query.trim();
  }

  function buildCanonicalSearchOrigin(
    rawQuery: string,
    searchSort?: SearchSort | null,
  ): string {
    return buildSearchOriginUrl(
      rawQuery,
      resolveEffectiveSearchSort(rawQuery, searchSort),
    );
  }

  function searchSnapshotKey(origin: string): string {
    return `${SEARCH_SNAPSHOT_KEY_PREFIX}${origin}`;
  }

  function readArticleListScrollFallback(): number | null {
    try {
      const currentKey = `${ARTICLE_LIST_SCROLL_KEY_PREFIX}${pageStore.url.pathname}${pageStore.url.search}`;
      const raw = sessionStorage.getItem(currentKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { scrollTop?: unknown } | null;
      const value = Number(parsed?.scrollTop);
      return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
    } catch {
      return null;
    }
  }

  function clearArticleListScrollKeys(canonicalOrigin: string): void {
    try {
      sessionStorage.removeItem(
        `${ARTICLE_LIST_SCROLL_KEY_PREFIX}${pageStore.url.pathname}${pageStore.url.search}`,
      );
      sessionStorage.removeItem(
        `${ARTICLE_LIST_SCROLL_KEY_PREFIX}${canonicalOrigin}`,
      );
    } catch {
      // Ignore storage errors.
    }
  }

  function writeSearchSnapshot(
    explicitScrollTop?: number,
    awaitingReaderReturn?: boolean,
  ): void {
    if (typeof window === 'undefined' || !searched || offlineResults) return;
    if (awaitingReaderReturn !== undefined) {
      awaitingReaderReturnFlag = awaitingReaderReturn;
    }
    const origin = buildCanonicalSearchOrigin(
      activeSearchQuery,
      activeSearchSort,
    );
    const scrollTop =
      explicitScrollTop !== undefined
        ? Math.max(0, Math.round(explicitScrollTop))
        : lastKnownScrollTop;
    const boundedArticles = articles.slice(0, MAX_SNAPSHOT_ITEMS);
    const cursorForSnapshot =
      articles.length <= MAX_SNAPSHOT_ITEMS ? nextCursor : boundedNextCursor;
    const snapshot: SearchSessionSnapshot = {
      scope: offlineScope(),
      articles: boundedArticles,
      nextCursor: cursorForSnapshot,
      total,
      sort,
      activeSearchQuery,
      activeSearchSort,
      scrollTop,
      ...(awaitingReaderReturnFlag ? { awaitingReaderReturn: true } : {}),
    };
    try {
      sessionStorage.setItem(
        searchSnapshotKey(origin),
        JSON.stringify(snapshot),
      );
    } catch {
      // Session snapshot is a convenience enhancement; ignore quota failures.
    }
  }

  function readSearchSnapshot(origin: string): SearchSessionSnapshot | null {
    if (typeof window === 'undefined') return null;
    try {
      const raw = sessionStorage.getItem(searchSnapshotKey(origin));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<SearchSessionSnapshot> | null;
      if (!parsed || !Array.isArray(parsed.articles)) return null;
      if (parsed.scope && parsed.scope !== offlineScope()) return null;
      const parsedSort: SearchSort =
        parseSearchSort(parsed.sort) ?? 'relevance';
      const parsedActiveSort: SearchSort =
        parseSearchSort(parsed.activeSearchSort) ?? parsedSort;
      return {
        scope: parsed.scope || offlineScope(),
        articles: parsed.articles
          .slice(0, MAX_SNAPSHOT_ITEMS)
          .map((item) =>
            toListArticle(item as unknown as Record<string, unknown>),
          ),
        nextCursor:
          typeof parsed.nextCursor === 'string' && parsed.nextCursor.trim()
            ? parsed.nextCursor
            : null,
        total: Math.max(0, Number(parsed.total ?? parsed.articles.length) || 0),
        sort: parsedSort,
        activeSearchQuery: String(parsed.activeSearchQuery ?? ''),
        activeSearchSort: parsedActiveSort,
        scrollTop: Math.max(0, Math.round(Number(parsed.scrollTop ?? 0) || 0)),
        awaitingReaderReturn: Boolean(parsed.awaitingReaderReturn),
      };
    } catch {
      return null;
    }
  }

  function clearSearchSnapshot(origin: string): void {
    if (typeof window === 'undefined') return;
    try {
      sessionStorage.removeItem(searchSnapshotKey(origin));
    } catch {
      // Ignore storage errors.
    }
  }

  function resetSearchScrollAndSnapshot(): void {
    awaitingReaderReturnFlag = false;
    const origin = buildCanonicalSearchOrigin(
      buildSearchQuery(true),
      preferredSort,
    );
    clearSearchSnapshot(origin);
    if (activeSearchQuery) {
      clearSearchSnapshot(
        buildCanonicalSearchOrigin(activeSearchQuery, activeSearchSort),
      );
    }
    lastKnownScrollTop = 0;
    if (scrollContainerEl) {
      scrollContainerEl.scrollTop = 0;
    }
  }

  function flushSearchSnapshot(awaitingReaderReturn?: boolean): void {
    if (scrollSnapshotTimer) {
      clearTimeout(scrollSnapshotTimer);
      scrollSnapshotTimer = null;
    }
    if (!searched || offlineResults) return;
    const domScroll = scrollContainerEl
      ? Math.max(0, Math.round(scrollContainerEl.scrollTop))
      : 0;
    const fallbackScroll =
      domScroll > 0
        ? domScroll
        : (readArticleListScrollFallback() ?? lastKnownScrollTop);
    lastKnownScrollTop = fallbackScroll;
    writeSearchSnapshot(fallbackScroll, awaitingReaderReturn);
  }

  async function restoreSearchScrollPosition(targetTop: number): Promise<void> {
    restoringSearchScroll = true;
    lastKnownScrollTop = Math.max(0, Math.round(targetTop));
    await tick();
    await tick();
    const container =
      scrollContainerEl ??
      document.querySelector<HTMLElement>('#main-content, main');
    scrollContainerEl = container;
    if (container) {
      container.scrollTop = lastKnownScrollTop;
    }
    restoringSearchScroll = false;
  }

  function syncInputCursor() {
    cursorIndex = searchInputEl?.selectionStart ?? query.length;
    activeSuggestionIndex = -1;
  }

  function selectOperatorSuggestion(suggestion: SearchOperatorSuggestion) {
    const applied = applyOperatorSuggestionToQuery(
      query,
      cursorIndex,
      suggestion,
    );
    query = applied.query;
    cursorIndex = applied.nextCursor;
    activeSuggestionIndex = -1;
    suggestionsDismissed = suggestion.complete;
    void tick().then(() => {
      if (searchInputEl) {
        if (document.activeElement !== searchInputEl) {
          const dismissed = suggestionsDismissed;
          searchInputEl.focus();
          suggestionsDismissed = dismissed;
        }
        searchInputEl.setSelectionRange(applied.nextCursor, applied.nextCursor);
      }
    });
    if (suggestion.complete) {
      resetSearchScrollAndSnapshot();
      void runSearch(true, { allowIncompleteStrip: true });
    }
  }

  function handleQueryInputKeydown(event: KeyboardEvent) {
    if (event.key === 'ArrowDown' && operatorSuggestions.length > 0) {
      event.preventDefault();
      suggestionsDismissed = false;
      activeSuggestionIndex =
        (activeSuggestionIndex + 1) % operatorSuggestions.length;
      return;
    }
    if (event.key === 'ArrowUp' && operatorSuggestions.length > 0) {
      event.preventDefault();
      suggestionsDismissed = false;
      activeSuggestionIndex =
        activeSuggestionIndex <= 0
          ? operatorSuggestions.length - 1
          : activeSuggestionIndex - 1;
      return;
    }
    if (
      event.key === 'Enter' &&
      showOperatorSuggestions &&
      activeSuggestionIndex >= 0 &&
      operatorSuggestions[activeSuggestionIndex]
    ) {
      event.preventDefault();
      selectOperatorSuggestion(operatorSuggestions[activeSuggestionIndex]);
      return;
    }
    if (event.key === 'Escape' && showFocusPanel) {
      event.preventDefault();
      suggestionsDismissed = true;
      activeSuggestionIndex = -1;
    }
  }

  async function responseError(
    response: Response,
    fallback: string,
  ): Promise<string> {
    try {
      const payload = (await response.json()) as { error?: unknown };
      if (typeof payload.error === 'string' && payload.error.trim()) {
        return payload.error;
      }
    } catch {
      // Use the local fallback when the server response is not JSON.
    }
    return fallback;
  }

  function clearSavedSearchError() {
    savedSearchError = '';
    savedSearchErrorId = null;
    savedSearchErrorField = null;
    savedSearchUnauthorized = false;
  }

  const signInHref = $derived(
    buildSignInHref(
      pageStore.url.pathname,
      pageStore.url.search,
      pageStore.url.hash,
    ),
  );

  async function savedSearchResponseError(
    response: Response,
    fallback: string,
  ): Promise<{ message: string; field: SavedSearchErrorField }> {
    try {
      const payload = (await response.json()) as {
        error?: unknown;
        field?: unknown;
      };
      const message =
        typeof payload.error === 'string' && payload.error.trim()
          ? payload.error
          : fallback;
      const field: SavedSearchErrorField =
        payload.field === 'name' ||
        payload.field === 'query' ||
        payload.field === 'sort'
          ? payload.field
          : 'form';
      return { message, field };
    } catch {
      return { message: fallback, field: 'form' };
    }
  }

  async function syncSearchUrl(params: SvelteURLSearchParams): Promise<void> {
    const nextSearch = params.toString() ? `?${params}` : '';
    const target = `/search${nextSearch}`;
    const current =
      typeof window !== 'undefined'
        ? `${window.location.pathname}${window.location.search}`
        : `${pageStore.url.pathname}${pageStore.url.search}`;
    if (target === current) return;
    lastAppliedUrlSearch = nextSearch;
    try {
      await goto(target, {
        state: pageStore.state,
        shallow: true,
        replace: true,
        reset: false,
      });
    } catch {
      // Non-navigation test contexts or transient router errors should not
      // disrupt search results or throw uncaught rejections.
    }
  }

  async function runOfflineCachedSearch(options: {
    sequence: number;
    searchQuery: string;
    requestedSort: SearchSort;
    updateUrl: boolean;
    params: SvelteURLSearchParams;
    cachedArticles?: OfflineArticle[];
  }): Promise<boolean> {
    const { sequence, searchQuery, requestedSort, updateUrl, params } = options;
    try {
      const cached =
        options.cachedArticles ??
        (await getCachedArticles(offlineScope()).catch(() => []));
      if (sequence !== searchSequence) return false;
      const result = searchCachedArticles(cached, {
        query: searchQuery,
        sort: requestedSort,
        feeds: availableFeeds,
      });
      articles = result.articles.map((article) =>
        toListArticle(article as unknown as Record<string, unknown>),
      );
      resetLiveSearchState(articles);
      sort = result.sort;
      activeSearchQuery = searchQuery;
      activeSearchSort = result.sort;
      baseTotal = result.total;
      snapshotCountDelta = 0;
      nextCursor = null;
      boundedNextCursor = null;
      searched = true;
      offlineResults = true;
      showFilters = true;
      errorMessage = '';
      searchController = null;
      loading = false;
      params.set('sort', result.sort);
      statusAnnouncement = result.articles.length
        ? `Showing ${result.total} ${result.total === 1 ? 'cached match' : 'cached matches'} from your offline reading shelf.`
        : 'No cached stories match this search.';
      if (searchQuery.trim()) {
        recordRecentSearch(searchQuery);
      }
    } catch (offlineError) {
      if (sequence !== searchSequence) return false;
      offlineResults = false;
      articles = [];
      baseTotal = 0;
      snapshotCountDelta = 0;
      nextCursor = null;
      boundedNextCursor = null;
      if (offlineError instanceof SearchQueryError) {
        errorMessage = offlineError.message;
        statusAnnouncement = '';
      } else {
        errorMessage = 'Offline search is unavailable right now.';
        statusAnnouncement = errorMessage;
      }
      return true;
    }
    if (updateUrl) {
      try {
        await syncSearchUrl(params);
      } catch {
        // Keep cached search results intact if router URL sync fails.
      }
    }
    return sequence === searchSequence;
  }

  async function runSearch(
    updateUrl = true,
    options: {
      allowIncompleteStrip?: boolean;
      preserveError?: boolean;
      silent?: boolean;
      trigger?: HTMLElement | null;
      useActiveQuery?: boolean;
      preserveOfflineResultsOnError?: boolean;
    } = {},
  ): Promise<boolean> {
    const focusGuard = options.trigger
      ? createFocusGuard(options.trigger)
      : null;
    const sequence = ++searchSequence;
    searchController?.abort();
    loadMoreController?.abort();
    resetLiveSearchState();
    loadingMore = false;
    loadMoreError = '';
    loadMoreUnauthorized = false;
    const controller = new AbortController();
    searchController = controller;
    if (!options.silent) {
      loading = true;
      statusAnnouncement = 'Searching your library.';
    }
    if (!options.preserveError) {
      errorMessage = '';
    }
    searchUnauthorized = false;
    if (focusGuard?.hadFocus) {
      focusGuard.focusInterim(
        () =>
          searchSubmitButtonEl ??
          searchInputEl ??
          findElementById('search-query'),
      );
    }

    const searchQuery = options.useActiveQuery
      ? activeSearchQuery
      : buildSearchQuery(Boolean(options.allowIncompleteStrip));
    const requestedSort = resolveEffectiveSearchSort(
      searchQuery,
      options.useActiveQuery ? activeSearchSort : preferredSort,
    );
    const params = new SvelteURLSearchParams();
    if (searchQuery) params.set('q', searchQuery);
    params.set('sort', requestedSort);

    let httpErrorMessage: string | null = null;
    try {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return await runOfflineCachedSearch({
          sequence,
          searchQuery,
          requestedSort,
          updateUrl,
          params,
        });
      }
      const response = await fetch(`/api/search?${params.toString()}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(12_000),
        ]),
      });
      if (!response.ok) {
        if (response.status === 401) {
          markSessionExpired();
          searchUnauthorized = true;
          httpErrorMessage =
            'Session expired — sign in to search your library.';
        } else if (isTransientHttpStatus(response.status)) {
          const [cached, fallbackErrorMessage] = await Promise.all([
            getCachedArticles(offlineScope()).catch(() => []),
            responseError(response, 'Search is unavailable right now.'),
          ]);
          if (sequence !== searchSequence) return false;
          if (cached.length > 0) {
            return await runOfflineCachedSearch({
              sequence,
              searchQuery,
              requestedSort,
              updateUrl,
              params,
              cachedArticles: cached,
            });
          }
          httpErrorMessage = fallbackErrorMessage;
        } else {
          httpErrorMessage = await responseError(
            response,
            'Search is unavailable right now.',
          );
        }
        throw new Error(httpErrorMessage);
      }

      clearSessionExpired();
      searchUnauthorized = false;

      const payload = (await response.json()) as SearchResponse;
      if (sequence !== searchSequence) return false;
      sort = isSearchSort(payload.sort) ? payload.sort : requestedSort;
      articles = (payload.articles || []).map((article) =>
        toListArticle(article as unknown as Record<string, unknown>),
      );
      resetLiveSearchState(articles);
      activeSearchQuery = searchQuery;
      activeSearchSort = sort;
      const incomingTotal =
        payload.total ?? payload.totalArticles ?? articles.length;
      baseTotal = incomingTotal;
      snapshotCountDelta = 0;
      nextCursor = payload.nextCursor ?? null;
      boundedNextCursor = nextCursor;
      searched = true;
      offlineResults = false;
      showFilters = true;
      errorMessage = '';
      searchController = null;
      loading = false;
      params.set('sort', sort);
      statusAnnouncement = `${incomingTotal} ${incomingTotal === 1 ? 'match' : 'matches'} found.`;
      lastKnownScrollTop = 0;
      awaitingReaderReturnFlag = false;
      writeSearchSnapshot(0, false);
      if (searchQuery.trim()) {
        recordRecentSearch(searchQuery);
      }

      if (updateUrl) {
        await syncSearchUrl(params);
      }
      return sequence === searchSequence;
    } catch {
      if (controller.signal.aborted || sequence !== searchSequence) {
        return false;
      }
      if (httpErrorMessage === null) {
        return await runOfflineCachedSearch({
          sequence,
          searchQuery,
          requestedSort,
          updateUrl,
          params,
        });
      }
      if (options.preserveOfflineResultsOnError && offlineResults) {
        resetLiveSearchState(articles);
        return true;
      }
      offlineResults = false;
      errorMessage = httpErrorMessage;
      articles = [];
      baseTotal = 0;
      snapshotCountDelta = 0;
      statusAnnouncement = '';
      return true;
    } finally {
      if (sequence === searchSequence) {
        searchController = null;
        loading = false;
        if (focusGuard) {
          await tick();
          focusGuard.restore([
            () => (articles[0] ? findArticleCardAnchor(articles[0].id) : null),
            () => retrySearchButtonEl ?? findElementById('search-retry-button'),
            () => searchInputEl ?? findElementById('search-query'),
          ]);
        }
      }
    }
  }

  async function refreshLiveSearch(
    options: { silent?: boolean; trigger?: HTMLElement | null } = {},
  ): Promise<void> {
    const { silent = false, trigger } = options;
    if (silent && refreshingLive) return;
    const focusGuard = !silent
      ? createFocusGuard(
          trigger ??
            (() =>
              offlineRefreshButtonEl ??
              findElementById('search-offline-refresh-button')),
        )
      : null;
    const refreshSeq = ++refreshLiveSequence;
    refreshingLive = true;
    if (!silent) {
      statusAnnouncement = 'Refreshing live search results.';
    }
    try {
      const settled = await runSearch(false, {
        silent: true,
        useActiveQuery: true,
        preserveOfflineResultsOnError: true,
      });
      if (!settled) return;
      if (!silent && offlineResults) {
        if (searchUnauthorized) {
          statusAnnouncement =
            'Session expired — sign in to refresh live search results.';
        } else if (statusAnnouncement === 'Refreshing live search results.') {
          statusAnnouncement = 'Could not refresh live search results.';
        }
      }
      if (!focusGuard) return;
      await tick();
      if (offlineResults) {
        focusGuard.restore([
          () =>
            offlineRefreshButtonEl ??
            findElementById('search-offline-refresh-button'),
          () => searchInputEl ?? findElementById('search-query'),
        ]);
      } else {
        focusGuard.restore([
          () => (articles[0] ? findArticleCardAnchor(articles[0].id) : null),
          () => retrySearchButtonEl ?? findElementById('search-retry-button'),
          () => searchInputEl ?? findElementById('search-query'),
        ]);
      }
    } finally {
      if (refreshSeq === refreshLiveSequence) {
        refreshingLive = false;
      }
    }
  }

  async function loadMoreSearch(trigger?: HTMLElement | null) {
    if (!nextCursor || loadingMore) return;
    const focusGuard = createFocusGuard(trigger ?? loadMoreButtonEl);
    const sequence = searchSequence;
    const cursor = nextCursor;
    const controller = new AbortController();
    loadMoreController = controller;
    loadingMore = true;
    loadMoreError = '';
    loadMoreUnauthorized = false;
    try {
      const params = new SvelteURLSearchParams({
        q: activeSearchQuery,
        cursor,
        sort: activeSearchSort,
      });
      const response = await fetch(`/api/search?${params}`, {
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(12_000),
        ]),
      });
      if (!response.ok) {
        if (response.status === 401) {
          markSessionExpired();
          loadMoreUnauthorized = true;
          throw new Error('Session expired — sign in to load more results.');
        }
        throw new Error(
          await responseError(response, 'Could not load more results.'),
        );
      }
      clearSessionExpired();
      loadMoreUnauthorized = false;
      const payload = (await response.json()) as SearchResponse;
      if (sequence !== searchSequence) return;
      if (isSearchSort(payload.sort)) {
        sort = payload.sort;
        activeSearchSort = payload.sort;
      }
      const existingIds = new SvelteSet(articles.map((item) => item.id));
      const incoming = (payload.articles || []).map((article) =>
        toListArticle(article as unknown as Record<string, unknown>),
      );
      const deduped = incoming.filter((item) => !existingIds.has(item.id));
      for (const item of deduped) {
        seenSearchArticleIds.add(item.id);
      }
      const firstNewItemId = deduped[0]?.id ?? null;
      const nextArticles = [...articles, ...deduped];
      const incomingCursor = payload.nextCursor ?? null;
      if (nextArticles.length <= MAX_SNAPSHOT_ITEMS) {
        boundedNextCursor = incomingCursor;
      }
      articles = nextArticles;
      const lastItemId = articles[articles.length - 1]?.id ?? null;
      nextCursor = incomingCursor;
      writeSearchSnapshot();
      statusAnnouncement = `Loaded more results. ${articles.length} articles shown.`;
      loadMoreController = null;
      loadingMore = false;
      await tick();
      restorePaginationFocus({
        guard: focusGuard,
        firstNewItemId,
        lastItemId,
        resolveItemAnchor: (id) => findArticleCardAnchor(id),
        paginationButton: () => loadMoreButtonEl,
        fallbackTarget: () => searchInputEl,
      });
    } catch (error) {
      if (controller.signal.aborted || sequence !== searchSequence) return;
      loadMoreError =
        error instanceof Error ? error.message : 'Could not load more results.';
      statusAnnouncement = '';
      loadMoreController = null;
      loadingMore = false;
      await tick();
      restorePaginationFocus({
        guard: focusGuard,
        failed: true,
        lastItemId: articles[articles.length - 1]?.id ?? null,
        resolveItemAnchor: (id) => findArticleCardAnchor(id),
        paginationButton: () => loadMoreButtonEl,
        fallbackTarget: () => searchInputEl,
      });
    } finally {
      if (sequence === searchSequence) {
        loadMoreController = null;
        loadingMore = false;
      }
    }
  }

  const loadedSavedSearchId = $derived(
    searched
      ? findActiveSavedSearchId(savedSearches, {
          query: activeSearchQuery,
          sort: activeSearchSort,
        })
      : null,
  );

  const activeSavedSearch = $derived(
    loadedSavedSearchId
      ? (savedSearches.find((item) => item.id === loadedSavedSearchId) ?? null)
      : null,
  );

  function handleScopedMarkReadApplied(result: ScopedMarkReadResponse): void {
    const affected = new Set(
      result.loadedAffectedArticleIds?.length
        ? result.loadedAffectedArticleIds
        : result.affectedArticleIds,
    );
    lastMarkReadArticles = articles;
    articles = articles.map((item) =>
      affected.has(item.id) ? applyTriageActionToArticle(item, 'read') : item,
    );
    if (isActiveUnreadOnlySearch && result.markedCount > 0) {
      handleSnapshotCountDelta(-result.markedCount);
    }
    void loadSavedSearches().catch(() => {});
  }

  function handleScopedMarkReadUndo(restoredArticleIds: string[]): void {
    const restored = new Set(restoredArticleIds);
    const previousById = new Map(
      lastMarkReadArticles.map((item) => [item.id, item]),
    );
    articles = articles.map((item) => {
      if (!restored.has(item.id)) return item;
      return (
        previousById.get(item.id) ?? applyTriageActionToArticle(item, 'unread')
      );
    });
    if (
      !offlineResults &&
      (typeof navigator === 'undefined' || navigator.onLine !== false)
    ) {
      void runSearch(false, { silent: true });
    }
    void loadSavedSearches().catch(() => {});
  }

  const markAllReadConfig = $derived.by<
    FeedToolbarMarkAllReadConfig | undefined
  >(() => {
    const activeQuery = activeSearchQuery.trim();
    if (!searched || !activeQuery || isReadOnlySearchQuery(activeQuery)) {
      return undefined;
    }
    const scopeLabel = activeSavedSearch?.name?.trim()
      ? `“${activeSavedSearch.name.trim()}”`
      : `“${activeQuery}”`;
    return {
      savedSearchId: loadedSavedSearchId ?? undefined,
      searchQuery: loadedSavedSearchId ? undefined : activeQuery,
      scopeLabel,
      getLoadedArticleIds: () => articles.map((item) => item.id),
      onApplied: handleScopedMarkReadApplied,
      onUndo: handleScopedMarkReadUndo,
    };
  });

  let searchFeedFormat = $state<SyndicationFormat>('rss');
  let cachedFeedToken = $state(readSessionFeedToken());
  let copiedSearchHeaderFeed = $state(false);
  let copiedSavedSearchFeedId = $state<string | null>(null);

  $effect(() => {
    if (typeof window === 'undefined') return;
    cachedFeedToken = readSessionFeedToken();
    const handlePrivateDataCleared = () => {
      cachedFeedToken = '';
      clearAllRecentSearchesStorage();
    };
    window.addEventListener(
      OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
      handlePrivateDataCleared,
    );
    return () => {
      window.removeEventListener(
        OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
        handlePrivateDataCleared,
      );
    };
  });

  const effectiveFeedSearchQuery = $derived(
    (searched ? activeSearchQuery : currentBuiltQuery).trim(),
  );

  const activeSearchFeedUrl = $derived.by(() => {
    if (!cachedFeedToken) return null;
    const origin = pageStore.url.origin || 'http://localhost:3000';
    if (loadedSavedSearchId) {
      return buildSyndicationUrl(origin, {
        stream: 'search',
        format: searchFeedFormat,
        searchId: loadedSavedSearchId,
        token: cachedFeedToken,
      });
    }
    if (effectiveFeedSearchQuery) {
      return buildSyndicationUrl(origin, {
        stream: 'search',
        format: searchFeedFormat,
        query: effectiveFeedSearchQuery,
        sort: effectiveSort,
        token: cachedFeedToken,
      });
    }
    return null;
  });

  const searchTokensBuilderHref = $derived(
    buildTokensSettingsHref({
      stream: 'search',
      format: searchFeedFormat,
      searchId: loadedSavedSearchId,
      query: loadedSavedSearchId ? null : effectiveFeedSearchQuery || null,
      sort: loadedSavedSearchId ? null : effectiveSort,
    }),
  );

  function savedSearchRowTokensHref(savedSearchId: string): string {
    return buildTokensSettingsHref({
      stream: 'search',
      format: searchFeedFormat,
      searchId: savedSearchId,
    });
  }

  async function copySearchClipboardText(value: string): Promise<boolean> {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(value);
        return true;
      } catch {
        // Fall through to textarea fallback.
      }
    }
    if (typeof document === 'undefined') return false;
    try {
      const textarea = document.createElement('textarea');
      textarea.value = value;
      textarea.setAttribute('readonly', 'true');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(textarea);
      return copied;
    } catch {
      return false;
    }
  }

  async function copyActiveSearchFeedUrl(): Promise<void> {
    if (!activeSearchFeedUrl) return;
    const copied = await copySearchClipboardText(activeSearchFeedUrl);
    if (copied) {
      copiedSearchHeaderFeed = true;
      statusAnnouncement = 'Copied outbound search feed URL to clipboard.';
      setTimeout(() => {
        copiedSearchHeaderFeed = false;
      }, 2500);
    }
  }

  async function copySavedSearchRowFeedUrl(
    savedSearch: SavedSearchItem,
  ): Promise<void> {
    if (!cachedFeedToken) return;
    const origin = pageStore.url.origin || 'http://localhost:3000';
    const feedUrl = buildSyndicationUrl(origin, {
      stream: 'search',
      format: searchFeedFormat,
      searchId: savedSearch.id,
      token: cachedFeedToken,
    });
    const copied = await copySearchClipboardText(feedUrl);
    if (copied) {
      copiedSavedSearchFeedId = savedSearch.id;
      statusAnnouncement = `Copied outbound feed URL for ${savedSearch.name}.`;
      setTimeout(() => {
        if (copiedSavedSearchFeedId === savedSearch.id) {
          copiedSavedSearchFeedId = null;
        }
      }, 2500);
    }
  }

  function isSavedSearchCurrentlyLoaded(
    candidate: Pick<SavedSearchItem, 'query' | 'sort'> & { id?: string },
  ): boolean {
    if (!searched) return false;
    if (
      candidate.id &&
      savedSearches.some((item) => item.id === candidate.id)
    ) {
      return loadedSavedSearchId === candidate.id;
    }
    return isSavedSearchLoaded(
      {
        id: candidate.id || '__candidate__',
        query: candidate.query,
        sort: candidate.sort,
      },
      { query: activeSearchQuery, sort: activeSearchSort },
      savedSearches,
    );
  }

  async function loadSavedSearches() {
    await savedSearchesLoader.load();
  }

  async function saveCurrentSearch() {
    const name = saveSearchName.trim();
    const searchQuery = buildSearchQuery(false);
    if (savingSearch) return;
    if (!name) {
      savedSearchError = 'Enter a name for this saved search.';
      savedSearchErrorId = null;
      savedSearchErrorField = 'name';
      return;
    }
    if (!searchQuery) return;
    const focusGuard = createFocusGuard(saveSearchFormEl);
    savingSearch = true;
    clearSavedSearchError();
    try {
      const response = await fetchWithCsrf('/api/searches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          query: searchQuery,
          sort: resolveEffectiveSearchSort(searchQuery, preferredSort),
          pinned: saveSearchPinned,
        }),
      });
      if (!response.ok) {
        if (response.status === 401) {
          markSessionExpired();
          savedSearchUnauthorized = true;
          savedSearchError =
            'Session expired — sign in to manage saved searches.';
          savedSearchErrorId = null;
          savedSearchErrorField = 'form';
          return;
        }
        const failed = await savedSearchResponseError(
          response,
          'Could not save this search.',
        );
        savedSearchError = failed.message;
        savedSearchErrorId = null;
        savedSearchErrorField = failed.field;
        return;
      }
      clearSessionExpired();
      const payload = (await response.json()) as {
        search?: Partial<SavedSearchItem>;
      };
      if (payload.search) {
        const created = normalizeSavedSearchItem(payload.search);
        savedSearches = sortSavedSearches([
          created,
          ...savedSearches.filter((item) => item.id !== created.id),
        ]);
        showSavedSearchDetails = true;
        autoExpandedSavedSearches = true;
        if (
          created.sort !== sort ||
          created.sort !== preferredSort ||
          pageStore.url.searchParams.get('sort') !== created.sort
        ) {
          preferredSort = created.sort;
          sort = created.sort;
          resetSearchScrollAndSnapshot();
          void runSearch(true);
        }
      }
      saveSearchName = '';
      saveSearchPinned = true;
      showSaveSearch = false;
      clearSavedSearchError();
      statusAnnouncement = 'Search saved.';
      invalidateReaderCounts();
      savingSearch = false;
      await tick();
      focusGuard.restore([() => saveSearchToggleEl, () => searchInputEl]);
    } catch (error) {
      savedSearchError =
        error instanceof Error ? error.message : 'Could not save this search.';
      savedSearchErrorId = null;
      savedSearchErrorField = 'form';
    } finally {
      savingSearch = false;
    }
  }

  function beginEditSavedSearch(search: SavedSearchItem) {
    editingSavedSearchId = search.id;
    editingSavedSearchName = search.name;
    editingSavedSearchQuery = search.query;
    editingSavedSearchSort = resolveEffectiveSearchSort(
      search.query,
      search.sort,
    );
    editingSavedSearchPinned = search.pinned;
    clearSavedSearchError();
    void tick().then(() =>
      focusElement(() => findElementById(`saved-search-name-${search.id}`)),
    );
  }

  async function cancelEditSavedSearch(id: string, origin?: unknown) {
    const focusGuard = createFocusGuard(origin);
    editingSavedSearchId = null;
    clearSavedSearchError();
    await tick();
    focusGuard.restore([
      () => findElementById(`saved-search-edit-${id}`),
      () => searchInputEl ?? findElementById('search-query'),
    ]);
  }

  async function updateSavedSearch(
    id: string,
    updates: {
      name?: string;
      query?: string;
      sort?: SearchSort;
      pinned?: boolean;
    },
  ): Promise<SavedSearchItem | null> {
    clearSavedSearchError();
    try {
      const response = await fetchWithCsrf('/api/searches', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ...updates }),
      });
      if (!response.ok) {
        if (response.status === 401) {
          markSessionExpired();
          savedSearchUnauthorized = true;
          savedSearchError =
            'Session expired — sign in to manage saved searches.';
          savedSearchErrorId = id;
          savedSearchErrorField = 'form';
          statusAnnouncement = '';
          return null;
        }
        if (response.status === 404) {
          void loadSavedSearches();
        }
        const failed = await savedSearchResponseError(
          response,
          'Could not update this saved search.',
        );
        savedSearchError = failed.message;
        savedSearchErrorId = id;
        savedSearchErrorField = failed.field;
        statusAnnouncement = '';
        return null;
      }
      clearSessionExpired();
      const payload = (await response.json()) as {
        search?: Partial<SavedSearchItem>;
      };
      if (!payload.search)
        throw new Error('Saved search update was incomplete.');
      const updated = normalizeSavedSearchItem(payload.search);
      savedSearches = sortSavedSearches(
        savedSearches.map((search) => (search.id === id ? updated : search)),
      );
      clearSavedSearchError();
      statusAnnouncement = 'Saved search updated.';
      invalidateReaderCounts();
      return updated;
    } catch (error) {
      savedSearchError =
        error instanceof Error
          ? error.message
          : 'Could not update this saved search.';
      savedSearchErrorId = id;
      savedSearchErrorField = 'form';
      statusAnnouncement = '';
      return null;
    }
  }

  async function toggleSavedSearchPin(
    savedSearch: SavedSearchItem,
    trigger: HTMLButtonElement,
  ) {
    if (
      pinningSavedSearchIds[savedSearch.id] ||
      trigger.getAttribute('aria-disabled') === 'true'
    ) {
      return;
    }
    const focusGuard = createFocusGuard(trigger);
    pinningSavedSearchIds = {
      ...pinningSavedSearchIds,
      [savedSearch.id]: true,
    };
    try {
      await updateSavedSearch(savedSearch.id, {
        pinned: !savedSearch.pinned,
      });
    } finally {
      const nextPinning = { ...pinningSavedSearchIds };
      delete nextPinning[savedSearch.id];
      pinningSavedSearchIds = nextPinning;
    }
    await tick();
    focusGuard.restore([
      () => findElementById(`saved-search-pin-${savedSearch.id}`),
      () => searchInputEl,
    ]);
  }

  async function saveEditedSavedSearch(
    event: SubmitEvent,
    previous: SavedSearchItem,
  ) {
    event.preventDefault();
    const name = editingSavedSearchName.trim();
    const nextQuery = editingSavedSearchQuery.trim();
    if (!name) {
      savedSearchError = 'Enter a name for this saved search.';
      savedSearchErrorId = previous.id;
      savedSearchErrorField = 'name';
      return;
    }
    if (!nextQuery) {
      savedSearchError = 'Enter a search word or supported filter.';
      savedSearchErrorId = previous.id;
      savedSearchErrorField = 'query';
      return;
    }
    const wasLoaded = isSavedSearchCurrentlyLoaded(previous);
    const updated = await updateSavedSearch(previous.id, {
      name,
      query: nextQuery,
      sort: resolveEffectiveSearchSort(nextQuery, editingSavedSearchSort),
      pinned: editingSavedSearchPinned,
    });
    if (updated) {
      editingSavedSearchId = null;
      if (
        wasLoaded ||
        previous.query !== updated.query ||
        previous.sort !== updated.sort
      ) {
        loadSavedSearch(updated);
      }
      await tick();
      document.getElementById(`saved-search-edit-${previous.id}`)?.focus();
    }
  }

  async function deleteSavedSearch(id: string, name: string) {
    if (deletingSavedSearchIds[id]) return;
    const index = savedSearches.findIndex((search) => search.id === id);
    const deletedSnapshot = index >= 0 ? { ...savedSearches[index] } : null;
    clearSavedSearchError();
    deletingSavedSearchIds = { ...deletingSavedSearchIds, [id]: true };
    try {
      const response = await fetchWithCsrf('/api/searches', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      if (!response.ok) {
        if (response.status === 401) {
          markSessionExpired();
          savedSearchUnauthorized = true;
          savedSearchError =
            'Session expired — sign in to manage saved searches.';
          savedSearchErrorId = id;
          savedSearchErrorField = 'form';
          statusAnnouncement = '';
          return;
        }
        if (response.status === 404) {
          void loadSavedSearches();
        }
        const failed = await savedSearchResponseError(
          response,
          'Could not delete this saved search.',
        );
        savedSearchError = failed.message;
        savedSearchErrorId = id;
        savedSearchErrorField = failed.field;
        statusAnnouncement = '';
        return;
      }
      clearSessionExpired();
      savedSearches = savedSearches.filter((search) => search.id !== id);
      if (editingSavedSearchId === id) {
        editingSavedSearchId = null;
      }
      clearSavedSearchError();
      statusAnnouncement = 'Saved search deleted.';
      invalidateReaderCounts();
      if (deletedSnapshot) {
        let undoing = false;
        addToast(`Deleted saved search "${name}"`, 'success', 5000, {
          label: 'Undo',
          run: async () => {
            if (undoing) return;
            undoing = true;
            try {
              const undoResponse = await fetchWithCsrf('/api/searches', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  name: deletedSnapshot.name,
                  query: deletedSnapshot.query,
                  sort: deletedSnapshot.sort,
                  pinned: deletedSnapshot.pinned,
                }),
              });
              if (!undoResponse.ok) {
                const failed = await savedSearchResponseError(
                  undoResponse,
                  'Could not restore saved search.',
                );
                addToast(failed.message, 'error');
                return;
              }
              const payload = (await undoResponse.json()) as {
                search?: Partial<SavedSearchItem>;
              };
              if (payload.search) {
                const restored = normalizeSavedSearchItem(payload.search);
                savedSearches = sortSavedSearches([
                  restored,
                  ...savedSearches.filter(
                    (item) => item.id !== restored.id && item.id !== id,
                  ),
                ]);
              } else {
                await loadSavedSearches();
              }
              showSavedSearchDetails = true;
              autoExpandedSavedSearches = true;
              statusAnnouncement = 'Saved search restored.';
              invalidateReaderCounts();
            } catch (undoError) {
              addToast(
                undoError instanceof Error
                  ? undoError.message
                  : 'Could not restore saved search.',
                'error',
              );
            } finally {
              undoing = false;
            }
          },
        });
      }
      await tick();
      const openButtons = Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          '[data-saved-search-open]',
        ),
      );
      (
        openButtons[Math.min(index, openButtons.length - 1)] ||
        document.getElementById('search-query')
      )?.focus();
    } catch (error) {
      savedSearchError =
        error instanceof Error
          ? error.message
          : 'Could not delete this saved search.';
      savedSearchErrorId = id;
      savedSearchErrorField = 'form';
      statusAnnouncement = '';
    } finally {
      const nextDeleting = { ...deletingSavedSearchIds };
      delete nextDeleting[id];
      deletingSavedSearchIds = nextDeleting;
    }
  }

  function loadSavedSearch(search: Pick<SavedSearchItem, 'query' | 'sort'>) {
    query = search.query.trim();
    cursorIndex = query.length;
    const nextSort = resolveEffectiveSearchSort(query, search.sort);
    preferredSort = nextSort;
    sort = nextSort;
    showFilters = true;
    resetSearchScrollAndSnapshot();
    void runSearch(true, { allowIncompleteStrip: true });
  }

  function applyFilter(value: SearchStateFilter, trigger?: HTMLElement | null) {
    query = setQueryStateFilter(query, value);
    cursorIndex = query.length;
    showFilters = true;
    resetSearchScrollAndSnapshot();
    void runSearch(true, { allowIncompleteStrip: true, trigger });
  }

  function applyScope(nextScope: SearchScope) {
    const result = setQueryScope(query, nextScope);
    query = result.query;
    cursorIndex = query.length;
    showFilters = true;
    if (result.hasCompleteSearchTerm) {
      if (buildSearchQuery(true) || searched) {
        resetSearchScrollAndSnapshot();
        void runSearch(true, { allowIncompleteStrip: true });
      }
      return;
    }
    inputFocused = true;
    suggestionsDismissed = false;
    void tick().then(() => {
      if (searchInputEl) {
        searchInputEl.focus();
        searchInputEl.setSelectionRange(query.length, query.length);
      }
    });
  }

  function applyFeedFilter(nextFeed: string): Promise<boolean> {
    query = setQueryFeedFilter(query, nextFeed);
    cursorIndex = query.length;
    showFilters = true;
    if (buildSearchQuery(true) || searched) {
      resetSearchScrollAndSnapshot();
      return runSearch(true, { allowIncompleteStrip: true });
    }
    return Promise.resolve(false);
  }

  function applyCategoryFilter(nextCategory: string) {
    query = setQueryCategoryFilter(query, nextCategory);
    cursorIndex = query.length;
    showFilters = true;
    if (buildSearchQuery(true) || searched) {
      resetSearchScrollAndSnapshot();
      void runSearch(true, { allowIncompleteStrip: true });
    }
  }

  function applyDatePreset(nextDate: SearchDatePresetValue) {
    if (nextDate === 'custom') {
      customDateMode = true;
      if (activeDatePreset !== 'custom' && activeDatePreset !== '') {
        query = setQueryDatePreset(query, '');
        cursorIndex = query.length;
      }
      showFilters = true;
      return;
    }
    customDateMode = false;
    customDateFromInput = '';
    customDateToInput = '';
    query = setQueryDatePreset(query, nextDate);
    cursorIndex = query.length;
    showFilters = true;
    if (buildSearchQuery(true) || searched) {
      resetSearchScrollAndSnapshot();
      void runSearch(true, { allowIncompleteStrip: true });
    }
  }

  function sanitizeSearchDateInput(value: string): string {
    const trimmed = value.trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : '';
  }

  function handleCustomDateChange(field: 'from' | 'to', value: string) {
    const clean = sanitizeSearchDateInput(value);
    if (field === 'from') {
      customDateFromInput = clean;
    } else {
      customDateToInput = clean;
    }
    const nextFrom = field === 'from' ? clean : customDateFromInput;
    const nextTo = field === 'to' ? clean : customDateToInput;
    if (nextFrom && nextTo && nextFrom > nextTo) {
      return;
    }
    customDateMode = true;
    query = setQueryCustomDateRange(query, nextFrom, nextTo);
    cursorIndex = query.length;
    showFilters = true;
    if (buildSearchQuery(true) || searched) {
      resetSearchScrollAndSnapshot();
      void runSearch(true, { allowIncompleteStrip: true });
    }
  }

  function resetSearchFilters() {
    customDateMode = false;
    customDateFromInput = '';
    customDateToInput = '';
    const nextQuery = clearQueryFilters(query);
    query = nextQuery;
    cursorIndex = nextQuery.length;
    showFilters = true;
    resetSearchScrollAndSnapshot();
    if (buildSearchQuery(true)) {
      void runSearch(true, { allowIncompleteStrip: true });
      return;
    }
    searchSequence += 1;
    searchController?.abort();
    loadMoreController?.abort();
    resetLiveSearchState();
    loading = false;
    loadingMore = false;
    activeSearchQuery = '';
    articles = [];
    baseTotal = 0;
    snapshotCountDelta = 0;
    nextCursor = null;
    boundedNextCursor = null;
    searched = false;
    offlineResults = false;
    errorMessage = '';
    loadMoreError = '';
    statusAnnouncement = 'Filters reset.';
    void syncSearchUrl(new SvelteURLSearchParams());
  }

  async function toggleSourceFeed(
    feedId: string,
    _feedTitle: string,
    trigger?: HTMLElement | null,
  ) {
    const focusGuard = createFocusGuard(
      trigger ?? (() => findElementById(`search-source-filter-${feedId}`)),
    );
    const isSame =
      activeFeed.trim().toLowerCase() === feedId.trim().toLowerCase();
    const settled = await applyFeedFilter(isSame ? '' : feedId);
    if (!settled) return;
    await tick();
    focusGuard.restore([
      () => findElementById(`search-source-filter-${feedId}`),
      () => matchingFeedsEl?.querySelector<HTMLElement>('button') ?? null,
      () => retrySearchButtonEl ?? findElementById('search-retry-button'),
      () => (articles[0] ? findArticleCardAnchor(articles[0].id) : null),
      () => searchInputEl ?? findElementById('search-query'),
    ]);
  }

  async function excludeSourceFeed(
    feedId: string,
    feedTitle: string,
    trigger?: HTMLElement | null,
  ) {
    const focusGuard = createFocusGuard(
      trigger ?? (() => findElementById(`search-source-exclude-${feedId}`)),
    );
    query = toggleQueryFeedExclusion(query, feedId, feedTitle);
    cursorIndex = query.length;
    showFilters = true;
    resetSearchScrollAndSnapshot();
    const settled = await runSearch(true, { allowIncompleteStrip: true });
    if (!settled) return;
    await tick();
    focusGuard.restore([
      () => findElementById(`search-source-exclude-${feedId}`),
      () => findElementById(`search-source-filter-${feedId}`),
      () => matchingFeedsEl?.querySelector<HTMLElement>('button') ?? null,
      () => retrySearchButtonEl ?? findElementById('search-retry-button'),
      () => (articles[0] ? findArticleCardAnchor(articles[0].id) : null),
      () => searchInputEl ?? findElementById('search-query'),
    ]);
  }

  async function retrySearch(trigger?: HTMLElement | null) {
    const focusGuard = createFocusGuard(
      trigger ??
        (() => retrySearchButtonEl ?? findElementById('search-retry-button')),
    );
    resetSearchScrollAndSnapshot();
    const settled = await runSearch(true, { preserveError: true });
    if (!settled) return;
    await tick();
    focusGuard.restore([
      () => retrySearchButtonEl ?? findElementById('search-retry-button'),
      () => (articles[0] ? findArticleCardAnchor(articles[0].id) : null),
      () => matchingFeedsEl?.querySelector<HTMLElement>('button') ?? null,
      () => searchInputEl ?? findElementById('search-query'),
    ]);
  }

  async function submitSearchForm() {
    if (loading) return;
    suggestionsDismissed = true;
    activeSuggestionIndex = -1;
    const activeEl =
      typeof document !== 'undefined' ? document.activeElement : null;
    const origin =
      activeEl && activeEl === searchSubmitButtonEl
        ? searchSubmitButtonEl
        : activeEl && activeEl === searchInputEl
          ? searchInputEl
          : null;
    const focusGuard = origin ? createFocusGuard(origin) : null;
    resetSearchScrollAndSnapshot();
    const settled = await runSearch();
    if (!settled || !focusGuard) return;
    await tick();
    focusGuard.retain([() => searchInputEl ?? findElementById('search-query')]);
  }

  function isSourceExcluded(feedId: string, feedTitle = ''): boolean {
    const targetIdLower = feedId.trim().toLowerCase();
    const targetTitleLower = feedTitle.trim().toLowerCase();
    const matchesTarget = (raw: string): boolean => {
      const normalized = raw.replace(/^"|"$/g, '').trim().toLowerCase();
      return (
        (Boolean(targetIdLower) && normalized === targetIdLower) ||
        (Boolean(targetTitleLower) && normalized === targetTitleLower)
      );
    };
    const tokens = tokenizeSearchInput(query);
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token === 'NOT' && i + 1 < tokens.length) {
        const next = tokens[i + 1];
        const m = next.match(/^(?:feed|from):(.*)$/i);
        if (m && matchesTarget(m[1])) {
          return true;
        }
      }
      const neg = token.match(/^-(?:feed|from):(.*)$/i);
      if (neg && matchesTarget(neg[1])) {
        return true;
      }
    }
    return false;
  }

  function applySort(nextSort: SearchSort) {
    if (nextSort === 'relevance' && !canSortByRelevance) return;
    preferredSort = nextSort;
    sort = nextSort;
    if (searched || buildSearchQuery(true)) {
      resetSearchScrollAndSnapshot();
      void runSearch(true, { allowIncompleteStrip: true });
    }
  }

  async function checkLiveSearchMatches(): Promise<void> {
    if (
      !searched ||
      offlineResults ||
      loading ||
      Boolean(errorMessage) ||
      (typeof navigator !== 'undefined' && navigator.onLine === false)
    ) {
      pendingLiveCandidateIds.clear();
      return;
    }

    const requestSequence = searchSequence;
    const requestQuery = activeSearchQuery;
    const requestSort = activeSearchSort;
    const candidateIds = new Set(pendingLiveCandidateIds);
    pendingLiveCandidateIds.clear();

    liveSearchController?.abort();
    const controller = new AbortController();
    liveSearchController = controller;

    try {
      const params = new SvelteURLSearchParams();
      if (requestQuery) params.set('q', requestQuery);
      params.set('sort', requestSort);
      const response = await fetch(`/api/search?${params.toString()}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(12_000),
        ]),
      });
      if (
        !response.ok ||
        controller.signal.aborted ||
        requestSequence !== searchSequence ||
        !searched ||
        offlineResults ||
        activeSearchQuery !== requestQuery ||
        activeSearchSort !== requestSort
      ) {
        return;
      }

      const payload = (await response.json()) as SearchResponse;
      if (
        controller.signal.aborted ||
        requestSequence !== searchSequence ||
        !searched ||
        offlineResults ||
        activeSearchQuery !== requestQuery ||
        activeSearchSort !== requestSort
      ) {
        return;
      }

      const incoming = (payload.articles || []).map((article) =>
        toListArticle(article as unknown as Record<string, unknown>),
      );
      const existingIds = new SvelteSet(articles.map((item) => item.id));
      const incomingTotal = payload.total ?? payload.totalArticles;

      const leadingBeforeSeenIds = new SvelteSet<string>();
      for (const item of incoming) {
        if (seenSearchArticleIds.has(item.id)) break;
        leadingBeforeSeenIds.add(item.id);
      }

      const newMatches = incoming.filter(
        (item) =>
          !existingIds.has(item.id) &&
          !seenSearchArticleIds.has(item.id) &&
          (leadingBeforeSeenIds.has(item.id) || candidateIds.has(item.id)),
      );

      if (requestSort === 'relevance') {
        const totalDelta =
          typeof incomingTotal === 'number'
            ? Math.max(0, incomingTotal - total)
            : 0;
        const nextPendingCount = Math.max(
          pendingRelevanceRefreshCount,
          newMatches.length,
          totalDelta,
        );
        if (nextPendingCount > pendingRelevanceRefreshCount) {
          pendingRelevanceRefreshCount = nextPendingCount;
          statusAnnouncement =
            nextPendingCount === 1
              ? '1 new matching story arrived.'
              : `${nextPendingCount} new matching stories arrived.`;
        }
        return;
      }

      if (newMatches.length === 0) return;

      for (const item of newMatches) {
        seenSearchArticleIds.add(item.id);
      }

      const container =
        scrollContainerEl ??
        document.querySelector<HTMLElement>('#main-content, main');
      scrollContainerEl = container;
      const previousScrollTop = container?.scrollTop ?? 0;
      const previousScrollHeight = container?.scrollHeight ?? 0;
      const wasEmpty = articles.length === 0;

      restoringSearchScroll = previousScrollTop > 0;
      const nextArticles = [...newMatches, ...articles];
      articles = nextArticles;
      if (typeof incomingTotal === 'number') {
        baseTotal = incomingTotal;
        snapshotCountDelta = 0;
      } else {
        baseTotal += newMatches.length;
      }
      if (wasEmpty) {
        nextCursor = payload.nextCursor ?? null;
        boundedNextCursor = nextCursor;
      } else if (nextArticles.length <= MAX_SNAPSHOT_ITEMS) {
        boundedNextCursor = nextCursor;
      }
      statusAnnouncement =
        newMatches.length === 1
          ? '1 new match added.'
          : `${newMatches.length} new matches added.`;

      await tick();
      if (container && previousScrollTop > 0) {
        container.scrollTop =
          previousScrollTop +
          Math.max(0, container.scrollHeight - previousScrollHeight);
        lastKnownScrollTop = Math.max(0, Math.round(container.scrollTop));
      }
      restoringSearchScroll = false;
      writeSearchSnapshot(lastKnownScrollTop);
    } catch {
      restoringSearchScroll = false;
    } finally {
      if (liveSearchController === controller) {
        liveSearchController = null;
      }
      if (pendingLiveCandidateIds.size > 0 && !liveSearchTimer) {
        liveSearchTimer = setTimeout(() => {
          liveSearchTimer = null;
          void checkLiveSearchMatches();
        }, 150);
      }
    }
  }

  beforeNavigate(({ to, type }) => {
    const goingToReader = Boolean(to?.url.pathname.startsWith('/articles/'));
    flushSearchSnapshot(goingToReader);
    if (
      type === 'link' &&
      to?.url.pathname === '/search' &&
      to.url.searchParams.has('q') &&
      to.url.search === lastAppliedUrlSearch
    ) {
      reloadingSameUrlFromNav = true;
      lastAppliedUrlSearch = null;
    }
  });

  onMount(() => {
    scrollContainerEl = document.querySelector<HTMLElement>(
      '#main-content, main',
    );
    const onScroll = () => {
      if (
        restoringSearchScroll ||
        !scrollContainerEl ||
        !searched ||
        offlineResults
      ) {
        return;
      }
      lastKnownScrollTop = Math.max(0, Math.round(scrollContainerEl.scrollTop));
      if (scrollSnapshotTimer) clearTimeout(scrollSnapshotTimer);
      scrollSnapshotTimer = setTimeout(() => {
        scrollSnapshotTimer = null;
        writeSearchSnapshot(lastKnownScrollTop);
      }, 150);
    };
    const onPageHide = () => {
      flushSearchSnapshot();
    };
    const onNewArticles = (event: Event) => {
      if (
        !searched ||
        offlineResults ||
        Boolean(errorMessage) ||
        (typeof navigator !== 'undefined' && navigator.onLine === false)
      ) {
        return;
      }
      const detail = (event as CustomEvent<{ ids?: unknown; feedId?: unknown }>)
        .detail;
      if (Array.isArray(detail?.ids)) {
        for (const rawId of detail.ids) {
          if (typeof rawId === 'string' && rawId.trim()) {
            pendingLiveCandidateIds.add(rawId.trim());
          }
        }
      }
      if (liveSearchTimer) clearTimeout(liveSearchTimer);
      liveSearchTimer = setTimeout(() => {
        liveSearchTimer = null;
        void checkLiveSearchMatches();
      }, 100);
    };
    const onPinnedSearchClick = (event: MouseEvent) => {
      if (
        reloadingSameUrlFromNav ||
        event.defaultPrevented ||
        (event.button ?? 0) !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      const link = target?.closest<HTMLAnchorElement>(
        'a[data-pinned-search-id]',
      );
      if (!link) return;
      const rawHref = link.getAttribute('href');
      if (!rawHref) return;
      const resolved = new URL(rawHref, window.location.origin);
      if (
        resolved.pathname === '/search' &&
        resolved.search === pageStore.url.search &&
        resolved.searchParams.has('q')
      ) {
        event.preventDefault();
        const nextQuery = (resolved.searchParams.get('q') || '').trim();
        const nextSort =
          parseSearchSort(resolved.searchParams.get('sort')) ?? null;
        query = nextQuery;
        cursorIndex = nextQuery.length;
        preferredSort = nextSort;
        sort = resolveEffectiveSearchSort(nextQuery, nextSort);
        showFilters = true;
        resetSearchScrollAndSnapshot();
        void runSearch(false);
      }
    };
    scrollContainerEl?.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('feed-me-maybe:new-articles', onNewArticles);
    window.addEventListener('click', onPinnedSearchClick);
    return () => {
      scrollContainerEl?.removeEventListener('scroll', onScroll);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('feed-me-maybe:new-articles', onNewArticles);
      window.removeEventListener('click', onPinnedSearchClick);
      resetLiveSearchState();
    };
  });

  onDestroy(() => {
    if (scrollSnapshotTimer) {
      clearTimeout(scrollSnapshotTimer);
      scrollSnapshotTimer = null;
    }
    resetLiveSearchState();
  });

  $effect(() => {
    if (!searched || offlineResults || loading || loadingMore) return;
    void articles.length;
    if (articles.length <= MAX_SNAPSHOT_ITEMS) {
      boundedNextCursor = nextCursor;
    }
    writeSearchSnapshot();
  });

  $effect(() => {
    const url = pageStore.url;
    if (url.pathname !== '/search') {
      searchSequence += 1;
      searchController?.abort();
      loadMoreController?.abort();
      loading = false;
      loadingMore = false;
      return;
    }
    const urlSearch = url.search;
    if (lastAppliedUrlSearch === urlSearch) return;
    lastAppliedUrlSearch = urlSearch;

    const rawUrlSort = parseSearchSort(url.searchParams.get('sort')) ?? null;

    if (!url.searchParams.has('q')) {
      reloadingSameUrlFromNav = false;
      searchSequence += 1;
      searchController?.abort();
      loadMoreController?.abort();
      resetLiveSearchState();
      loading = false;
      loadingMore = false;
      query = '';
      cursorIndex = 0;
      customDateMode = false;
      customDateFromInput = '';
      customDateToInput = '';
      suggestionsDismissed = false;
      activeSuggestionIndex = -1;
      preferredSort = rawUrlSort;
      sort = rawUrlSort ?? 'recent';
      activeSearchQuery = '';
      activeSearchSort = rawUrlSort ?? 'recent';
      articles = [];
      baseTotal = 0;
      snapshotCountDelta = 0;
      nextCursor = null;
      boundedNextCursor = null;
      searched = false;
      offlineResults = false;
      errorMessage = '';
      loadMoreError = '';
      statusAnnouncement = '';
      awaitingReaderReturnFlag = false;
      return;
    }

    const initialQuery = (url.searchParams.get('q') || '').trim();
    const resolvedUrlSort = resolveEffectiveSearchSort(
      initialQuery,
      rawUrlSort,
    );
    const currentQuery = untrack(() => query.trim());
    const currentSort = untrack(() => sort);
    const hasSearched = untrack(() => searched);

    const forceSameUrlReload = reloadingSameUrlFromNav;
    reloadingSameUrlFromNav = false;

    if (
      !forceSameUrlReload &&
      initialQuery === currentQuery &&
      resolvedUrlSort === currentSort &&
      hasSearched
    ) {
      return;
    }
    query = initialQuery;
    cursorIndex = initialQuery.length;
    preferredSort = rawUrlSort;
    sort = resolvedUrlSort;
    showFilters = true;

    const canonicalOrigin = buildCanonicalSearchOrigin(
      initialQuery,
      resolvedUrlSort,
    );
    const snapshot = readSearchSnapshot(canonicalOrigin);
    if (snapshot && snapshot.awaitingReaderReturn) {
      const dismissedIds = new SvelteSet(
        readDismissedQueueIds(
          sessionStorage.getItem(READER_QUEUE_STORAGE_KEY),
          canonicalOrigin,
          offlineScope(),
        ),
      );
      const restoredArticles =
        dismissedIds.size > 0
          ? snapshot.articles.filter((item) => !dismissedIds.has(item.id))
          : snapshot.articles;
      const prunedCount = snapshot.articles.length - restoredArticles.length;
      const isOnline =
        typeof navigator === 'undefined' || navigator.onLine !== false;
      if (!(
        restoredArticles.length === 0 &&
        prunedCount > 0 &&
        snapshot.nextCursor &&
        isOnline
      )) {
        clearArticleListScrollKeys(canonicalOrigin);
        const restoreSequence = ++searchSequence;
        searchController?.abort();
        loadMoreController?.abort();
        loading = false;
        loadingMore = false;
        errorMessage = '';
        loadMoreError = '';
        sort = snapshot.sort;
        preferredSort = rawUrlSort;
        const resolvedQuery =
          snapshot.activeSearchQuery || canonicalizeSearchQuery(initialQuery);
        activeSearchQuery = resolvedQuery;
        activeSearchSort = snapshot.activeSearchSort;
        articles = restoredArticles;
        resetLiveSearchState(snapshot.articles);
        nextCursor = snapshot.nextCursor;
        boundedNextCursor = snapshot.nextCursor;
        const restoredTotal = Math.max(
          restoredArticles.length,
          snapshot.total - prunedCount,
        );
        baseTotal = restoredTotal;
        snapshotCountDelta = 0;
        searched = true;
        offlineResults = false;
        showFilters = true;
        statusAnnouncement = `${restoredTotal} ${restoredTotal === 1 ? 'match' : 'matches'} found.`;
        awaitingReaderReturnFlag = false;
        writeSearchSnapshot(snapshot.scrollTop, false);
        let parsedSnapshotFilters:
          ReturnType<typeof parseSearchQuery>['filters'] | null = null;
        try {
          parsedSnapshotFilters = parseSearchQuery(resolvedQuery).filters;
        } catch {
          parsedSnapshotFilters = null;
        }
        void restoreSearchScrollPosition(snapshot.scrollTop);
        void (async () => {
          try {
            const reconciledRaw = await reconcileArticlesWithOfflineState(
              offlineScope(),
              restoredArticles as unknown as OfflineArticle[],
            );
            if (restoreSequence !== searchSequence) return;
            const mapped = reconciledRaw
              .map((item) =>
                toListArticle(item as unknown as Record<string, unknown>),
              )
              .filter((item) => {
                const filters = parsedSnapshotFilters ?? {};
                if (filters.excludeHidden && item.hidden) return false;
                return matchesSearchStateFilters(item, filters);
              });
            const extraPruned = restoredArticles.length - mapped.length;
            articles = mapped;
            if (extraPruned > 0) {
              const nextTotal = Math.max(
                mapped.length,
                restoredTotal - extraPruned,
              );
              baseTotal = nextTotal;
              snapshotCountDelta = 0;
              statusAnnouncement = `${nextTotal} ${nextTotal === 1 ? 'match' : 'matches'} found.`;
            }
            writeSearchSnapshot(snapshot.scrollTop, false);
            await restoreSearchScrollPosition(snapshot.scrollTop);
          } catch {
            // Keep snapshot articles when IndexedDB is unavailable.
          }
        })();
        return;
      }
    }

    if (scrollContainerEl) {
      scrollContainerEl.scrollTop = 0;
    }
    void runSearch(false);
  });

  $effect(() => {
    const isOfflineShell = hasSyntheticOfflineFallback(
      pageData,
      pageStore.data,
    );
    const serverSearches =
      Array.isArray(pageData?.savedSearches) &&
      (!isOfflineShell || pageData.savedSearches.length > 0)
        ? pageData.savedSearches
        : (pageStore.data?.savedSearches as
            Partial<SavedSearchItem>[] | undefined);
    if (Array.isArray(serverSearches)) {
      if (
        isOfflineShell &&
        serverSearches.length === 0 &&
        savedSearches.length > 0
      ) {
        return;
      }
      if (serverSearches === lastServerSavedSearchesRef) return;
      lastServerSavedSearchesRef = serverSearches;
      savedSearchesLoader.cancel();
      const next = sortSavedSearches(
        serverSearches.map(normalizeSavedSearchItem),
      );
      savedSearches = next;
      if (next.length > 0 && !autoExpandedSavedSearches) {
        showSavedSearchDetails = true;
        autoExpandedSavedSearches = true;
      }
      return;
    }
    void (pageData?.pinnedSearches ?? pageStore.data?.pinnedSearches);
    void loadSavedSearches();
  });

  $effect(() => {
    return () => {
      savedSearchesLoader.cancel();
    };
  });

  async function dismissSaveSearchForm(origin?: unknown) {
    const focusGuard = createFocusGuard(
      origin ?? [() => saveSearchFormEl, () => saveSearchToggleEl],
    );
    showSaveSearch = false;
    saveSearchPinned = true;
    clearSavedSearchError();
    await tick();
    focusGuard.restore([
      () => saveSearchToggleEl ?? findElementById('save-search-toggle'),
      () => searchInputEl ?? findElementById('search-query'),
    ]);
  }

  async function toggleSaveSearchForm() {
    if (showSaveSearch) {
      await dismissSaveSearchForm(saveSearchToggleEl);
      return;
    }
    showSavedSearchDetails = true;
    showSaveSearch = true;
    await tick();
    if (!showSaveSearch) return;
    focusElement(
      () => saveSearchNameInputEl ?? findElementById('saved-search-name'),
    );
  }

  $effect(() => {
    if (!showSavedSearchDetails) {
      showSaveSearch = false;
      clearSavedSearchError();
    }
  });
</script>

<svelte:head>
  <title>Search · Feed Me Maybe</title>
  <meta
    name="description"
    content="Search every story in your personal reading library."
  />
</svelte:head>

<div class="mx-auto max-w-4xl">
  <p class="sr-only" role="status" aria-live="polite" aria-atomic="true">
    {statusAnnouncement}
  </p>
  <StreamHeader title="Search" showQuickJump={false}>
    {#snippet eyebrow()}
      {#if returnStreamTarget}
        <a
          href={returnStreamTarget.href}
          data-search-return-link
          class="mb-1.5 inline-flex items-center gap-1 text-xs font-medium text-[var(--fmm-ink-muted)] no-underline transition hover:text-[var(--fmm-ink)]"
        >
          <span aria-hidden="true">←</span>
          <span>Back to {returnStreamTarget.label}</span>
        </a>
      {/if}
    {/snippet}
    {#snippet actions()}
      <select
        id="search-feed-format"
        aria-label="Search feed format"
        bind:value={searchFeedFormat}
        class="select glass-input h-9 !w-auto pr-8 pl-2.5 py-0 text-xs"
      >
        <option value="rss">RSS 2.0</option>
        <option value="atom">Atom 1.0</option>
        <option value="json">JSON Feed</option>
      </select>
      {#if activeSearchFeedUrl}
        <button
          type="button"
          data-copy-search-feed
          class="btn preset-tonal h-9 px-3 text-xs"
          onclick={() => void copyActiveSearchFeedUrl()}
        >
          {copiedSearchHeaderFeed ? 'Copied feed URL' : 'Copy feed URL'}
        </button>
      {/if}
      <a
        href={searchTokensBuilderHref}
        data-get-search-feed-url
        class="btn preset-tonal h-9 px-3 text-xs no-underline"
      >
        Get feed URL
      </a>
    {/snippet}
  </StreamHeader>

  <form
    class="mb-5"
    onsubmit={(event) => {
      event.preventDefault();
      void submitSearchForm();
    }}
  >
    <div class="relative block">
      <label class="sr-only" for="search-query">Search your library</label>
      <svg
        class="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-[var(--fmm-accent-fg)]"
        xmlns="http://www.w3.org/2000/svg"
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
      >
        <circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" />
      </svg>
      <input
        id="search-query"
        bind:this={searchInputEl}
        class="input glass-input h-14 w-full pl-12 {activeFeedOption
          ? 'pr-36 sm:pr-72'
          : 'pr-36'} text-base md:text-lg"
        type="search"
        bind:value={query}
        placeholder="Search stories, title:, -author:, domain:, after:7d…"
        autocomplete="off"
        role="combobox"
        aria-autocomplete="list"
        aria-haspopup="listbox"
        aria-expanded={showOperatorSuggestions}
        aria-controls="search-operator-suggestions"
        aria-activedescendant={showOperatorSuggestions &&
        activeSuggestionIndex >= 0
          ? `search-suggestion-${activeSuggestionIndex}`
          : undefined}
        onfocus={() => {
          inputFocused = true;
          suggestionsDismissed = false;
          syncInputCursor();
        }}
        onblur={() => {
          inputFocused = false;
          activeSuggestionIndex = -1;
        }}
        oninput={() => {
          inputFocused = true;
          suggestionsDismissed = false;
          syncInputCursor();
        }}
        onclick={() => {
          inputFocused = true;
          suggestionsDismissed = false;
          syncInputCursor();
        }}
        onkeyup={(event) => {
          if (
            event.key !== 'ArrowDown' &&
            event.key !== 'ArrowUp' &&
            event.key !== 'Enter' &&
            event.key !== 'Escape'
          ) {
            syncInputCursor();
          }
        }}
        onkeydown={handleQueryInputKeydown}
      />
      {#if activeFeedOption}
        <span
          data-search-scoped-badge
          class="pointer-events-none absolute right-28 top-1/2 hidden max-w-44 -translate-y-1/2 truncate rounded-none border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] px-2.5 py-1 text-xs font-medium text-[var(--fmm-accent-fg)] sm:inline-flex"
        >
          Scoped to {activeFeedOption.title}
        </span>
      {/if}
      <SpinnerButton
        id="search-submit-button"
        bind:buttonEl={searchSubmitButtonEl}
        class="absolute right-1.5 top-1.5"
        type="submit"
        busy={loading}
        label="Search"
        busyLabel="Searching…"
      />
    </div>
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="mt-2 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-2 {showFocusPanel
        ? 'flex flex-col gap-2'
        : 'hidden'}"
      hidden={!showFocusPanel}
      onmousedown={(event) => event.preventDefault()}
    >
      {#if showRecentSearches}
        <div
          class="flex flex-wrap items-center justify-between gap-2"
          data-recent-searches
        >
          <div class="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            <span
              class="shrink-0 px-1.5 py-1 text-[11px] font-semibold leading-none text-[var(--fmm-ink-muted)]"
            >
              Recent:
            </span>
            {#each recentSearches as recentQuery (recentQuery)}
              <span
                class="inline-flex max-w-full items-center gap-1 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] pl-2.5 pr-1 py-0.5 text-xs text-[var(--fmm-ink-secondary)] transition hover:border-[var(--fmm-accent-border)] hover:bg-[var(--fmm-surface-active)]"
              >
                <button
                  type="button"
                  tabindex="-1"
                  class="max-w-56 truncate py-0.5 text-left font-mono text-[11px] text-[var(--fmm-accent-fg)] hover:text-primary-100"
                  onmousedown={(event) => event.preventDefault()}
                  onclick={() => applyRecentSearch(recentQuery)}
                >
                  {recentQuery}
                </button>
                <button
                  type="button"
                  tabindex="-1"
                  aria-label="Remove recent search {recentQuery}"
                  class="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-none text-[var(--fmm-ink-muted)] transition hover:bg-[var(--fmm-surface-hover)] hover:text-[var(--fmm-ink)]"
                  onmousedown={(event) => event.preventDefault()}
                  onclick={() => removeRecentSearch(recentQuery)}
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    aria-hidden="true"
                  >
                    <path d="M18 6 6 18" /><path d="m6 6 12 12" />
                  </svg>
                </button>
              </span>
            {/each}
          </div>
          <button
            type="button"
            tabindex="-1"
            data-clear-recent-searches
            class="shrink-0 px-1.5 py-1 text-[11px] font-medium text-[var(--fmm-ink-muted)] transition hover:text-[var(--fmm-ink)]"
            onmousedown={(event) => event.preventDefault()}
            onclick={clearRecentSearches}
          >
            Clear
          </button>
        </div>
      {/if}
      <div
        class="{showOperatorSuggestions
          ? 'flex flex-wrap items-start gap-1.5'
          : 'hidden'} {showRecentSearches && showOperatorSuggestions
          ? 'border-t border-[var(--fmm-rule)] pt-2'
          : ''}"
        hidden={!showOperatorSuggestions}
      >
        <span
          class="shrink-0 px-1.5 py-1.5 text-[11px] font-semibold leading-none text-[var(--fmm-ink-muted)]"
        >
          Operators:
        </span>
        <div
          id="search-operator-suggestions"
          role="listbox"
          aria-label="Search operator suggestions"
          class="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
        >
          {#if showOperatorSuggestions}
            {#each operatorSuggestions as suggestion, idx (suggestion.label)}
              <button
                id="search-suggestion-{idx}"
                type="button"
                role="option"
                tabindex="-1"
                aria-selected={activeSuggestionIndex === idx}
                title={suggestion.description}
                class="inline-flex items-center gap-1.5 rounded-none border px-2.5 py-1 text-xs transition {activeSuggestionIndex ===
                idx
                  ? 'border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]'
                  : 'border-[var(--fmm-rule)] bg-[var(--fmm-surface)] text-[var(--fmm-ink-secondary)] hover:border-[var(--fmm-accent-border)] hover:bg-[var(--fmm-surface-active)]'}"
                onmousedown={(event) => event.preventDefault()}
                onclick={() => selectOperatorSuggestion(suggestion)}
              >
                <code class="font-mono text-[11px] text-[var(--fmm-accent-fg)]">
                  {suggestion.label}
                </code>
                <span
                  class="hidden text-[11px] text-[var(--fmm-ink-muted)] sm:inline"
                >
                  {suggestion.description}
                </span>
              </button>
            {/each}
          {/if}
        </div>
      </div>
    </div>
  </form>

  <FeedToolbar bind:this={toolbarRef} markAllRead={markAllReadConfig}>
    <div class="feed-sort-tabs" role="group" aria-label="Sort search results">
      {#each SORT_OPTIONS as option (option.value)}
        {const isRelevanceDisabled = $derived(
          option.value === 'relevance' && !canSortByRelevance,
        )}
        <button
          type="button"
          class={[
            'feed-sort-tab',
            { 'feed-sort-tab-active': effectiveSort === option.value },
          ]}
          aria-pressed={effectiveSort === option.value}
          disabled={isRelevanceDisabled}
          title={isRelevanceDisabled
            ? 'Enter a search term or filter to sort by relevance'
            : undefined}
          onclick={() => applySort(option.value)}
        >
          {option.label}
        </button>
      {/each}
    </div>
    <button
      type="button"
      class="btn preset-tonal h-9 px-3 text-xs"
      aria-expanded={showFilters}
      aria-controls="search-filter-group"
      onclick={() => (showFilters = !showFilters)}
    >
      {showFilters
        ? 'Hide filters'
        : 'Show filters'}{#if derivedToolbar.activeFilterCount > 0}
        <span class="ml-1 text-[var(--fmm-accent-fg)]">
          · {derivedToolbar.activeFilterCount}
        </span>{/if}
    </button>
    {#snippet actions()}
      {#if searched}
        <span class="text-xs text-[var(--fmm-ink-muted)]">
          {total}
          {offlineResults
            ? total === 1
              ? 'cached match'
              : 'cached matches'
            : total === 1
              ? 'match'
              : 'matches'}
        </span>
        {#if buildSearchQuery(true)}
          <button
            id="save-search-toggle"
            bind:this={saveSearchToggleEl}
            type="button"
            class="btn preset-tonal h-9 px-3 text-xs"
            aria-expanded={showSaveSearch}
            aria-controls="save-search-form"
            onclick={() => void toggleSaveSearchForm()}
            {@attach fromAction(escapeDismiss, () => ({
              enabled: showSaveSearch,
              onEscape: (node) => void dismissSaveSearchForm(node),
            }))}
          >
            Save search
          </button>
        {/if}
      {/if}
    {/snippet}
    {#snippet filters()}
      <div
        id="search-filter-group"
        class={showFilters
          ? 'flex flex-wrap items-center gap-2 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-3'
          : 'hidden'}
        role="group"
        aria-label="Search filters"
        hidden={!showFilters}
      >
        <div
          class="flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label="Article status"
        >
          {#each FILTERS as filter (filter.value)}
            <button
              type="button"
              class="rounded-none border px-3 py-1.5 text-xs font-semibold transition {activeFilter ===
              filter.value
                ? 'border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]'
                : 'border-[var(--fmm-rule)] bg-[var(--fmm-surface)] text-[var(--fmm-ink-muted)] hover:border-[var(--fmm-rule)] hover:text-[var(--fmm-ink-secondary)]'}"
              aria-pressed={activeFilter === filter.value}
              onclick={() => applyFilter(filter.value)}
            >
              {filter.label}
            </button>
          {/each}
        </div>

        <div class="flex flex-wrap items-center gap-2 sm:ml-auto">
          <label
            class="inline-flex items-center gap-1.5 text-xs text-[var(--fmm-ink-muted)]"
            for="search-scope-select"
          >
            <span class="font-medium text-[var(--fmm-ink-secondary)]">
              Scope
            </span>
            <select
              id="search-scope-select"
              class="select glass-input h-8 px-2.5 py-0 text-xs"
              value={activeScope}
              onchange={(event) =>
                applyScope(event.currentTarget.value as SearchScope)}
            >
              {#each SCOPE_OPTIONS as option (option.value)}
                <option value={option.value}>{option.label}</option>
              {/each}
            </select>
          </label>

          <label
            class="inline-flex items-center gap-1.5 text-xs text-[var(--fmm-ink-muted)]"
            for="search-feed-select"
          >
            <span class="font-medium text-[var(--fmm-ink-secondary)]">
              Feed
            </span>
            <select
              id="search-feed-select"
              class="select glass-input h-8 max-w-44 px-2.5 py-0 text-xs"
              value={activeFeed}
              onchange={(event) => applyFeedFilter(event.currentTarget.value)}
            >
              <option value="">All feeds</option>
              {#if activeFeed && !availableFeeds.some((f) => f.id === activeFeed)}
                <option value={activeFeed}>{activeFeed}</option>
              {/if}
              {#each availableFeeds as feed (feed.id)}
                <option value={feed.id}>
                  {formatFeedPickerLabel(feed, availableFeeds)}
                </option>
              {/each}
            </select>
          </label>

          <label
            class="inline-flex items-center gap-1.5 text-xs text-[var(--fmm-ink-muted)]"
            for="search-category-select"
          >
            <span class="font-medium text-[var(--fmm-ink-secondary)]">
              Category
            </span>
            <select
              id="search-category-select"
              class="select glass-input h-8 max-w-36 px-2.5 py-0 text-xs"
              value={activeCategory}
              onchange={(event) =>
                applyCategoryFilter(event.currentTarget.value)}
            >
              <option value="">All categories</option>
              {#if activeCategory && !availableCategories.includes(activeCategory)}
                <option value={activeCategory}>{activeCategory}</option>
              {/if}
              {#each availableCategories as category (category)}
                <option value={category}>{category}</option>
              {/each}
            </select>
          </label>

          <label
            class="inline-flex items-center gap-1.5 text-xs text-[var(--fmm-ink-muted)]"
            for="search-date-select"
          >
            <span class="font-medium text-[var(--fmm-ink-secondary)]">
              Date
            </span>
            <select
              id="search-date-select"
              class="select glass-input h-8 px-2.5 py-0 text-xs"
              value={selectedDatePreset}
              onchange={(event) =>
                applyDatePreset(
                  event.currentTarget.value as SearchDatePresetValue,
                )}
            >
              {#each DATE_PRESET_OPTIONS as option (option.value)}
                <option
                  value={option.value}
                  selected={selectedDatePreset === option.value}
                >
                  {option.label}
                </option>
              {/each}
            </select>
          </label>
        </div>

        {#if showCustomDateRange || hasResettableFilters}
          <div
            class="flex w-full flex-wrap items-center justify-between gap-2 border-t border-[var(--fmm-rule)] pt-2.5"
          >
            {#if showCustomDateRange}
              <div
                class="flex flex-wrap items-center gap-2 text-xs text-[var(--fmm-ink-muted)]"
                data-search-custom-range
              >
                <label
                  class="inline-flex items-center gap-1.5"
                  for="search-date-from"
                >
                  <span class="font-medium text-[var(--fmm-ink-secondary)]">
                    From
                  </span>
                  <input
                    id="search-date-from"
                    type="date"
                    aria-label="Published from date"
                    value={customDateFromInput}
                    onchange={(event) =>
                      handleCustomDateChange(
                        'from',
                        (event.currentTarget as HTMLInputElement).value,
                      )}
                    class="input glass-input h-8 !w-auto px-2.5 py-0 text-xs"
                  />
                </label>
                <label
                  class="inline-flex items-center gap-1.5"
                  for="search-date-to"
                >
                  <span class="font-medium text-[var(--fmm-ink-secondary)]">
                    To
                  </span>
                  <input
                    id="search-date-to"
                    type="date"
                    aria-label="Published to date"
                    value={customDateToInput}
                    onchange={(event) =>
                      handleCustomDateChange(
                        'to',
                        (event.currentTarget as HTMLInputElement).value,
                      )}
                    class="input glass-input h-8 !w-auto px-2.5 py-0 text-xs"
                  />
                </label>
                {#if customDateRangeInvalid}
                  <span class="text-xs text-[var(--fmm-error-fg)]" role="alert">
                    Start date must be on or before end date.
                  </span>
                {/if}
              </div>
            {/if}

            {#if hasResettableFilters}
              <button
                type="button"
                data-reset-search-filters
                class="btn preset-tonal inline-flex h-8 items-center gap-1.5 px-3 text-xs sm:ml-auto"
                onclick={resetSearchFilters}
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  aria-hidden="true"
                >
                  <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                  <path d="M3 3v5h5" />
                </svg>
                <span>Reset filters</span>
              </button>
            {/if}
          </div>
        {/if}
      </div>
    {/snippet}
  </FeedToolbar>

  {#if savedSearches.length > 0 || showSaveSearch || showSavedSearchDetails}
    <details
      class="mb-8 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-4"
      aria-label="Saved searches"
      bind:open={showSavedSearchDetails}
    >
      <summary
        class="cursor-pointer text-sm font-semibold text-[var(--fmm-ink)]"
      >
        Saved searches{#if savedSearches.length > 0}
          <span class="ml-1 text-xs font-normal text-[var(--fmm-ink-muted)]">
            ({savedSearches.length})
          </span>{/if}
      </summary>
      <div class="mt-3 flex flex-wrap items-center justify-between gap-3">
        <form
          id="save-search-form"
          bind:this={saveSearchFormEl}
          class="flex w-full flex-wrap items-center gap-2 sm:w-auto"
          hidden={!showSaveSearch}
          {@attach fromAction(escapeDismiss, () => ({
            enabled: showSaveSearch,
            onEscape: (node) => void dismissSaveSearchForm(node),
          }))}
          onsubmit={(event) => {
            event.preventDefault();
            void saveCurrentSearch();
          }}
        >
          <label class="sr-only" for="saved-search-name">
            Saved search name
          </label>
          <input
            id="saved-search-name"
            bind:this={saveSearchNameInputEl}
            class="input glass-input h-9 w-full sm:w-48"
            bind:value={saveSearchName}
            oninput={() => {
              if (savedSearchError && savedSearchErrorId === null) {
                clearSavedSearchError();
              }
            }}
            placeholder="Name this search"
            maxlength="120"
            required
            aria-invalid={savedSearchError && savedSearchErrorId === null
              ? 'true'
              : undefined}
            aria-describedby={savedSearchError && savedSearchErrorId === null
              ? 'saved-search-error'
              : undefined}
          />
          <label
            class="inline-flex cursor-pointer items-center gap-2 px-1 text-xs text-[var(--fmm-ink-secondary)]"
          >
            <input
              id="saved-search-pinned"
              type="checkbox"
              class="checkbox"
              bind:checked={saveSearchPinned}
            />
            <span>Pin to sidebar</span>
          </label>
          <button
            type="submit"
            class="btn preset-filled-secondary-500 h-9 {savingSearch
              ? 'cursor-not-allowed'
              : ''}"
            disabled={!saveSearchName.trim()}
            aria-busy={savingSearch}
            aria-disabled={savingSearch || !saveSearchName.trim()}
            onclick={(event) => {
              guardAriaDisabledClick(
                event,
                savingSearch || !saveSearchName.trim(),
              );
            }}
          >
            Save
          </button>
          <button
            type="button"
            class="btn preset-tonal h-9"
            onclick={(event) => void dismissSaveSearchForm(event.currentTarget)}
          >
            Cancel
          </button>
        </form>
      </div>
      {#if savedSearchError && savedSearchErrorId === null}
        <p
          id="saved-search-error"
          class="mt-2 text-sm text-[var(--fmm-error-fg)]"
          role="alert"
        >
          {savedSearchError}
          {#if savedSearchUnauthorized}
            <a href={signInHref} class="ml-2 underline">Sign in</a>
          {/if}
        </p>
      {/if}
      {#if savedSearches.length > 0}
        <div class="mt-3 space-y-2">
          {#each savedSearches as savedSearch (savedSearch.id)}
            <div
              class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-3"
              data-saved-search-row={savedSearch.id}
            >
              {#if editingSavedSearchId === savedSearch.id}
                {const hasRowError = $derived(
                  Boolean(savedSearchError) &&
                    savedSearchErrorId === savedSearch.id,
                )}
                <form
                  class="space-y-3"
                  aria-describedby={hasRowError &&
                  savedSearchErrorField === 'form'
                    ? `saved-search-error-${savedSearch.id}`
                    : undefined}
                  {@attach fromAction(
                    escapeDismiss,
                    () => (node) =>
                      void cancelEditSavedSearch(savedSearch.id, node),
                  )}
                  onsubmit={(event) =>
                    void saveEditedSavedSearch(event, savedSearch)}
                >
                  <div class="grid gap-3 sm:grid-cols-2">
                    <label
                      class="block text-xs text-[var(--fmm-ink-secondary)]"
                    >
                      <span class="mb-1 block font-medium">Name</span>
                      <input
                        id="saved-search-name-{savedSearch.id}"
                        class="input glass-input h-9 w-full"
                        bind:value={editingSavedSearchName}
                        oninput={() => {
                          if (
                            savedSearchErrorId === savedSearch.id &&
                            (savedSearchErrorField === 'name' ||
                              savedSearchErrorField === 'form')
                          ) {
                            clearSavedSearchError();
                          }
                        }}
                        maxlength="120"
                        required
                        aria-invalid={hasRowError &&
                        savedSearchErrorField === 'name'
                          ? 'true'
                          : undefined}
                        aria-describedby={hasRowError &&
                        savedSearchErrorField === 'name'
                          ? `saved-search-error-${savedSearch.id}`
                          : undefined}
                      />
                    </label>
                    <label
                      class="block text-xs text-[var(--fmm-ink-secondary)]"
                    >
                      <span class="mb-1 block font-medium">Query</span>
                      <input
                        id="saved-search-query-{savedSearch.id}"
                        class="input glass-input h-9 w-full font-mono text-xs"
                        bind:value={editingSavedSearchQuery}
                        oninput={() => {
                          if (
                            !canQueryUseRelevance(editingSavedSearchQuery) &&
                            editingSavedSearchSort === 'relevance'
                          ) {
                            editingSavedSearchSort = 'recent';
                          }
                          if (
                            savedSearchErrorId === savedSearch.id &&
                            (savedSearchErrorField === 'query' ||
                              savedSearchErrorField === 'form')
                          ) {
                            clearSavedSearchError();
                          }
                        }}
                        maxlength="500"
                        required
                        aria-invalid={hasRowError &&
                        savedSearchErrorField === 'query'
                          ? 'true'
                          : undefined}
                        aria-describedby={hasRowError &&
                        savedSearchErrorField === 'query'
                          ? `saved-search-error-${savedSearch.id}`
                          : undefined}
                      />
                    </label>
                  </div>
                  <div class="flex flex-wrap items-center gap-3">
                    <label
                      class="inline-flex items-center gap-2 text-xs text-[var(--fmm-ink-secondary)]"
                      for="saved-search-sort-{savedSearch.id}"
                    >
                      <span class="font-medium">Sort</span>
                      <select
                        id="saved-search-sort-{savedSearch.id}"
                        class="select glass-input h-9 px-2.5 text-xs"
                        bind:value={editingSavedSearchSort}
                        onchange={() => {
                          if (
                            savedSearchErrorId === savedSearch.id &&
                            (savedSearchErrorField === 'sort' ||
                              savedSearchErrorField === 'form')
                          ) {
                            clearSavedSearchError();
                          }
                        }}
                        aria-invalid={hasRowError &&
                        savedSearchErrorField === 'sort'
                          ? 'true'
                          : undefined}
                        aria-describedby={hasRowError &&
                        savedSearchErrorField === 'sort'
                          ? `saved-search-error-${savedSearch.id}`
                          : undefined}
                      >
                        {#each SORT_OPTIONS as option (option.value)}
                          <option
                            value={option.value}
                            disabled={option.value === 'relevance' &&
                              !editingCanSortByRelevance}
                          >
                            {option.label}
                          </option>
                        {/each}
                      </select>
                    </label>
                    <label
                      class="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--fmm-ink-secondary)]"
                    >
                      <input
                        id="saved-search-pinned-{savedSearch.id}"
                        type="checkbox"
                        class="checkbox"
                        bind:checked={editingSavedSearchPinned}
                      />
                      <span>Pin to sidebar</span>
                    </label>
                    <div class="ml-auto flex flex-wrap items-center gap-2">
                      <button
                        type="submit"
                        class="btn preset-filled-secondary-500 h-9 px-3 text-xs"
                        disabled={!editingSavedSearchName.trim() ||
                          !editingSavedSearchQuery.trim()}
                      >
                        Save changes
                      </button>
                      <button
                        type="button"
                        class="btn preset-tonal h-9 px-3 text-xs"
                        onclick={(event) =>
                          void cancelEditSavedSearch(
                            savedSearch.id,
                            event.currentTarget,
                          )}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                </form>
              {:else}
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <div class="flex min-w-0 flex-wrap items-center gap-2">
                    <button
                      type="button"
                      data-saved-search-open={savedSearch.id}
                      class="rounded-none border px-3 py-1.5 text-left text-xs font-semibold transition {isSavedSearchCurrentlyLoaded(
                        savedSearch,
                      )
                        ? 'border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]'
                        : 'border-[var(--fmm-rule)] bg-[var(--fmm-surface)] text-[var(--fmm-ink)] hover:border-secondary-400/40 hover:text-secondary-200'}"
                      onclick={() => loadSavedSearch(savedSearch)}
                    >
                      {savedSearch.name}
                    </button>
                    <code
                      class="rounded-none bg-[var(--fmm-surface)] px-2 py-0.5 font-mono text-xs text-[var(--fmm-accent-fg)]"
                    >
                      {savedSearch.query}
                    </code>
                    <span
                      class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--fmm-ink-secondary)]"
                    >
                      {sortLabel(savedSearch.sort)}
                    </span>
                    {#if !isReadOnlySearchQuery(savedSearch.query)}
                      <span
                        class={savedSearch.unreadCount > 0
                          ? 'rounded-none bg-[var(--fmm-surface-active)] px-2.5 py-0.5 text-[11px] font-bold text-[var(--fmm-accent-fg)]'
                          : 'rounded-none bg-[var(--fmm-surface)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--fmm-ink-muted)]'}
                      >
                        {savedSearch.unreadCount} unread
                      </span>
                    {/if}
                    <span class="text-xs text-[var(--fmm-ink-muted)]">
                      {savedSearch.totalCount}
                      {savedSearch.totalCount === 1 ? 'match' : 'matches'}
                    </span>
                  </div>
                  <div class="flex flex-wrap items-center gap-2">
                    <ToggleButton
                      id="saved-search-pin-{savedSearch.id}"
                      class="btn h-8 px-3 text-xs {pinningSavedSearchIds[
                        savedSearch.id
                      ]
                        ? 'cursor-not-allowed'
                        : ''}"
                      pressedClass="border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]"
                      unpressedClass="preset-tonal"
                      data-saved-search-pin={savedSearch.id}
                      pressed={savedSearch.pinned}
                      label="Pin"
                      accessibleLabel={`Pin saved search ${savedSearch.name}`}
                      contextKey={savedSearch.name}
                      title={savedSearch.pinned
                        ? 'Unpin saved search'
                        : 'Pin saved search'}
                      aria-busy={Boolean(pinningSavedSearchIds[savedSearch.id])}
                      aria-disabled={Boolean(
                        pinningSavedSearchIds[savedSearch.id],
                      )}
                      onclick={(event) =>
                        void toggleSavedSearchPin(
                          savedSearch,
                          event.currentTarget,
                        )}
                    />
                    {#if cachedFeedToken}
                      <button
                        type="button"
                        data-saved-search-feed={savedSearch.id}
                        class="btn preset-tonal h-8 px-3 text-xs"
                        aria-label={copiedSavedSearchFeedId === savedSearch.id
                          ? `Copied feed URL for ${savedSearch.name}`
                          : `Copy feed URL for ${savedSearch.name}`}
                        onclick={() =>
                          void copySavedSearchRowFeedUrl(savedSearch)}
                      >
                        {copiedSavedSearchFeedId === savedSearch.id
                          ? 'Copied feed URL'
                          : 'Copy feed URL'}
                      </button>
                    {:else}
                      <a
                        href={savedSearchRowTokensHref(savedSearch.id)}
                        data-saved-search-feed={savedSearch.id}
                        class="btn preset-tonal h-8 px-3 text-xs no-underline"
                        aria-label={`Get feed URL for ${savedSearch.name}`}
                      >
                        Get feed URL
                      </a>
                    {/if}
                    <button
                      id="saved-search-edit-{savedSearch.id}"
                      type="button"
                      class="btn preset-tonal h-8 px-3 text-xs"
                      data-saved-search-edit={savedSearch.id}
                      aria-label={`Edit saved search ${savedSearch.name}`}
                      onclick={() => beginEditSavedSearch(savedSearch)}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      class="btn preset-tonal h-8 px-3 text-xs {deletingSavedSearchIds[
                        savedSearch.id
                      ]
                        ? 'cursor-not-allowed'
                        : ''}"
                      data-saved-search-delete={savedSearch.id}
                      aria-label={`Delete saved search ${savedSearch.name}`}
                      aria-busy={Boolean(
                        deletingSavedSearchIds[savedSearch.id],
                      )}
                      aria-disabled={Boolean(
                        deletingSavedSearchIds[savedSearch.id],
                      )}
                      onclick={(event) => {
                        if (
                          guardAriaDisabledClick(
                            event,
                            Boolean(deletingSavedSearchIds[savedSearch.id]),
                          )
                        ) {
                          return;
                        }
                        void deleteSavedSearch(
                          savedSearch.id,
                          savedSearch.name,
                        );
                      }}
                    >
                      Delete
                    </button>
                  </div>
                </div>
              {/if}
              {#if savedSearchError && savedSearchErrorId === savedSearch.id}
                <p
                  id="saved-search-error-{savedSearch.id}"
                  class="mt-2 text-sm text-[var(--fmm-error-fg)]"
                  role="alert"
                >
                  {savedSearchError}
                  {#if savedSearchUnauthorized}
                    <a href={signInHref} class="ml-2 underline">Sign in</a>
                  {/if}
                </p>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </details>
  {/if}

  {#if searched && offlineResults}
    <div
      class="mb-5 flex flex-col gap-3 rounded-none border border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] p-3.5 text-xs text-[var(--fmm-warning-fg)] sm:flex-row sm:items-center sm:justify-between"
      role="status"
      data-offline-search-notice
    >
      <div class="flex flex-col gap-1">
        <p class="text-sm font-semibold text-[var(--fmm-warning-fg)]">
          Cached stories:
        </p>
        <p class="leading-relaxed text-[var(--fmm-warning-fg)]/90">
          {#if browserOffline}
            You’re offline. Showing matches from your synced reading shelf, not
            your full server archive.
          {:else}
            Showing matches from your synced reading shelf while the server is
            unreachable.
          {/if}
        </p>
      </div>
      <SpinnerButton
        id="search-offline-refresh-button"
        data-offline-refresh
        bind:buttonEl={offlineRefreshButtonEl}
        baseClass="btn preset-tonal inline-flex min-h-11 w-full flex-none items-center justify-center gap-2 sm:w-auto"
        busy={refreshingLive}
        label="Refresh live search"
        busyLabel="Refreshing…"
        onclick={(event) =>
          void refreshLiveSearch({ trigger: event.currentTarget })}
      >
        {#snippet icon()}
          <svg
            aria-hidden="true"
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            class="text-[var(--fmm-warning-fg)]"
          >
            <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
            <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
            <path d="M16 16h5v5" />
          </svg>
        {/snippet}
      </SpinnerButton>
    </div>
  {/if}

  {#if searched && !errorMessage && matchedFeeds.length > 0}
    <div
      bind:this={matchingFeedsEl}
      class="mb-4 flex flex-wrap items-center gap-2 text-xs text-[var(--fmm-ink-muted)]"
      role="group"
      aria-label="Matching feeds"
    >
      <span class="font-semibold text-[var(--fmm-ink-secondary)]">
        Sources:
      </span>
      {#each matchedFeeds as feed (feed.id)}
        {const isFilteredToFeed = $derived(
          activeFeed.trim().toLowerCase() === feed.id.trim().toLowerCase(),
        )}
        {const isExcludedFeed = $derived(isSourceExcluded(feed.id, feed.title))}
        <span
          class="inline-flex items-center overflow-hidden rounded-none border transition {isFilteredToFeed
            ? 'border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]'
            : isExcludedFeed
              ? 'border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] text-[var(--fmm-error-fg)]'
              : 'border-[var(--fmm-rule)] bg-[var(--fmm-surface)] text-[var(--fmm-accent-fg)]'}"
        >
          <ToggleButton
            id="search-source-filter-{feed.id}"
            class="px-3 py-1 text-xs font-medium transition hover:bg-[var(--fmm-surface-active)]"
            pressed={isFilteredToFeed}
            busy={loading}
            label={feed.title}
            contextKey={feed.id}
            title={isFilteredToFeed
              ? `Remove feed:${feed.id} filter`
              : `Filter search to ${feed.title}`}
            onclick={(event) =>
              void toggleSourceFeed(feed.id, feed.title, event.currentTarget)}
          />
          <ToggleButton
            id="search-source-exclude-{feed.id}"
            class="border-l border-[var(--fmm-rule)] px-2 py-1 text-xs text-[var(--fmm-ink-muted)] transition hover:bg-[var(--fmm-error-bg)] hover:text-error-200"
            pressed={isExcludedFeed}
            busy={loading}
            label={`Exclude ${feed.title} from search`}
            iconOnly
            contextKey={feed.id}
            title={`Exclude ${feed.title} (-feed)`}
            onclick={(event) =>
              void excludeSourceFeed(feed.id, feed.title, event.currentTarget)}
          >
            {#snippet icon()}
              <span aria-hidden="true">−</span>
            {/snippet}
          </ToggleButton>
        </span>
      {/each}
    </div>
  {/if}

  {#if errorMessage}
    <div
      class="glass-card p-8 text-center"
      data-search-signin-notice={searchUnauthorized ? '' : undefined}
    >
      <p class="text-lg font-semibold text-[var(--fmm-error-fg)]" role="alert">
        {errorMessage}
      </p>
      <div class="mt-4 flex flex-wrap items-center justify-center gap-3">
        {#if searchUnauthorized}
          <a href={signInHref} class="btn preset-filled-primary-500">Sign in</a>
        {/if}
        <SpinnerButton
          id="search-retry-button"
          bind:buttonEl={retrySearchButtonEl}
          baseClass="btn preset-tonal inline-flex min-h-11 items-center justify-center gap-2"
          busy={loading}
          label="Try again"
          busyLabel="Retrying…"
          onclick={(event) => void retrySearch(event.currentTarget)}
        />
      </div>
    </div>
  {:else if loading}
    <div
      class="glass-card flex min-h-56 items-center justify-center p-8 text-center"
      aria-busy="true"
    >
      <div>
        <div
          class="mx-auto mb-4 h-8 w-8 animate-spin rounded-full border-2 border-primary-400 border-t-transparent"
        ></div>
        <p class="text-sm text-[var(--fmm-ink-muted)]">
          Searching your library…
        </p>
      </div>
    </div>
  {:else if !searched}
    <div
      class="glass-card flex min-h-56 items-center justify-center p-8 text-center"
    >
      <div>
        <p class="text-lg font-semibold text-[var(--fmm-ink)]">
          Search your library
        </p>
        <p class="section-subtitle mt-2">
          Enter a word, source, or filter above to search your stories.
        </p>
      </div>
    </div>
  {:else}
    {#if !offlineResults && pendingRelevanceRefreshCount > 0}
      <div
        class="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-none border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] px-4 py-2.5 text-xs text-[var(--fmm-accent-fg)]"
        role="status"
        data-search-live-refresh
      >
        <span>
          {pendingRelevanceRefreshCount === 1
            ? '1 new matching story arrived.'
            : `${pendingRelevanceRefreshCount} new matching stories arrived.`}
        </span>
        <button
          type="button"
          class="btn preset-filled-primary-500 h-8 px-3 text-xs"
          onclick={(event) => {
            resetSearchScrollAndSnapshot();
            void runSearch(false, { trigger: event.currentTarget });
          }}
        >
          Refresh results
        </button>
      </div>
    {/if}
    <ArticleList
      bind:articles
      totalPages={1}
      showInfiniteScroll={false}
      allowOfflineFallback={false}
      unreadOnly={isActiveUnreadOnlySearch}
      savedOnly={Boolean(
        activeParsedFilters?.saved &&
        !activeParsedFilters?.unread &&
        !activeParsedFilters?.read &&
        !activeParsedFilters?.hidden &&
        !activeParsedFilters?.rejected,
      )}
      removeOnUnsave={Boolean(activeParsedFilters?.saved)}
      removeOnRestore={Boolean(
        activeParsedFilters?.hidden || activeParsedFilters?.rejected,
      )}
      keepHiddenCards={Boolean(
        activeParsedFilters?.saved ||
        activeParsedFilters?.hidden ||
        activeParsedFilters?.rejected,
      )}
      matchesArticleFilter={matchesActiveSearchArticle}
      onSnapshotCountDelta={handleSnapshotCountDelta}
      onPreferenceMutation={async () => {
        invalidateReaderCounts();
        if (
          !offlineResults &&
          (typeof navigator === 'undefined' || navigator.onLine !== false)
        ) {
          await runSearch(false, { silent: true });
        }
      }}
      queuePagination={searchQueuePagination}
      streamOrigin={activeSearchOrigin}
      onMarkAllRead={markAllReadConfig
        ? () => toolbarRef?.triggerMarkAllRead()
        : undefined}
      emptyTitle={offlineResults
        ? isActiveUnreadOnlySearch
          ? 'No unread cached stories matched'
          : 'No cached stories matched'
        : isActiveUnreadOnlySearch
          ? 'No unread stories matched'
          : buildSearchQuery()
            ? 'No stories matched'
            : 'No stories found'}
      emptyMessage={offlineResults
        ? isActiveUnreadOnlySearch
          ? 'No unread cached stories match this search. Show all matches to check cached read stories, or reconnect for your full archive.'
          : 'Offline search checks your synced reading shelf. Reconnect to search your full server archive.'
        : isActiveUnreadOnlySearch
          ? 'You are all caught up on unread stories for this search. Show all matches to include stories you have already read.'
          : buildSearchQuery()
            ? 'Try fewer words, a different source, or a wider date range.'
            : 'Search by title, source, or full text to find a story.'}
      emptyCtaAction={isActiveUnreadOnlySearch
        ? (event) => {
            query = activeSearchQuery;
            applyFilter('all', event?.currentTarget ?? null);
          }
        : null}
      emptyCtaHref={isActiveUnreadOnlySearch ? null : '/'}
      emptyCtaLabel={isActiveUnreadOnlySearch
        ? 'Show all matches'
        : 'Return to the feed'}
    />
    {#if nextCursor}
      <div class="flex flex-col items-center gap-2">
        <PaginationControl
          bind:buttonEl={loadMoreButtonEl}
          label="Load more results"
          busyLabel="Loading…"
          busyAnnouncement="Loading more search results."
          busy={loadingMore}
          error={loadMoreError}
          onActivate={(button) => loadMoreSearch(button)}
        />
        {#if loadMoreUnauthorized}
          <a href={signInHref} class="btn btn-sm preset-filled-primary-500">
            Sign in
          </a>
        {/if}
      </div>
    {/if}
  {/if}
</div>
