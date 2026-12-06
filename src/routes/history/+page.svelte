<script lang="ts">
  import { getContext, untrack } from 'svelte';
  import { page as pageStore } from '$app/state';
  import { SvelteSet } from 'svelte/reactivity';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import {
    cacheHistoryArticles,
    getCachedHistoryArticles,
    hasSyntheticOfflineFallback,
    OFFLINE_ARTICLES_CHANGED_EVENT,
    OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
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
    articles = [];
    if (didInitialFallbackPass && !privateDataCleared) {
      rehydrateCachedHistory(offlineScope);
    }
    didInitialFallbackPass = true;
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    const handlePrivateDataCleared = () => {
      privateDataCleared = true;
      historyHydrationSeq += 1;
      didInitialFallbackPass = false;
      historySnapshotAt = 0;
      historySnapshotRevision = undefined;
      liveServerSnapshot = [];
      baseHistoryCount = 0;
      snapshotCountDelta = 0;
      reconciledRemovedIds.clear();
      activePage = 1;
      activeTotalPages = 1;
      activeInitialHasMore = false;
      activeNextCursor = null;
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
    let reconcileRunId = 0;

    async function reconcileHistoryView() {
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

      const reconciled = await reconcileArticlesWithOfflineState(
        scope,
        candidateServerArticles,
        {
          visibility: 'history',
          snapshotAt,
          snapshotRevision,
        },
      );
      if (cancelled || privateDataCleared || runId !== reconcileRunId) return;
      if (untrack(() => articles) !== current) {
        return reconcileHistoryView();
      }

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
