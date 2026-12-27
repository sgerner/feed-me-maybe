<script lang="ts">
  import { getContext, tick, untrack } from 'svelte';
  import { slide } from 'svelte/transition';
  import { goto, refreshAll } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import { normalizeCategory, normalizeCategoryKey } from '#lib/category.ts';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import {
    clearSessionExpired,
    markSessionExpired,
  } from '#lib/client/session-auth.ts';
  import {
    createOfflineStreamReconciler,
    subscribePrivateDataCleared,
  } from '#lib/client/stream-offline-state.ts';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import FeedConfirmDialog from '#lib/components/FeedConfirmDialog.svelte';
  import FeedToolbar from '#lib/components/FeedToolbar.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import {
    buildHistoryPageUrl,
    HISTORY_DATE_RANGE_OPTIONS,
    HISTORY_SORT_OPTIONS,
    parseHistoryDateRange,
    parseHistorySort,
    resolveHistoryDateBounds,
    sanitizeHistoryDateInput,
    type HistoryDateRange,
    type HistorySort,
  } from '#lib/history-filters.ts';
  import {
    cacheHistoryArticles,
    clearCachedHistoryArticles,
    getCachedHistoryArticles,
    hasSyntheticOfflineFallback,
    OFFLINE_ARTICLES_CHANGED_EVENT,
    reconcileArticlesWithOfflineState,
    shouldIgnoreStaleOfflineFallback,
    type OfflineArticle,
  } from '#lib/offline/index.ts';
  import {
    addToast,
    getToasts,
    removeToast,
  } from '#lib/stores/toast.svelte.ts';
  import {
    createFocusGuard,
    findElementById,
    focusContentElement,
    runWithFocusHandoff,
  } from '#lib/utils/focus.ts';
  import {
    SHELL_FEED_STATE_CONTEXT_KEY,
    type ShellFeedStateContext,
  } from '#lib/utils/sidebar-state.ts';

  let selectMode = $state(false);

  type HistoryArticle = OfflineArticle & {
    read_at?: number | null;
    hide_on_open?: boolean | null;
  };

  type LayoutFeedOption = {
    id: string;
    title?: string | null;
    url?: string | null;
    category?: string | null;
  };

  let {
    data,
  }: {
    data: {
      articles: HistoryArticle[];
      page?: number;
      totalPages: number;
      totalArticles: number;
      initialHasMore?: boolean;
      nextCursor?: string | null;
      snapshotAt: number;
      snapshotRevision?: number;
      offlineFallback?: boolean;
      feedId?: string;
      category?: string;
      range?: HistoryDateRange;
      from?: string;
      to?: string;
      sort?: HistorySort;
      readAfter?: number;
      readBefore?: number;
      invalidCustomRange?: boolean;
      incompleteCustomRange?: boolean;
    };
  } = $props();

  const shellFeedState = getContext<ShellFeedStateContext | undefined>(
    SHELL_FEED_STATE_CONTEXT_KEY,
  );
  const initialIsFallback = untrack(() =>
    hasSyntheticOfflineFallback(data, pageStore.data),
  );

  let articles = $state<HistoryArticle[]>(
    untrack(() => (initialIsFallback ? [] : data.articles)),
  );
  let liveServerSnapshot = $state<HistoryArticle[]>(
    untrack(() => (initialIsFallback ? [] : data.articles)),
  );
  let activePage = $state(untrack(() => data.page ?? 1));
  let activeTotalPages = $state(
    untrack(() => (initialIsFallback ? 1 : data.totalPages)),
  );
  let activeInitialHasMore = $state(
    untrack(() => (initialIsFallback ? false : Boolean(data.initialHasMore))),
  );
  let activeNextCursor = $state<string | null>(
    untrack(() => (initialIsFallback ? null : (data.nextCursor ?? null))),
  );
  let baseHistoryCount = $state(
    untrack(() => (initialIsFallback ? 0 : data.totalArticles)),
  );
  let snapshotCountDelta = $state(0);
  let historySnapshotAt = $state(
    untrack(() =>
      !initialIsFallback && data.snapshotAt > 0 ? data.snapshotAt : 0,
    ),
  );
  let historySnapshotRevision = $state<number | undefined>(
    untrack(() =>
      !initialIsFallback && data.snapshotAt > 0
        ? data.snapshotRevision
        : undefined,
    ),
  );
  let privateDataCleared = $state(false);
  let liveSnapshotUrlSearch = $state(
    untrack(() => (!initialIsFallback ? pageStore.url.search : '')),
  );
  let lastLoadedArticles: HistoryArticle[] | null = null;
  let lastFilterSignature = '';
  let historyHydrationSeq = 0;
  const reconciledRemovedIds = new SvelteSet<string>();
  const OFFLINE_SHELF_TOAST = 'Showing your saved offline reading shelf';

  let isOffline = $state(
    typeof navigator !== 'undefined' && navigator.onLine === false,
  );
  let confirmingClear = $state(false);
  let clearingHistory = $state(false);
  let historyRootEl = $state<HTMLDivElement | null>(null);
  let clearButtonEl = $state<HTMLButtonElement | null>(null);
  let clearConfirmDialogEl = $state<HTMLDivElement | null>(null);
  let searchReadLinkEl = $state<HTMLAnchorElement | null>(null);
  let feedFilterSelectEl = $state<HTMLSelectElement | null>(null);
  let resetFiltersButtonEl = $state<HTMLButtonElement | null>(null);
  let customFromInput = $state(
    untrack(() => sanitizeHistoryDateInput(data.from)),
  );
  let customToInput = $state(untrack(() => sanitizeHistoryDateInput(data.to)));

  const isFallbackPageData = $derived(hasSyntheticOfflineFallback(data));
  const isFallbackData = $derived(
    hasSyntheticOfflineFallback(data, pageStore.data),
  );
  const sessionId = $derived(pageStore.data.sessionId);
  const userId = $derived(String(pageStore.data.userId || 'admin'));
  const hasLiveHistorySnapshot = $derived(historySnapshotAt > 0);
  const offlineScope = $derived(shellFeedState?.getUserId() || userId);

  const useFallbackUrlParams = $derived(
    isFallbackData &&
      !privateDataCleared &&
      (!hasLiveHistorySnapshot ||
        pageStore.url.search !== liveSnapshotUrlSearch),
  );
  const currentFeedId = $derived(
    typeof data.feedId === 'string'
      ? data.feedId.trim()
      : useFallbackUrlParams
        ? (pageStore.url.searchParams.get('feedId')?.trim() ?? '')
        : '',
  );
  const currentCategory = $derived(
    normalizeCategory(
      data.category !== undefined
        ? data.category
        : useFallbackUrlParams
          ? pageStore.url.searchParams.get('category')
          : '',
    ),
  );
  const currentRange = $derived<HistoryDateRange>(
    data.range !== undefined
      ? parseHistoryDateRange(data.range)
      : useFallbackUrlParams
        ? parseHistoryDateRange(pageStore.url.searchParams.get('range'))
        : 'all',
  );
  const currentFrom = $derived(
    currentRange === 'custom'
      ? sanitizeHistoryDateInput(
          data.from !== undefined
            ? data.from
            : useFallbackUrlParams
              ? pageStore.url.searchParams.get('from')
              : '',
        )
      : '',
  );
  const currentTo = $derived(
    currentRange === 'custom'
      ? sanitizeHistoryDateInput(
          data.to !== undefined
            ? data.to
            : useFallbackUrlParams
              ? pageStore.url.searchParams.get('to')
              : '',
        )
      : '',
  );
  const currentSort = $derived<HistorySort>(
    data.sort !== undefined
      ? parseHistorySort(data.sort)
      : useFallbackUrlParams
        ? parseHistorySort(pageStore.url.searchParams.get('sort'))
        : 'newest',
  );

  const customRangeInvalid = $derived(
    currentRange === 'custom' &&
      customFromInput.length > 0 &&
      customToInput.length > 0 &&
      customFromInput > customToInput,
  );
  const customRangeIncomplete = $derived(
    currentRange === 'custom' &&
      customFromInput.length === 0 &&
      customToInput.length === 0,
  );

  const resolvedClientBounds = $derived.by(() =>
    resolveHistoryDateBounds({
      range: currentRange,
      from: currentFrom,
      to: currentTo,
      now:
        hasLiveHistorySnapshot && historySnapshotAt > 0
          ? historySnapshotAt
          : data.snapshotAt > 0
            ? data.snapshotAt
            : Date.now(),
    }),
  );

  const effectiveReadAfter = $derived(
    data.readAfter !== undefined
      ? data.readAfter
      : resolvedClientBounds.readAfter,
  );
  const effectiveReadBefore = $derived(
    data.readBefore !== undefined
      ? data.readBefore
      : resolvedClientBounds.readBefore,
  );

  const hasScopeFilters = $derived(
    currentFeedId.length > 0 ||
      currentCategory.length > 0 ||
      effectiveReadAfter !== undefined ||
      effectiveReadBefore !== undefined,
  );
  const hasActiveFilters = $derived(
    hasScopeFilters || currentRange !== 'all' || currentSort !== 'newest',
  );
  const filterSignature = $derived(
    `${currentFeedId}:${currentCategory}:${currentRange}:${currentFrom}:${currentTo}:${currentSort}`,
  );

  const feedOptions = $derived.by(() => {
    const byId = new SvelteMap<string, string>();
    const layoutFeeds = Array.isArray(pageStore.data.feeds)
      ? (pageStore.data.feeds as LayoutFeedOption[])
      : [];
    for (const feed of layoutFeeds) {
      if (!feed?.id) continue;
      const label = (feed.title || feed.url || feed.id).trim();
      byId.set(feed.id, label || feed.id);
    }
    for (const article of articles) {
      if (article.feed_id && !byId.has(article.feed_id)) {
        const label = (
          article.feed_title ||
          article.feed_url ||
          article.feed_id
        ).trim();
        byId.set(article.feed_id, label || article.feed_id);
      }
    }
    if (currentFeedId && !byId.has(currentFeedId)) {
      byId.set(currentFeedId, currentFeedId);
    }
    return [...byId.entries()]
      .map(([id, title]) => ({ id, title }))
      .sort((a, b) =>
        a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }),
      );
  });

  const categoryOptions = $derived.by(() => {
    const byKey = new SvelteMap<string, string>();
    const addCategory = (raw: string | null | undefined) => {
      const normalized = normalizeCategory(raw);
      if (!normalized) return;
      const key = normalizeCategoryKey(normalized);
      if (!byKey.has(key)) {
        byKey.set(key, normalized);
      }
    };
    const layoutCategories = Array.isArray(pageStore.data.feedCategories)
      ? (pageStore.data.feedCategories as string[])
      : [];
    for (const category of layoutCategories) {
      addCategory(category);
    }
    const layoutFeeds = Array.isArray(pageStore.data.feeds)
      ? (pageStore.data.feeds as LayoutFeedOption[])
      : [];
    for (const feed of layoutFeeds) {
      addCategory(feed?.category);
    }
    for (const article of articles) {
      addCategory(article.feed_category);
    }
    if (currentCategory) {
      addCategory(currentCategory);
    }
    return [...byKey.values()].sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' }),
    );
  });

  const historyCount = $derived(
    (isFallbackPageData || isFallbackData) && !hasLiveHistorySnapshot
      ? articles.length
      : Math.max(
          articles.length,
          Math.max(0, baseHistoryCount + snapshotCountDelta),
        ),
  );

  const isClearDisabled = $derived(
    clearingHistory ||
      isOffline ||
      (isFallbackData && !hasLiveHistorySnapshot) ||
      historyCount === 0 ||
      customRangeInvalid ||
      customRangeIncomplete ||
      Boolean(data.invalidCustomRange) ||
      resolvedClientBounds.invalidCustomRange ||
      resolvedClientBounds.incompleteCustomRange,
  );

  function formatScopeDate(isoDate: string): string {
    const clean = sanitizeHistoryDateInput(isoDate);
    if (!clean) return '';
    const [yearStr, monthStr, dayStr] = clean.split('-');
    const date = new Date(
      Date.UTC(Number(yearStr), Number(monthStr) - 1, Number(dayStr)),
    );
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(date);
  }

  const activeClearScopeItems = $derived.by(() => {
    const items: string[] = [];
    if (currentFeedId) {
      const feedLabel =
        feedOptions.find((feed) => feed.id === currentFeedId)?.title ||
        currentFeedId;
      items.push(feedLabel);
    }
    if (currentCategory) {
      items.push(currentCategory);
    }
    if (effectiveReadAfter !== undefined || effectiveReadBefore !== undefined) {
      if (currentRange === 'today') {
        items.push('Today');
      } else if (currentRange === '7d') {
        items.push('Last 7 days');
      } else if (currentRange === '30d') {
        items.push('Last 30 days');
      } else if (currentRange === 'custom') {
        const fromLabel = formatScopeDate(currentFrom);
        const toLabel = formatScopeDate(currentTo);
        if (fromLabel && toLabel) {
          items.push(`${fromLabel} to ${toLabel}`);
        } else if (fromLabel) {
          items.push(`From ${fromLabel}`);
        } else if (toLabel) {
          items.push(`Through ${toLabel}`);
        }
      }
    }
    return items;
  });

  const loadMoreSearchParams = $derived.by(() => {
    const params: Record<string, string> = {
      history: '1',
    };
    const effectiveSnapshotAt = hasLiveHistorySnapshot
      ? historySnapshotAt
      : data.snapshotAt;
    const effectiveRevision = hasLiveHistorySnapshot
      ? historySnapshotRevision
      : data.snapshotRevision;
    if (effectiveSnapshotAt > 0) {
      params.snapshotAt = String(effectiveSnapshotAt);
      if (effectiveRevision !== undefined) {
        params.snapshotRevision = String(effectiveRevision);
      }
    }
    if (currentFeedId) {
      params.feedId = currentFeedId;
    }
    if (currentCategory) {
      params.category = currentCategory;
    }
    if (effectiveReadAfter !== undefined) {
      params.readAfter = String(effectiveReadAfter);
    }
    if (effectiveReadBefore !== undefined) {
      params.readBefore = String(effectiveReadBefore);
    }
    if (currentSort === 'oldest') {
      params.sort = 'oldest';
    }
    return params;
  });

  const loadedArticles = $derived(data.articles);

  function filterAndSortOfflineHistory(
    items: HistoryArticle[],
  ): HistoryArticle[] {
    if (resolvedClientBounds.invalidCustomRange || data.invalidCustomRange) {
      return [];
    }
    const categoryKey = normalizeCategoryKey(currentCategory);
    const filtered = items.filter((article) => {
      if (currentFeedId && article.feed_id !== currentFeedId) return false;
      if (
        categoryKey &&
        normalizeCategoryKey(article.feed_category) !== categoryKey
      ) {
        return false;
      }
      const readTs =
        article.read_at ?? article.updated_at ?? article.fetched_at ?? 0;
      if (effectiveReadAfter !== undefined && readTs < effectiveReadAfter) {
        return false;
      }
      if (effectiveReadBefore !== undefined && readTs > effectiveReadBefore) {
        return false;
      }
      return true;
    });
    const dir = currentSort === 'oldest' ? 1 : -1;
    return filtered.sort((a, b) => {
      const aRead = a.read_at ?? a.updated_at ?? a.fetched_at ?? 0;
      const bRead = b.read_at ?? b.updated_at ?? b.fetched_at ?? 0;
      return (aRead - bRead) * dir || a.id.localeCompare(b.id) * dir;
    });
  }

  function showOfflineShelfToast(): void {
    if (getToasts().some((toast) => toast.message === OFFLINE_SHELF_TOAST)) {
      return;
    }
    addToast(OFFLINE_SHELF_TOAST, 'info');
  }

  function clearOfflineShelfToast(): void {
    for (const toast of [...getToasts()]) {
      if (toast.message === OFFLINE_SHELF_TOAST) {
        removeToast(toast.id);
      }
    }
  }

  function rehydrateCachedHistory(scope: string): void {
    const seq = ++historyHydrationSeq;
    void getCachedHistoryArticles(scope, 50)
      .then((cached) => {
        if (
          seq !== historyHydrationSeq ||
          privateDataCleared ||
          hasLiveHistorySnapshot
        ) {
          return;
        }
        const filtered = filterAndSortOfflineHistory(cached);
        articles = filtered;
        baseHistoryCount = filtered.length;
        if (filtered.length > 0 && (isFallbackData || isOffline)) {
          showOfflineShelfToast();
        }
      })
      .catch(() => undefined);
  }

  function resetSnapshotState(
    options: { clearLastLoaded?: boolean } = {},
  ): void {
    historySnapshotAt = 0;
    historySnapshotRevision = undefined;
    liveServerSnapshot = [];
    snapshotCountDelta = 0;
    reconciledRemovedIds.clear();
    activePage = 1;
    activeTotalPages = 1;
    activeInitialHasMore = false;
    activeNextCursor = null;
    baseHistoryCount = 0;
    if (options.clearLastLoaded) {
      lastLoadedArticles = null;
    }
    articles = [];
  }

  $effect(() => {
    customFromInput = currentFrom;
    customToInput = currentTo;
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    const syncOnlineStatus = () => {
      isOffline =
        typeof navigator !== 'undefined' && navigator.onLine === false;
    };
    syncOnlineStatus();
    window.addEventListener('online', syncOnlineStatus);
    window.addEventListener('offline', syncOnlineStatus);
    return () => {
      window.removeEventListener('online', syncOnlineStatus);
      window.removeEventListener('offline', syncOnlineStatus);
    };
  });

  $effect(() => {
    const currentSignature = filterSignature;
    if (
      loadedArticles === lastLoadedArticles &&
      currentSignature === lastFilterSignature
    ) {
      return;
    }
    const viewChanged =
      lastFilterSignature !== '' && currentSignature !== lastFilterSignature;
    lastLoadedArticles = loadedArticles;
    lastFilterSignature = currentSignature;

    if (!isFallbackData) {
      privateDataCleared = false;
      historyHydrationSeq += 1;
      clearOfflineShelfToast();
      liveSnapshotUrlSearch = pageStore.url.search;
      const nextRevision = data.snapshotRevision;
      if (
        viewChanged ||
        data.snapshotAt !== historySnapshotAt ||
        nextRevision !== historySnapshotRevision
      ) {
        historySnapshotAt = data.snapshotAt;
        historySnapshotRevision = nextRevision;
        snapshotCountDelta = 0;
        reconciledRemovedIds.clear();
      }
      activePage = data.page ?? 1;
      activeTotalPages = data.totalPages;
      activeInitialHasMore = Boolean(data.initialHasMore);
      activeNextCursor = data.nextCursor ?? null;
      baseHistoryCount = data.totalArticles;
      liveServerSnapshot = loadedArticles;
      articles = loadedArticles;
      return;
    }

    if (
      shouldIgnoreStaleOfflineFallback({
        isFallback: true,
        viewChanged,
        hasLiveSnapshot: hasLiveHistorySnapshot,
        recoveredCount: articles.length,
      })
    ) {
      if (!hasLiveHistorySnapshot && !privateDataCleared) {
        rehydrateCachedHistory(offlineScope);
      }
      return;
    }

    resetSnapshotState();
    if (!privateDataCleared) {
      rehydrateCachedHistory(offlineScope);
    }
  });

  $effect(() =>
    subscribePrivateDataCleared(() => {
      privateDataCleared = true;
      historyHydrationSeq += 1;
      resetSnapshotState({ clearLastLoaded: true });
      confirmingClear = false;
      clearOfflineShelfToast();
    }),
  );

  $effect(() => {
    if (
      typeof window === 'undefined' ||
      privateDataCleared ||
      !isFallbackData ||
      hasLiveHistorySnapshot
    ) {
      return;
    }

    const scope = offlineScope;
    const onOfflineArticlesChanged = () => {
      if (privateDataCleared || hasLiveHistorySnapshot) return;
      rehydrateCachedHistory(scope);
    };

    window.addEventListener(
      OFFLINE_ARTICLES_CHANGED_EVENT,
      onOfflineArticlesChanged,
    );
    return () => {
      window.removeEventListener(
        OFFLINE_ARTICLES_CHANGED_EVENT,
        onOfflineArticlesChanged,
      );
    };
  });

  $effect(() => {
    if (
      typeof window === 'undefined' ||
      privateDataCleared ||
      isFallbackData ||
      !hasLiveHistorySnapshot ||
      !sessionId ||
      sessionId === 'offline'
    ) {
      return;
    }

    const scope = shellFeedState?.getUserId() || userId;
    const serverArticles = liveServerSnapshot;
    const snapshotAt = historySnapshotAt;
    const snapshotRevision = historySnapshotRevision;
    let cancelled = false;

    const reconcileHistoryView = createOfflineStreamReconciler({
      getCurrentArticles: () => untrack(() => articles),
      setArticles: (next) => {
        articles = next;
      },
      serverArticles,
      reconciledRemovedIds,
      applySnapshotCountDelta,
      reconcile: (candidateServerArticles) =>
        reconcileArticlesWithOfflineState(scope, candidateServerArticles, {
          visibility: 'history',
          snapshotAt,
          snapshotRevision,
        }),
      isCancelled: () => cancelled || privateDataCleared,
    });

    const onOfflineArticlesChanged = () => {
      void reconcileHistoryView().catch(() => {
        // Ignore IndexedDB errors when offline storage is unavailable.
      });
    };

    window.addEventListener(
      OFFLINE_ARTICLES_CHANGED_EVENT,
      onOfflineArticlesChanged,
    );

    void (async () => {
      try {
        if (navigator.onLine !== false && serverArticles.length > 0) {
          await cacheHistoryArticles(scope, serverArticles);
          if (cancelled || privateDataCleared) return;
        }
        await reconcileHistoryView();
      } catch {
        // Ignore IndexedDB errors when offline storage is unavailable.
      }
    })();

    return () => {
      cancelled = true;
      window.removeEventListener(
        OFFLINE_ARTICLES_CHANGED_EVENT,
        onOfflineArticlesChanged,
      );
    };
  });

  function applySnapshotCountDelta(delta: number): void {
    snapshotCountDelta += delta;
  }

  function navigateWithFilters(overrides: {
    feedId?: string;
    category?: string;
    range?: HistoryDateRange;
    from?: string;
    to?: string;
    sort?: HistorySort;
  }): void {
    const nextRange = overrides.range ?? currentRange;
    const target = buildHistoryPageUrl({
      feedId: overrides.feedId ?? currentFeedId,
      category: overrides.category ?? currentCategory,
      range: nextRange,
      from: nextRange === 'custom' ? (overrides.from ?? customFromInput) : '',
      to: nextRange === 'custom' ? (overrides.to ?? customToInput) : '',
      sort: overrides.sort ?? currentSort,
    });
    void goto(target, { replace: true, reset: false });
  }

  function handleFeedChange(event: Event): void {
    const nextFeedId = (event.currentTarget as HTMLSelectElement).value;
    navigateWithFilters({ feedId: nextFeedId });
  }

  function handleCategoryChange(event: Event): void {
    const nextCategory = (event.currentTarget as HTMLSelectElement).value;
    navigateWithFilters({ category: nextCategory });
  }

  function handleRangeChange(nextRange: HistoryDateRange): void {
    if (nextRange === currentRange) return;
    if (nextRange !== 'custom') {
      customFromInput = '';
      customToInput = '';
    } else if (!customFromInput && !customToInput) {
      confirmingClear = false;
    }
    navigateWithFilters({
      range: nextRange,
      from: nextRange === 'custom' ? customFromInput : '',
      to: nextRange === 'custom' ? customToInput : '',
    });
  }

  function handleCustomDateChange(field: 'from' | 'to', value: string): void {
    const clean = sanitizeHistoryDateInput(value);
    if (field === 'from') {
      customFromInput = clean;
    } else {
      customToInput = clean;
    }
    const nextFrom = field === 'from' ? clean : customFromInput;
    const nextTo = field === 'to' ? clean : customToInput;
    if (nextFrom && nextTo && nextFrom > nextTo) {
      confirmingClear = false;
      return;
    }
    if (!nextFrom && !nextTo) {
      confirmingClear = false;
    }
    navigateWithFilters({
      range: 'custom',
      from: nextFrom,
      to: nextTo,
    });
  }

  function handleSortChange(nextSort: HistorySort): void {
    if (nextSort === currentSort) return;
    navigateWithFilters({ sort: nextSort });
  }

  function getClearHistoryFallbackTargets() {
    return [
      () => clearButtonEl,
      () => searchReadLinkEl,
      () => feedFilterSelectEl,
      () => findElementById('main-content'),
    ];
  }

  async function resetFilters(
    trigger?: HTMLButtonElement | null,
  ): Promise<void> {
    const focusGuard = createFocusGuard(
      trigger ?? (() => resetFiltersButtonEl),
    );
    await runWithFocusHandoff(
      async () => {
        customFromInput = '';
        customToInput = '';
        await goto('/history', { replace: true, reset: false });
      },
      [
        () => feedFilterSelectEl,
        () => searchReadLinkEl,
        () => findElementById('main-content'),
      ],
      { guard: focusGuard, flush: tick },
    );
  }

  async function cancelClearHistory(): Promise<void> {
    if (clearingHistory) return;
    const focusGuard = createFocusGuard([clearButtonEl, clearConfirmDialogEl]);
    await runWithFocusHandoff(
      () => {
        confirmingClear = false;
      },
      getClearHistoryFallbackTargets(),
      { guard: focusGuard, flush: tick },
    );
  }

  async function confirmClearHistory(
    triggerEl?: HTMLButtonElement | null,
  ): Promise<void> {
    if (isClearDisabled) return;
    const focusGuard = createFocusGuard([
      triggerEl,
      clearButtonEl,
      clearConfirmDialogEl,
    ]);
    clearingHistory = true;

    const clearFilters: {
      feedId?: string;
      category?: string;
      readAfter?: number;
      readBefore?: number;
    } = {};
    if (currentFeedId) clearFilters.feedId = currentFeedId;
    if (currentCategory) clearFilters.category = currentCategory;
    if (effectiveReadAfter !== undefined) {
      clearFilters.readAfter = effectiveReadAfter;
    }
    if (effectiveReadBefore !== undefined) {
      clearFilters.readBefore = effectiveReadBefore;
    }

    const clearPayload = {
      scope: hasScopeFilters ? ('filtered' as const) : ('all' as const),
      ...clearFilters,
    };

    let clearedOk = false;
    let sessionExpired = false;
    try {
      const response = await fetchWithCsrf('/api/history/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(clearPayload),
      });
      const result = (await response.json().catch(() => ({}))) as {
        success?: boolean;
        cleared?: unknown;
        preservedSaved?: unknown;
        error?: string;
      };
      if (response.status === 401) {
        markSessionExpired();
        addToast(
          'Session expired — sign in to clear reading history.',
          'error',
        );
        sessionExpired = true;
      } else if (!response.ok || !result.success) {
        addToast(result.error || 'Could not clear reading history.', 'error');
      } else {
        clearSessionExpired();
        const cleared = Number(result.cleared ?? 0);
        const preservedSaved = Number(result.preservedSaved ?? 0);

        await clearCachedHistoryArticles(offlineScope, clearFilters).catch(
          () => undefined,
        );

        const remaining = articles.filter((item) => Boolean(item.saved));
        articles = remaining;
        liveServerSnapshot = liveServerSnapshot.filter((item) =>
          Boolean(item.saved),
        );
        baseHistoryCount = Math.max(remaining.length, preservedSaved);
        snapshotCountDelta = 0;
        reconciledRemovedIds.clear();
        activePage = 1;
        activeTotalPages = Math.max(1, Math.ceil(baseHistoryCount / 25));
        activeInitialHasMore = baseHistoryCount > remaining.length;
        activeNextCursor = null;
        confirmingClear = false;
        clearedOk = true;

        if (cleared > 0 && preservedSaved > 0) {
          addToast(
            `Cleared ${cleared} ${cleared === 1 ? 'story' : 'stories'} from history (${preservedSaved} saved kept).`,
            'success',
          );
        } else if (cleared > 0) {
          addToast(
            `Cleared ${cleared} ${cleared === 1 ? 'story' : 'stories'} from history.`,
            'success',
          );
        } else if (preservedSaved > 0) {
          addToast(
            `No history cleared (${preservedSaved} saved ${preservedSaved === 1 ? 'story' : 'stories'} kept).`,
            'info',
          );
        } else {
          addToast('Reading history is already empty.', 'info');
        }
      }
    } catch {
      addToast('Could not clear reading history.', 'error');
    } finally {
      clearingHistory = false;
    }

    if (sessionExpired) {
      await runWithFocusHandoff(
        () => {
          confirmingClear = false;
        },
        getClearHistoryFallbackTargets(),
        { guard: focusGuard, flush: tick },
      );
      return;
    }

    if (clearedOk) {
      try {
        await refreshAll();
      } catch {
        // Keep optimistic cleared state if background refresh fails.
      }
      await tick();
      if (!focusGuard.hadFocus || !focusGuard.shouldRestore()) return;
      if (clearButtonEl && !clearButtonEl.disabled) {
        clearButtonEl.focus();
      } else {
        const emptyStateRegion = historyRootEl?.querySelector<HTMLElement>(
          '.stream-focus-region[role="region"]',
        );
        if (emptyStateRegion) {
          focusContentElement(emptyStateRegion);
        } else {
          const headerHeading = historyRootEl?.querySelector<HTMLElement>('h1');
          if (headerHeading) {
            focusContentElement(headerHeading);
          } else if (searchReadLinkEl) {
            searchReadLinkEl.focus();
          }
        }
      }
    }
  }
</script>

<svelte:head>
  <title>History · Feed Me Maybe</title>
  <meta
    name="description"
    content="Recently read stories with feed, category, date range, and sort controls."
  />
</svelte:head>

<div class="mx-auto max-w-4xl" bind:this={historyRootEl}>
  <StreamHeader
    eyebrow="Reading history"
    title="History"
    subtitle={`${historyCount} read ${historyCount === 1 ? 'story' : 'stories'}.`}
  >
    {#snippet actions()}
      <button
        type="button"
        bind:this={clearButtonEl}
        data-clear-history
        class="btn preset-tonal-error inline-flex items-center gap-1.5"
        disabled={isClearDisabled}
        onclick={() => {
          confirmingClear = true;
        }}
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M4 7h16" />
          <path d="M10 11v6" />
          <path d="M14 11v6" />
          <path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12" />
          <path d="M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3" />
        </svg>
        <span>Clear history</span>
      </button>
      <a
        bind:this={searchReadLinkEl}
        href="/search?q=is%3Aread"
        class="btn preset-tonal no-underline"
      >
        Search read
      </a>
    {/snippet}
  </StreamHeader>

  {#snippet clearScopeDetails()}
    <div
      class="flex flex-wrap items-center gap-1.5 text-xs text-[var(--fmm-ink-muted)]"
      data-history-clear-scope
    >
      <span class="font-medium text-[var(--fmm-ink-muted)]">Scope:</span>
      {#each activeClearScopeItems as item, index (item)}
        {#if index > 0}
          <span aria-hidden="true" class="text-[var(--fmm-ink-muted)]">·</span>
        {/if}
        <span
          class="inline-flex items-center rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] px-2.5 py-0.5 text-xs font-medium text-[var(--fmm-ink)]"
        >
          {item}
        </span>
      {/each}
    </div>
  {/snippet}

  {#if confirmingClear}
    <FeedConfirmDialog
      bind:element={clearConfirmDialogEl}
      idPrefix="history-clear-confirm"
      heading={hasScopeFilters
        ? 'Clear filtered reading history?'
        : 'Clear all reading history?'}
      description={hasScopeFilters
        ? `Remove ${historyCount} matching read ${historyCount === 1 ? 'story' : 'stories'} from your reading history? Saved stories stay intact in History and Saved.`
        : `Remove all ${historyCount} read ${historyCount === 1 ? 'story' : 'stories'} from your reading history? Saved stories stay intact in History and Saved.`}
      details={hasScopeFilters && activeClearScopeItems.length > 0
        ? clearScopeDetails
        : undefined}
      warning={hasScopeFilters
        ? ''
        : 'No filters are active — this clears all non-saved reading history across every feed and date range.'}
      confirmLabel="Clear history"
      busyLabel="Clearing…"
      tone="danger"
      busy={clearingHistory}
      class="mb-4"
      onConfirm={confirmClearHistory}
      onCancel={cancelClearHistory}
    />
  {/if}

  <FeedToolbar bind:selectMode>
    <select
      bind:this={feedFilterSelectEl}
      aria-label="Filter by feed"
      onchange={handleFeedChange}
      class="select glass-input h-9 !w-auto max-w-[13rem] py-0 pr-8 pl-2.5 text-xs"
    >
      <option value="" selected={currentFeedId === ''}>All feeds</option>
      {#each feedOptions as feed (feed.id)}
        <option value={feed.id} selected={currentFeedId === feed.id}>
          {feed.title}
        </option>
      {/each}
    </select>

    <select
      aria-label="Filter by category"
      onchange={handleCategoryChange}
      class="select glass-input h-9 !w-auto max-w-[11rem] py-0 pr-8 pl-2.5 text-xs"
    >
      <option value="" selected={currentCategory === ''}>All categories</option>
      {#each categoryOptions as cat (cat)}
        <option
          value={cat}
          selected={normalizeCategoryKey(currentCategory) ===
            normalizeCategoryKey(cat)}
        >
          {cat}
        </option>
      {/each}
    </select>

    <div class="feed-sort-tabs flex-wrap" role="group" aria-label="Date range">
      {#each HISTORY_DATE_RANGE_OPTIONS as option (option.value)}
        <button
          type="button"
          class="feed-sort-tab"
          class:feed-sort-tab-active={currentRange === option.value}
          aria-pressed={currentRange === option.value}
          onclick={() => handleRangeChange(option.value)}
        >
          {option.label}
        </button>
      {/each}
    </div>

    {#if hasActiveFilters}
      <button
        type="button"
        bind:this={resetFiltersButtonEl}
        data-reset-history-filters
        class="btn preset-tonal h-9 px-3 text-xs"
        onclick={(event) => void resetFilters(event.currentTarget)}
      >
        Reset filters
      </button>
    {/if}

    {#snippet actions()}
      <div
        class="feed-sort-tabs"
        role="group"
        aria-label="Sort reading history"
      >
        {#each HISTORY_SORT_OPTIONS as option (option.value)}
          <button
            type="button"
            class="feed-sort-tab"
            class:feed-sort-tab-active={currentSort === option.value}
            aria-pressed={currentSort === option.value}
            onclick={() => handleSortChange(option.value)}
          >
            {option.label}
          </button>
        {/each}
      </div>
    {/snippet}

    {#snippet filters()}
      {#if currentRange === 'custom'}
        <div
          transition:slide={{ duration: 160 }}
          class="flex flex-wrap items-center gap-2 text-xs text-[var(--fmm-ink-muted)]"
          data-history-custom-range
        >
          <label class="inline-flex items-center gap-1.5">
            <span>From</span>
            <input
              type="date"
              aria-label="Read from date"
              value={customFromInput}
              onchange={(event) =>
                handleCustomDateChange(
                  'from',
                  (event.currentTarget as HTMLInputElement).value,
                )}
              class="input glass-input h-9 !w-auto px-2.5 py-0 text-xs"
            />
          </label>
          <label class="inline-flex items-center gap-1.5">
            <span>To</span>
            <input
              type="date"
              aria-label="Read to date"
              value={customToInput}
              onchange={(event) =>
                handleCustomDateChange(
                  'to',
                  (event.currentTarget as HTMLInputElement).value,
                )}
              class="input glass-input h-9 !w-auto px-2.5 py-0 text-xs"
            />
          </label>
          {#if customRangeInvalid || data.invalidCustomRange}
            <span class="text-xs text-[var(--fmm-error-fg)]" role="alert">
              Start date must be on or before end date.
            </span>
          {:else if customRangeIncomplete}
            <span
              class="text-xs text-[var(--fmm-ink-muted)]"
              role="status"
              data-history-custom-range-hint
            >
              Choose a From or To date to filter and clear a custom range.
            </span>
          {/if}
        </div>
      {/if}
    {/snippet}
  </FeedToolbar>

  {#key filterSignature}
    <ArticleList
      bind:articles
      bind:selectMode
      feedId={currentFeedId || undefined}
      initialPage={activePage}
      initialHasMore={activeInitialHasMore}
      initialNextCursor={activeNextCursor}
      totalPages={activeTotalPages}
      historyOnly
      allowOfflineFallback={false}
      hasLiveSnapshot={hasLiveHistorySnapshot}
      isOfflineFallback={isFallbackData && !hasLiveHistorySnapshot}
      onSnapshotCountDelta={applySnapshotCountDelta}
      {loadMoreSearchParams}
      emptyTitle={customRangeInvalid || data.invalidCustomRange
        ? 'Invalid custom date range'
        : hasScopeFilters
          ? 'No matching reading history'
          : 'No reading history yet'}
      emptyMessage={customRangeInvalid || data.invalidCustomRange
        ? 'Start date must be on or before end date. Adjust the custom dates or reset filters.'
        : hasScopeFilters
          ? 'Try widening your date range or resetting the active filters.'
          : 'Stories you open or mark as read appear here from newest to oldest.'}
      emptyCtaHref={null}
    />
  {/key}
</div>
