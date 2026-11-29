<script lang="ts">
  import { untrack } from 'svelte';
  import { page } from '$app/state';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import {
    cacheSavedArticles,
    getCachedSavedArticles,
    type OfflineArticle,
  } from '#lib/offline/index.ts';

  let { data } = $props<{
    data: { articles: OfflineArticle[]; serverStateAt?: number | null };
  }>();
  let articles = $state<OfflineArticle[]>([]);

  // Count refreshes can replace page data while reusing the loaded articles.
  const loadedArticles = $derived(data.articles);
  let lastLoadedArticles: OfflineArticle[] | null = null;

  $effect(() => {
    if (loadedArticles !== lastLoadedArticles) {
      lastLoadedArticles = loadedArticles;
      const serverIds = new Set(
        loadedArticles.map((item: OfflineArticle) => item.id),
      );
      const current = untrack(() => articles);
      const existingLocal = current.filter(
        (item) => item.local_only && !serverIds.has(item.id),
      );
      articles = [...loadedArticles, ...existingLocal];
    }
  });

  $effect(() => {
    if (!page.data.sessionId) return;
    const scope = String(page.data.userId || 'admin');
    const serverArticles = data.articles;
    const serverStateAt = data.serverStateAt;
    let cancelled = false;

    async function mergeRetainedLocalBookmarks() {
      const cachedSaved = await getCachedSavedArticles(scope);
      if (cancelled) return;
      const serverIds = new Set(
        serverArticles.map((item: OfflineArticle) => item.id),
      );
      const retainedLocal = cachedSaved
        .filter((item) => !serverIds.has(item.id))
        .map((item) => ({ ...item, local_only: true }));
      const retainedIds = new Set(retainedLocal.map((item) => item.id));
      const current = untrack(() => articles);
      const base = current.filter(
        (item) => !item.local_only || retainedIds.has(item.id),
      );
      const baseIds = new Set(base.map((item) => item.id));
      const missingLocal = retainedLocal.filter(
        (item) => !baseIds.has(item.id),
      );
      if (missingLocal.length > 0 || base.length !== current.length) {
        articles = [...base, ...missingLocal];
      }
    }

    const onOfflineArticlesChanged = () => {
      void mergeRetainedLocalBookmarks().catch(() => {
        // Ignore IndexedDB errors when offline storage is unavailable.
      });
    };

    window.addEventListener(
      'feed-me-maybe:offline-articles-changed',
      onOfflineArticlesChanged,
    );

    void (async () => {
      try {
        if (navigator.onLine !== false) {
          await cacheSavedArticles(
            scope,
            serverArticles,
            {},
            { serverStateAt },
          );
        }
        await mergeRetainedLocalBookmarks();
      } catch {
        // Ignore IndexedDB errors when offline storage is unavailable.
      }
    })();

    return () => {
      cancelled = true;
      window.removeEventListener(
        'feed-me-maybe:offline-articles-changed',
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
