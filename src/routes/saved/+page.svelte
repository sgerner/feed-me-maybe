<script lang="ts">
  import { untrack } from 'svelte';
  import { page } from '$app/state';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import {
    cacheArticles,
    cacheSavedArticles,
    getCachedSavedArticles,
    getServerStateWatermark,
    refreshOfflineArticleBodies,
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
      serverStateAt?: number | null;
    };
  }>();
  let articles = $state<OfflineArticle[]>([]);
  let snapshotCountDelta = $state(0);
  let baseSavedCount = $state(0);
  let savedSnapshotAt = $state<number | null>(null);

  const localOnlySavedCount = $derived(
    articles.filter((item) => item.local_only).length,
  );

  const savedCount = $derived(
    data.snapshotAt === 0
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
    const serverIds = new Set(
      loadedArticles.map((item: OfflineArticle) => item.id),
    );
    const current = untrack(() => articles);
    const existingLocal =
      data.page === 1
        ? current.filter((item) => item.local_only && !serverIds.has(item.id))
        : [];
    articles = [...loadedArticles, ...existingLocal];
  });

  function applySnapshotCountDelta(delta: number): void {
    snapshotCountDelta += delta;
  }

  $effect(() => {
    if (
      !page.data.sessionId ||
      page.data.sessionId === 'offline' ||
      navigator.onLine === false ||
      data.snapshotAt === 0
    ) {
      return;
    }
    const isFullSinglePage =
      data.page === 1 && !data.initialHasMore && data.totalPages <= 1;
    if (isFullSinglePage) return;

    const scope = String(page.data.userId || 'admin');
    const source: OfflineArticle[] =
      articles.length > 0 ? articles : data.articles;
    const batch = source
      .filter((item) => !item.local_only)
      .slice(0, DEFAULT_OFFLINE_LIMITS.savedArticles);
    if (batch.length > 0) {
      void cacheArticles(scope, batch).catch(() => undefined);
    }
  });

  $effect(() => {
    if (
      !page.data.sessionId ||
      page.data.sessionId === 'offline' ||
      data.snapshotAt === 0
    ) {
      return;
    }
    const scope = String(page.data.userId || 'admin');
    const serverArticles = data.articles;
    const serverStateAt = data.serverStateAt;
    const currentPage = data.page;
    const isFullSinglePage =
      currentPage === 1 && !data.initialHasMore && data.totalPages <= 1;
    let cancelled = false;

    async function mergeRetainedLocalBookmarks() {
      if (currentPage !== 1) return;
      const cachedSaved = await getCachedSavedArticles(scope);
      if (cancelled) return;
      const serverIds = new Set(
        serverArticles.map((item: OfflineArticle) => item.id),
      );
      const retainedLocal = cachedSaved
        .filter((item) =>
          isFullSinglePage
            ? !serverIds.has(item.id)
            : item.local_only === true && !serverIds.has(item.id),
        )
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
          if (isFullSinglePage) {
            await cacheSavedArticles(
              scope,
              serverArticles,
              {},
              { serverStateAt },
            );
          } else if (
            typeof serverStateAt === 'number' &&
            Number.isFinite(serverStateAt)
          ) {
            const prevWatermark = await getServerStateWatermark(scope);
            if (
              prevWatermark !== null &&
              Math.floor(serverStateAt) < prevWatermark
            ) {
              await refreshOfflineArticleBodies(scope);
            }
          }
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
