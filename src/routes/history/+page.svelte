<script lang="ts">
  import { getContext, untrack } from 'svelte';
  import { page as pageStore } from '$app/state';
  import { SvelteSet } from 'svelte/reactivity';
  import {
    createOfflineStreamReconciler,
    subscribePrivateDataCleared,
  } from '#lib/client/stream-offline-state.ts';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import {
    cacheHistoryArticles,
    getCachedHistoryArticles,
    hasSyntheticOfflineFallback,
    OFFLINE_ARTICLES_CHANGED_EVENT,
    reconcileArticlesWithOfflineState,
    shouldIgnoreStaleOfflineFallback,
    type OfflineArticle,
  } from '#lib/offline/index.ts';
  import {
    SHELL_FEED_STATE_CONTEXT_KEY,
    type ShellFeedStateContext,
  } from '#lib/utils/sidebar-state.ts';

  type HistoryArticle = OfflineArticle & {
    read_at?: number | null;
    hide_on_open?: boolean | null;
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
  let lastLoadedArticles: HistoryArticle[] | null = null;
  let didInitialFallbackPass = false;
  let historyHydrationSeq = 0;
  const reconciledRemovedIds = new SvelteSet<string>();

  const isFallbackPageData = $derived(hasSyntheticOfflineFallback(data));
  const isFallbackData = $derived(
    hasSyntheticOfflineFallback(data, pageStore.data),
  );
  const sessionId = $derived(pageStore.data.sessionId);
  const userId = $derived(String(pageStore.data.userId || 'admin'));
  const hasLiveHistorySnapshot = $derived(historySnapshotAt > 0);
  const offlineScope = $derived(shellFeedState?.getUserId() || userId);

  const historyCount = $derived(
    (isFallbackPageData || isFallbackData) && !hasLiveHistorySnapshot
      ? articles.length
      : Math.max(
          articles.length,
          Math.max(0, baseHistoryCount + snapshotCountDelta),
        ),
  );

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
    return params;
  });

  const loadedArticles = $derived(data.articles);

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
        articles = cached;
        baseHistoryCount = cached.length;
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
    if (loadedArticles === lastLoadedArticles) return;
    lastLoadedArticles = loadedArticles;
    if (!isFallbackData) {
      privateDataCleared = false;
      historyHydrationSeq += 1;
      didInitialFallbackPass = false;
      const nextRevision = data.snapshotRevision;
      if (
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
        viewChanged: false,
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
    if (didInitialFallbackPass && !privateDataCleared) {
      rehydrateCachedHistory(offlineScope);
    }
    didInitialFallbackPass = true;
  });

  $effect(() =>
    subscribePrivateDataCleared(() => {
      privateDataCleared = true;
      historyHydrationSeq += 1;
      didInitialFallbackPass = false;
      resetSnapshotState({ clearLastLoaded: true });
    }),
  );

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
</script>

<svelte:head>
  <title>History · Feed Me Maybe</title>
  <meta
    name="description"
    content="Recently read stories ordered from newest read time to oldest."
  />
</svelte:head>

<div class="mx-auto max-w-7xl">
  <StreamHeader
    eyebrow="Reading history"
    title="History"
    subtitle={`${historyCount} read ${historyCount === 1 ? 'story' : 'stories'}.`}
  >
    {#snippet actions()}
      <a href="/search?q=is%3Aread" class="btn preset-tonal no-underline">
        Search read
      </a>
    {/snippet}
  </StreamHeader>

  <ArticleList
    bind:articles
    initialPage={activePage}
    initialHasMore={activeInitialHasMore}
    initialNextCursor={activeNextCursor}
    totalPages={activeTotalPages}
    historyOnly
    hasLiveSnapshot={hasLiveHistorySnapshot}
    isOfflineFallback={isFallbackData && !hasLiveHistorySnapshot}
    onSnapshotCountDelta={applySnapshotCountDelta}
    {loadMoreSearchParams}
    emptyTitle="No reading history yet"
    emptyMessage="Stories you open or mark as read appear here from newest to oldest."
    emptyCtaHref={null}
  />
</div>
