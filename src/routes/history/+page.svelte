<script lang="ts">
  import { untrack } from 'svelte';
  import { page as pageStore } from '$app/state';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import {
    cacheHistoryArticles,
    getCachedHistoryArticles,
    hasSyntheticOfflineFallback,
    OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
    shouldIgnoreStaleOfflineFallback,
    type OfflineArticle,
  } from '#lib/offline/index.ts';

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

  const initialIsFallback = untrack(() =>
    hasSyntheticOfflineFallback(data, pageStore.data),
  );

  let articles = $state<HistoryArticle[]>(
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

  const isFallbackPageData = $derived(hasSyntheticOfflineFallback(data));
  const isFallbackData = $derived(
    hasSyntheticOfflineFallback(data, pageStore.data),
  );
  const hasLiveHistorySnapshot = $derived(historySnapshotAt > 0);
  const offlineScope = $derived(String(pageStore.data.userId || 'admin'));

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
      }
      activePage = data.page ?? 1;
      activeTotalPages = data.totalPages;
      activeInitialHasMore = Boolean(data.initialHasMore);
      activeNextCursor = data.nextCursor ?? null;
      baseHistoryCount = data.totalArticles;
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
    snapshotCountDelta = 0;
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
      baseHistoryCount = 0;
      snapshotCountDelta = 0;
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
      !privateDataCleared &&
      !isFallbackData &&
      hasLiveHistorySnapshot &&
      pageStore.data.sessionId &&
      pageStore.data.sessionId !== 'offline' &&
      navigator.onLine !== false &&
      data.snapshotAt > 0 &&
      data.articles.length > 0
    ) {
      void cacheHistoryArticles(
        String(pageStore.data.userId || 'admin'),
        data.articles,
      ).catch(() => undefined);
    }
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
