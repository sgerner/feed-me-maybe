<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { page as pageStore } from '$app/state';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import {
    cacheHistoryArticles,
    getCachedHistoryArticles,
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
      snapshotAt: number;
    };
  } = $props();

  let articles = $state<HistoryArticle[]>(untrack(() => data.articles));
  let baseHistoryCount = $state(untrack(() => data.totalArticles));
  let snapshotCountDelta = $state(0);
  let historySnapshotAt = $state(untrack(() => data.snapshotAt));
  let lastLoadedArticles: HistoryArticle[] | null = untrack(
    () => data.articles,
  );

  const historyCount = $derived(
    Math.max(
      articles.length,
      Math.max(0, baseHistoryCount + snapshotCountDelta),
    ),
  );

  const loadMoreSearchParams = $derived.by(() => {
    const params: Record<string, string> = {
      history: '1',
    };
    if (data.snapshotAt > 0) {
      params.snapshotAt = String(data.snapshotAt);
    }
    return params;
  });

  const loadedArticles = $derived(data.articles);

  $effect(() => {
    if (loadedArticles === lastLoadedArticles) return;
    lastLoadedArticles = loadedArticles;
    if (data.snapshotAt !== historySnapshotAt) {
      historySnapshotAt = data.snapshotAt;
      snapshotCountDelta = 0;
    }
    baseHistoryCount = data.totalArticles;
    articles = loadedArticles;
  });

  $effect(() => {
    if (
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

  onMount(() => {
    const isOfflineShell =
      navigator.onLine !== false
        ? pageStore.data.sessionId === 'offline' || data.snapshotAt === 0
        : true;
    if (!isOfflineShell || articles.length > 0) return;

    void getCachedHistoryArticles(String(pageStore.data.userId || 'admin'))
      .then((cached) => {
        if (articles.length === 0 && cached.length > 0) {
          articles = cached;
          baseHistoryCount = cached.length;
        }
      })
      .catch(() => undefined);
  });
</script>

<svelte:head>
  <title>History · Feed Me Maybe</title>
  <meta
    name="description"
    content="Recently read stories ordered from newest read time to oldest."
  />
</svelte:head>

<div class="mx-auto max-w-7xl">
  <div
    class="mb-3 flex flex-col gap-2 md:mb-6 md:flex-row md:items-end md:justify-between"
  >
    <div>
      <p class="eyebrow text-primary-300">Reading history</p>
      <h1 class="section-title">History</h1>
      <p class="section-subtitle">
        {historyCount} read {historyCount === 1 ? 'story' : 'stories'}.
      </p>
    </div>
    <div class="flex flex-wrap items-center gap-2">
      <a href="/search?q=is%3Aread" class="btn preset-tonal no-underline"
        >Search read</a
      >
    </div>
  </div>

  <ArticleList
    bind:articles
    totalPages={data.totalPages}
    historyOnly
    onSnapshotCountDelta={applySnapshotCountDelta}
    {loadMoreSearchParams}
    emptyTitle="No reading history yet"
    emptyMessage="Stories you open or mark as read appear here from newest to oldest."
    emptyCtaHref={null}
  />
</div>
