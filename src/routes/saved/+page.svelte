<script lang="ts">
  import { page } from '$app/state';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import {
    cacheSavedArticles,
    getCachedArticles,
    getProtectedOnlineSaveIds,
    hasInFlightOnlineSaves,
    waitForInFlightOnlineSaves,
    type OfflineArticle,
  } from '#lib/offline/index.ts';

  let {
    data,
  }: {
    data: { articles: OfflineArticle[]; snapshotAt?: number };
  } = $props();
  let articles = $state<OfflineArticle[]>([]);

  // Count refreshes can replace page data while reusing the loaded articles.
  const loadedArticles = $derived(data.articles);
  let lastLoadedArticles: OfflineArticle[] | null = null;

  async function mergeProtectedBookmarks(
    scope: string,
    snapshotAt?: number,
  ): Promise<void> {
    const protectedIds = getProtectedOnlineSaveIds(scope, snapshotAt);
    if (protectedIds.size === 0) return;
    const cachedSaved = await getCachedArticles(scope, { savedOnly: true });
    const existingIds = new Set(articles.map((item) => item.id));
    const missing = cachedSaved.filter(
      (item) => protectedIds.has(item.id) && !existingIds.has(item.id),
    );
    if (missing.length > 0) {
      articles = [...missing, ...articles];
    }
  }

  $effect(() => {
    if (loadedArticles !== lastLoadedArticles) {
      lastLoadedArticles = loadedArticles;
      articles = loadedArticles;
      const scope = String(page.data.userId || 'admin');
      void mergeProtectedBookmarks(scope, data.snapshotAt).catch(
        () => undefined,
      );
    }
  });

  $effect(() => {
    if (!page.data.sessionId || navigator.onLine === false) return;
    const scope = String(page.data.userId || 'admin');
    const snapshotArticles = data.articles;
    const snapshotAt = data.snapshotAt;
    let disposed = false;

    if (hasInFlightOnlineSaves(scope)) {
      void (async () => {
        await mergeProtectedBookmarks(scope, snapshotAt);
        await waitForInFlightOnlineSaves(scope);
        if (disposed) return;
        await mergeProtectedBookmarks(scope, snapshotAt);
        if (disposed) return;
        await cacheSavedArticles(scope, snapshotArticles, { snapshotAt });
      })().catch(() => undefined);
      return () => {
        disposed = true;
      };
    }

    void (async () => {
      await cacheSavedArticles(scope, snapshotArticles, { snapshotAt });
      if (disposed) return;
      await mergeProtectedBookmarks(scope, snapshotAt);
    })().catch(() => undefined);

    return () => {
      disposed = true;
    };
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
