<script lang="ts">
  import { getContext } from 'svelte';
  import { page } from '$app/state';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import {
    cacheArticles,
    cacheSavedArticles,
    getCachedArticles,
    type OfflineArticle,
  } from '#lib/offline/index.ts';
  import { DEFAULT_OFFLINE_LIMITS } from '#lib/offline/types.ts';
  import {
    SHELL_FEED_STATE_CONTEXT_KEY,
    type ShellFeedStateContext,
  } from '#lib/utils/sidebar-state.ts';

  let { data } = $props<{
    data: {
      articles: OfflineArticle[];
      page: number;
      totalPages: number;
      totalArticles: number;
      initialHasMore: boolean;
      snapshotAt: number;
    };
  }>();
  const shellFeedState = getContext<ShellFeedStateContext | undefined>(
    SHELL_FEED_STATE_CONTEXT_KEY,
  );
  let articles = $state<OfflineArticle[]>([]);
  let snapshotCountDelta = $state(0);
  let baseSavedCount = $state(0);
  let savedSnapshotAt = $state<number | null>(null);

  const savedCount = $derived(
    data.snapshotAt === 0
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

  $effect(() => {
    if (loadedArticles === lastLoadedArticles) return;
    lastLoadedArticles = loadedArticles;
    if (data.snapshotAt !== savedSnapshotAt) {
      savedSnapshotAt = data.snapshotAt;
      snapshotCountDelta = 0;
    }
    baseSavedCount = data.totalArticles ?? loadedArticles.length;
    articles = loadedArticles;
  });

  function applySnapshotCountDelta(delta: number): void {
    snapshotCountDelta += delta;
  }

  $effect(() => {
    if (
      typeof navigator === 'undefined' ||
      navigator.onLine !== false ||
      loadedArticles.length > 0
    ) {
      return;
    }
    const scope =
      shellFeedState?.getUserId() || String(page.data.userId || 'admin');
    let cancelled = false;
    void getCachedArticles(scope, { savedOnly: true })
      .then((cached) => {
        if (cancelled || loadedArticles.length > 0) return;
        articles = cached;
        baseSavedCount = cached.length;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    if (
      !page.data.sessionId ||
      page.data.sessionId === 'offline' ||
      navigator.onLine === false ||
      data.snapshotAt === 0
    ) {
      return;
    }
    const scope =
      shellFeedState?.getUserId() || String(page.data.userId || 'admin');
    const isFullSinglePage =
      data.page === 1 && !data.initialHasMore && data.totalPages <= 1;
    if (isFullSinglePage) {
      void cacheSavedArticles(scope, data.articles).catch(() => undefined);
      return;
    }
    const batch = (articles.length > 0 ? articles : data.articles).slice(
      0,
      DEFAULT_OFFLINE_LIMITS.savedArticles,
    );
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
