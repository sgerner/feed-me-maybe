<script lang="ts">
  import { getContext, untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { SvelteSet } from 'svelte/reactivity';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import ArticleSortPills from '#lib/components/ArticleSortPills.svelte';
  import FeedToolbar from '#lib/components/FeedToolbar.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import {
    parseSavedArticleSort,
    type ArticleSort,
  } from '#lib/constants/article-sort.ts';
  import {
    advanceServerStateWatermark,
    cacheArticles,
    cacheSavedArticles,
    getServerStateWatermark,
    hasInFlightOnlineSaves,
    hasSyntheticOfflineFallback,
    OFFLINE_ARTICLES_CHANGED_EVENT,
    OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
    reconcileArticlesWithOfflineState,
    refreshOfflineArticleBodies,
    shouldIgnoreStaleOfflineFallback,
    type OfflineArticle,
    waitForInFlightOnlineSaves,
  } from '#lib/offline/index.ts';
  import { DEFAULT_OFFLINE_LIMITS } from '#lib/offline/types.ts';
  import {
    SHELL_FEED_STATE_CONTEXT_KEY,
    type ShellFeedStateContext,
  } from '#lib/utils/sidebar-state.ts';

  let {
    data,
  }: {
    data: {
      articles: OfflineArticle[];
      page: number;
      totalPages: number;
      totalArticles: number;
      initialHasMore: boolean;
      nextCursor?: string | null;
      unreadOnly?: boolean;
      sort?: ArticleSort;
      snapshotAt: number;
      snapshotRevision?: number;
      serverStateAt?: number | null;
      offlineFallback?: boolean;
    };
  } = $props();
  const shellFeedState = getContext<ShellFeedStateContext | undefined>(
    SHELL_FEED_STATE_CONTEXT_KEY,
  );
  let articles = $state<OfflineArticle[]>([]);
  let snapshotCountDelta = $state(0);
  let baseSavedCount = $state(0);
  let savedSnapshotAt = $state<number | null>(null);
  let savedSnapshotRevision = $state<number | undefined>(undefined);
  let liveServerSnapshot = $state<OfflineArticle[]>([]);
  let activePage = $state(1);
  let activeTotalPages = $state(1);
  let activeInitialHasMore = $state(false);
  let activeNextCursor = $state<string | null | undefined>(undefined);
  let activeServerStateAt = $state<number | null | undefined>(undefined);
  let privateDataCleared = $state(false);
  let initialReconcileDone = $state(false);
  const reconciledRemovedIds = new SvelteSet<string>();

  let activeUnreadOnly = $state(
    untrack(() =>
      data.unreadOnly !== undefined
        ? Boolean(data.unreadOnly)
        : page.url.searchParams.get('unread') === '1',
    ),
  );
  let activeSort = $state<ArticleSort>(
    untrack(() =>
      data.sort
        ? parseSavedArticleSort(data.sort)
        : parseSavedArticleSort(page.url.searchParams.get('sort')),
    ),
  );

  const currentUnreadOnly = $derived(activeUnreadOnly);
  const currentSort = $derived<ArticleSort>(activeSort);

  function setUnreadFilter(nextUnread: boolean): void {
    const next = new URL(page.url.href);
    if (nextUnread) {
      next.searchParams.set('unread', '1');
    } else {
      next.searchParams.delete('unread');
    }
    next.searchParams.delete('page');
    const target = `${next.pathname}${next.search}`;
    const current = `${page.url.pathname}${page.url.search}`;
    if (target !== current) {
      void goto(target, { replace: true, reset: false });
    }
  }

  const isFallbackPageData = $derived(hasSyntheticOfflineFallback(data));
  const isFallbackData = $derived(hasSyntheticOfflineFallback(data, page.data));
  const sessionId = $derived(page.data.sessionId);
  const userId = $derived(String(page.data.userId || 'admin'));
  const hasLiveSavedSnapshot = $derived(
    savedSnapshotAt !== null && savedSnapshotAt > 0,
  );

  const localOnlySavedCount = $derived(
    articles.filter(
      (item) => item.local_only && (!currentUnreadOnly || !item.read),
    ).length,
  );

  const savedCount = $derived(
    isFallbackPageData && !hasLiveSavedSnapshot
      ? articles.length
      : Math.max(
          0,
          (savedSnapshotAt === null
            ? (data.totalArticles ?? data.articles.length)
            : baseSavedCount) +
            snapshotCountDelta +
            localOnlySavedCount,
        ),
  );

  const effectiveSnapshotAt = $derived(
    !isFallbackPageData && data.snapshotAt > 0
      ? data.snapshotAt
      : (savedSnapshotAt ?? 0),
  );
  const effectiveSnapshotRevision = $derived(
    !isFallbackPageData && data.snapshotRevision !== undefined
      ? data.snapshotRevision
      : savedSnapshotRevision,
  );

  const loadMoreSearchParams = $derived.by(() => {
    const params: Record<string, string> = {
      saved: '1',
    };
    if (currentUnreadOnly) {
      params.unread = '1';
    }
    if (currentSort !== 'newest') {
      params.sort = currentSort;
    }
    if (effectiveSnapshotAt > 0) {
      params.snapshotAt = String(effectiveSnapshotAt);
      if (effectiveSnapshotRevision !== undefined) {
        params.snapshotRevision = String(effectiveSnapshotRevision);
      }
    }
    return params;
  });

  // Count refreshes can replace page data while reusing the loaded articles.
  const loadedArticles = $derived<OfflineArticle[]>(data.articles);
  let lastLoadedArticles: OfflineArticle[] | null = null;
  let lastViewKey = '';

  $effect(() => {
    const urlUnread = page.url.searchParams.get('unread') === '1';
    const urlSort = parseSavedArticleSort(page.url.searchParams.get('sort'));
    const incomingUnread = isFallbackPageData
      ? urlUnread
      : data.unreadOnly !== undefined
        ? Boolean(data.unreadOnly)
        : urlUnread;
    const incomingSort = isFallbackPageData
      ? urlSort
      : data.sort
        ? parseSavedArticleSort(data.sort)
        : urlSort;
    if (isFallbackPageData && (hasLiveSavedSnapshot || articles.length > 0)) {
      const fallbackSort = data.sort
        ? parseSavedArticleSort(data.sort)
        : urlSort;
      if (fallbackSort !== urlSort) {
        return;
      }
    }
    const viewKey = `${incomingUnread}:${incomingSort}`;
    const viewChanged = lastViewKey !== '' && viewKey !== lastViewKey;
    if (
      isFallbackPageData &&
      shouldIgnoreStaleOfflineFallback({
        isFallback: true,
        viewChanged,
        hasLiveSnapshot: hasLiveSavedSnapshot,
        recoveredCount: articles.length,
      })
    ) {
      return;
    }
    lastViewKey = viewKey;
    activeUnreadOnly = incomingUnread;
    activeSort = incomingSort;
    if (loadedArticles === lastLoadedArticles && !viewChanged) return;
    lastLoadedArticles = loadedArticles;
    if (!isFallbackPageData) {
      privateDataCleared = false;
      if (
        viewChanged ||
        data.snapshotAt !== savedSnapshotAt ||
        data.snapshotRevision !== savedSnapshotRevision
      ) {
        savedSnapshotAt = data.snapshotAt;
        savedSnapshotRevision = data.snapshotRevision;
        snapshotCountDelta = 0;
        reconciledRemovedIds.clear();
        initialReconcileDone = false;
      }
      activePage = data.page;
      activeTotalPages = data.totalPages;
      activeInitialHasMore = data.initialHasMore;
      activeNextCursor = data.nextCursor;
      activeServerStateAt = data.serverStateAt;
      liveServerSnapshot = loadedArticles;
      baseSavedCount = data.totalArticles ?? loadedArticles.length;
      const serverIds = new Set(
        loadedArticles.map((item: OfflineArticle) => item.id),
      );
      const current = untrack(() => articles);
      const existingLocal =
        data.page === 1
          ? current.filter(
              (item) =>
                item.local_only &&
                !serverIds.has(item.id) &&
                (!incomingUnread || !item.read),
            )
          : [];
      articles = [...loadedArticles, ...existingLocal];
      return;
    }
    savedSnapshotAt = null;
    savedSnapshotRevision = undefined;
    liveServerSnapshot = [];
    activePage = 1;
    activeTotalPages = 1;
    activeInitialHasMore = false;
    activeNextCursor = null;
    activeServerStateAt = undefined;
    snapshotCountDelta = 0;
    reconciledRemovedIds.clear();
    initialReconcileDone = false;
    baseSavedCount = 0;
    articles = [];
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    const handlePrivateDataCleared = () => {
      privateDataCleared = true;
      savedSnapshotAt = null;
      savedSnapshotRevision = undefined;
      liveServerSnapshot = [];
      activePage = 1;
      activeTotalPages = 1;
      activeInitialHasMore = false;
      activeNextCursor = null;
      activeServerStateAt = undefined;
      snapshotCountDelta = 0;
      reconciledRemovedIds.clear();
      initialReconcileDone = false;
      baseSavedCount = 0;
      lastLoadedArticles = null;
      articles = [];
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

  function applySnapshotCountDelta(delta: number): void {
    snapshotCountDelta += delta;
  }

  $effect(() => {
    if (
      typeof window === 'undefined' ||
      privateDataCleared ||
      !sessionId ||
      isFallbackData ||
      navigator.onLine === false ||
      !hasLiveSavedSnapshot ||
      !initialReconcileDone
    ) {
      return;
    }
    const isFullSinglePage =
      !currentUnreadOnly &&
      currentSort === 'newest' &&
      activePage === 1 &&
      !activeInitialHasMore &&
      activeTotalPages <= 1;
    if (isFullSinglePage) return;

    const scope = shellFeedState?.getUserId() || userId;
    const batch = articles
      .filter((item) => !item.local_only)
      .slice(0, DEFAULT_OFFLINE_LIMITS.savedArticles);
    if (batch.length > 0) {
      void cacheArticles(scope, batch).catch(() => undefined);
    }
  });

  $effect(() => {
    if (
      typeof window === 'undefined' ||
      privateDataCleared ||
      !sessionId ||
      isFallbackData ||
      !hasLiveSavedSnapshot ||
      savedSnapshotAt === null
    ) {
      return;
    }
    const scope = shellFeedState?.getUserId() || userId;
    const serverArticles = liveServerSnapshot;
    const snapshotAt = savedSnapshotAt;
    const snapshotRevision = savedSnapshotRevision;
    const serverStateAt = activeServerStateAt;
    const currentPage = activePage;
    const currentTotalPages = activeTotalPages;
    const currentHasMore = activeInitialHasMore;
    const currentTotalArticles = baseSavedCount;
    const unreadFiltered = currentUnreadOnly;
    const sortMode = currentSort;
    const isCanonicalAllNewest = !unreadFiltered && sortMode === 'newest';
    const isFullSinglePage =
      isCanonicalAllNewest &&
      currentPage === 1 &&
      !currentHasMore &&
      currentTotalPages <= 1;
    const serverArticleIds = new Set(serverArticles.map((item) => item.id));
    let cancelled = false;
    let reconcileRunId = 0;

    async function reconcileSavedView() {
      const runId = ++reconcileRunId;
      const current = untrack(() => articles);
      const currentNonLocal = current.filter((item) => !item.local_only);
      const currentNonLocalIds = new Set(
        currentNonLocal.map((item) => item.id),
      );
      const candidateServerArticles = [...currentNonLocal];
      for (const serverItem of serverArticles) {
        if (
          reconciledRemovedIds.has(serverItem.id) &&
          !currentNonLocalIds.has(serverItem.id)
        ) {
          candidateServerArticles.push(serverItem);
        }
      }

      const rawReconciled = await reconcileArticlesWithOfflineState(
        scope,
        candidateServerArticles,
        {
          savedOnly: true,
          unreadOnly: unreadFiltered,
          includeRetainedSaved: currentPage === 1 && !unreadFiltered,
          isFullSavedSnapshot: isFullSinglePage,
          snapshotAt,
          snapshotRevision,
        },
      );
      if (cancelled || privateDataCleared || runId !== reconcileRunId) return;
      if (untrack(() => articles) !== current) {
        return reconcileSavedView();
      }
      const reconciled = rawReconciled.filter(
        (item) => !(item.local_only && serverArticleIds.has(item.id)),
      );

      const keptNonLocalIds = new Set(
        reconciled.filter((item) => !item.local_only).map((item) => item.id),
      );
      let deltaAdjustment = 0;
      for (const candidate of candidateServerArticles) {
        if (!keptNonLocalIds.has(candidate.id)) {
          if (!reconciledRemovedIds.has(candidate.id)) {
            reconciledRemovedIds.add(candidate.id);
            deltaAdjustment -= 1;
          }
        } else if (reconciledRemovedIds.has(candidate.id)) {
          reconciledRemovedIds.delete(candidate.id);
          deltaAdjustment += 1;
        }
      }
      if (deltaAdjustment !== 0) {
        snapshotCountDelta += deltaAdjustment;
      }

      const unchanged =
        reconciled.length === current.length &&
        reconciled.every(
          (item, index) =>
            current[index]?.id === item.id &&
            Boolean(current[index]?.local_only) === Boolean(item.local_only) &&
            Boolean(current[index]?.read) === Boolean(item.read) &&
            Boolean(current[index]?.saved) === Boolean(item.saved) &&
            Boolean(current[index]?.hidden) === Boolean(item.hidden) &&
            Boolean(current[index]?.thumbs_up) === Boolean(item.thumbs_up) &&
            Boolean(current[index]?.thumbs_down) ===
              Boolean(item.thumbs_down) &&
            Boolean(current[index]?.boosted) === Boolean(item.boosted),
        );
      if (!unchanged) {
        articles = reconciled;
      }
    }

    const onOfflineArticlesChanged = () => {
      void reconcileSavedView().catch(() => {
        // Ignore IndexedDB errors when offline storage is unavailable.
      });
    };

    window.addEventListener(
      OFFLINE_ARTICLES_CHANGED_EVENT,
      onOfflineArticlesChanged,
    );

    void (async () => {
      try {
        if (navigator.onLine !== false) {
          if (currentPage === 1 && isCanonicalAllNewest) {
            if (hasInFlightOnlineSaves(scope)) {
              await reconcileSavedView();
              await waitForInFlightOnlineSaves(scope);
              if (cancelled || privateDataCleared) return;
            }
            await cacheSavedArticles(scope, serverArticles, {
              snapshotAt,
              snapshotRevision,
              serverStateAt,
              offlineFallback: isFallbackData,
              page: currentPage,
              totalPages: currentTotalPages,
              totalArticles: currentTotalArticles,
              hasMore: currentHasMore,
            });
          } else {
            if (serverArticles.length > 0 && !isFallbackData) {
              await cacheArticles(
                scope,
                serverArticles.map((article) => ({ ...article, saved: true })),
              );
            }
            if (
              typeof serverStateAt === 'number' &&
              Number.isFinite(serverStateAt)
            ) {
              const prevWatermark = await getServerStateWatermark(scope);
              if (
                prevWatermark !== null &&
                Math.floor(serverStateAt) < prevWatermark
              ) {
                await refreshOfflineArticleBodies(scope);
              } else {
                await advanceServerStateWatermark(scope, serverStateAt);
              }
            }
          }
        }
        await reconcileSavedView();
      } catch {
        // Ignore IndexedDB errors when offline storage is unavailable.
      } finally {
        if (!cancelled) {
          initialReconcileDone = true;
        }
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
</script>

<svelte:head>
  <title>Saved Articles · Feed Me Maybe</title>
</svelte:head>

<div class="mx-auto max-w-7xl">
  <StreamHeader
    title="Saved"
    subtitle={currentUnreadOnly
      ? `${savedCount} unread saved ${savedCount === 1 ? 'article' : 'articles'}`
      : `${savedCount} saved ${savedCount === 1 ? 'article' : 'articles'}`}
  >
    {#snippet actions()}
      <a href="/search?q=is%3Asaved" class="btn preset-tonal no-underline">
        Search saved
      </a>
    {/snippet}
  </StreamHeader>
  <FeedToolbar>
    <div class="feed-sort-tabs" role="group" aria-label="Filter saved articles">
      <button
        type="button"
        class="feed-sort-tab"
        class:feed-sort-tab-active={!currentUnreadOnly}
        aria-pressed={!currentUnreadOnly}
        onclick={() => setUnreadFilter(false)}
      >
        All
      </button>
      <button
        type="button"
        class="feed-sort-tab"
        class:feed-sort-tab-active={currentUnreadOnly}
        aria-pressed={currentUnreadOnly}
        onclick={() => setUnreadFilter(true)}
      >
        Unread
      </button>
    </div>
    {#snippet actions()}
      <ArticleSortPills
        sort={currentSort}
        defaultSort="newest"
        ariaLabel="Sort saved articles"
        replace
      />
    {/snippet}
  </FeedToolbar>
  {#key `${currentUnreadOnly}:${currentSort}`}
    <ArticleList
      bind:articles
      initialPage={hasLiveSavedSnapshot ? activePage : data.page}
      initialHasMore={hasLiveSavedSnapshot
        ? activeInitialHasMore
        : data.initialHasMore}
      initialNextCursor={hasLiveSavedSnapshot
        ? activeNextCursor
        : data.nextCursor}
      totalPages={hasLiveSavedSnapshot ? activeTotalPages : data.totalPages}
      hasLiveSnapshot={hasLiveSavedSnapshot}
      isOfflineFallback={isFallbackPageData && !hasLiveSavedSnapshot}
      showInfiniteScroll={true}
      onSnapshotCountDelta={applySnapshotCountDelta}
      {loadMoreSearchParams}
      savedOnly
      unreadOnly={currentUnreadOnly}
      matchesArticleFilter={currentUnreadOnly
        ? (item) => Boolean(item.saved) && !item.read
        : undefined}
      emptyTitle={currentUnreadOnly
        ? 'No unread saved articles'
        : 'No saved articles'}
      emptyMessage={currentUnreadOnly
        ? 'All saved bookmarks have been read.'
        : 'Save an article to read it later.'}
      emptyCtaHref={null}
    />
  {/key}
</div>
