<script lang="ts">
  import { page } from '$app/state';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import {
    cacheSavedArticles,
    hasSyntheticOfflineFallback,
    type OfflineArticle,
  } from '#lib/offline/index.ts';

  let { data } = $props<{
    data: {
      articles: OfflineArticle[];
      snapshotAt?: number;
      offlineFallback?: boolean;
    };
  }>();
  let articles = $state<OfflineArticle[]>([]);
  const isFallbackData = $derived(hasSyntheticOfflineFallback(data, page.data));

  // Count refreshes can replace page data while reusing the loaded articles.
  const loadedArticles = $derived(data.articles);
  let lastLoadedArticles: OfflineArticle[] | null = null;
  let wasFallbackData = false;

  $effect(() => {
    const enteredFallback = isFallbackData && !wasFallbackData;
    wasFallbackData = isFallbackData;
    if (loadedArticles !== lastLoadedArticles) {
      lastLoadedArticles = loadedArticles;
      if (!isFallbackData) {
        articles = loadedArticles;
      } else if (enteredFallback) {
        articles = [];
      }
    }
  });

  $effect(() => {
    if (
      page.data.sessionId &&
      navigator.onLine !== false &&
      !isFallbackData &&
      typeof data.snapshotAt === 'number' &&
      data.snapshotAt > 0
    ) {
      void cacheSavedArticles(
        String(page.data.userId || 'admin'),
        data.articles,
        {
          snapshotAt: data.snapshotAt,
          offlineFallback: isFallbackData,
        },
      ).catch(() => undefined);
    }
  });
</script>

<svelte:head>
  <title>Saved Articles · Feed Me Maybe</title>
</svelte:head>

<div class="mx-auto max-w-7xl">
  <StreamHeader
    title="Saved"
    subtitle={`${articles.length} saved ${articles.length === 1 ? 'article' : 'articles'}`}
  />
  <ArticleList
    bind:articles
    totalPages={1}
    showInfiniteScroll={false}
    savedOnly
    emptyTitle="No saved articles"
    emptyMessage="Save an article to read it later."
    emptyCtaHref={null}
  />
</div>
