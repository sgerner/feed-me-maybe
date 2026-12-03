<script lang="ts">
  import { page } from '$app/state';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import {
    cacheArticles,
    cacheSavedArticles,
    hasSyntheticOfflineFallback,
    type OfflineArticle,
  } from '#lib/offline/index.ts';
  import { DEFAULT_OFFLINE_LIMITS } from '#lib/offline/types.ts';

  let { data } = $props<{
    data: {
      articles: OfflineArticle[];
      page: number;
      totalPages: number;
      totalArticles: number;
      initialHasMore: boolean;
      snapshotAt: number;
      offlineFallback?: boolean;
    };
  }>();
  let articles = $state<OfflineArticle[]>([]);
  let snapshotCountDelta = $state(0);
  let baseSavedCount = $state(0);
  let savedSnapshotAt = $state<number | null>(null);
  let lastReconciledSnapshotKey: string | null = null;

  const isFallbackPageData = $derived(hasSyntheticOfflineFallback(data));
  const isFallbackData = $derived(hasSyntheticOfflineFallback(data, page.data));

  const savedCount = $derived(
    isFallbackPageData
      ? articles.length
      : Math.max(
          0,
          (savedSnapshotAt === null
            ? (data.totalArticles ?? data.articles.length)
            : baseSavedCount) + snapshotCountDelta,
        ),
  );

  const loadMoreSearchParams = $derived.by(() => {
    const params: Record<string, string> = {
      saved: '1',
    };
    if (data.snapshotAt > 0) {
      params.snapshotAt = String(data.snapshotAt);
    }
    return params;
  });

  // Count refreshes can replace page data while reusing the loaded articles.
  const loadedArticles = $derived(data.articles);
  let lastLoadedArticles: OfflineArticle[] | null = null;
  let wasFallbackData = false;

  $effect(() => {
    const enteredFallback = isFallbackPageData && !wasFallbackData;
    wasFallbackData = isFallbackPageData;
    if (loadedArticles === lastLoadedArticles) return;
    lastLoadedArticles = loadedArticles;
    if (!isFallbackPageData) {
      if (data.snapshotAt !== savedSnapshotAt) {
        savedSnapshotAt = data.snapshotAt;
        snapshotCountDelta = 0;
      }
      baseSavedCount = data.totalArticles ?? loadedArticles.length;
      articles = loadedArticles;
    } else if (enteredFallback) {
      savedSnapshotAt = null;
      snapshotCountDelta = 0;
      baseSavedCount = 0;
      articles = [];
    }
  });

  function applySnapshotCountDelta(delta: number): void {
    snapshotCountDelta += delta;
  }

  $effect(() => {
    if (
      !page.data.sessionId ||
      navigator.onLine === false ||
      isFallbackData ||
      !(
        typeof data.snapshotAt === 'number' &&
        Number.isFinite(data.snapshotAt) &&
        data.snapshotAt > 0
      )
    ) {
      return;
    }
    const scope = String(page.data.userId || 'admin');
    const isFullSinglePage =
      data.page === 1 && !data.initialHasMore && data.totalPages <= 1;
    if (isFullSinglePage) {
      const snapshotKey = `${scope}:${data.snapshotAt}`;
      if (snapshotKey === lastReconciledSnapshotKey) return;
      lastReconciledSnapshotKey = snapshotKey;
      void cacheSavedArticles(scope, data.articles, {
        snapshotAt: data.snapshotAt,
        offlineFallback: isFallbackData,
      }).catch(() => {
        if (lastReconciledSnapshotKey === snapshotKey) {
          lastReconciledSnapshotKey = null;
        }
      });
      return;
    }
    const batch = articles.slice(0, DEFAULT_OFFLINE_LIMITS.savedArticles);
    if (batch.length > 0) {
      void cacheArticles(scope, batch).catch(() => undefined);
    }
  });
</script>

<svelte:head>
  <title>Saved Articles · Feed Me Maybe</title>
</svelte:head>

<div class="mx-auto max-w-7xl">
  <StreamHeader
    title="Saved"
    subtitle={`${savedCount} saved ${savedCount === 1 ? 'article' : 'articles'}`}
  />
  <ArticleList
    bind:articles
    initialPage={data.page}
    initialHasMore={data.initialHasMore}
    totalPages={data.totalPages}
    showInfiniteScroll={true}
    onSnapshotCountDelta={applySnapshotCountDelta}
    {loadMoreSearchParams}
    savedOnly
    emptyTitle="No saved articles"
    emptyMessage="Save an article to read it later."
    emptyCtaHref={null}
  />
</div>
