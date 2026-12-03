<script lang="ts">
  import { untrack } from 'svelte';
  import { page } from '$app/state';
  import { SvelteSet } from 'svelte/reactivity';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import {
    cacheArticles,
    cacheSavedArticles,
    getProtectedSavedState,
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
  let protectedSavedDelta = $state(0);
  let baseSavedCount = $state(0);
  let savedSnapshotAt = $state<number | null>(null);
  let lastReconciledSnapshotKey: string | null = null;
  const hiddenByPendingUnsaveIds = new SvelteSet<string>();

  const isFallbackPageData = $derived(hasSyntheticOfflineFallback(data));
  const isFallbackData = $derived(hasSyntheticOfflineFallback(data, page.data));

  const savedCount = $derived(
    isFallbackPageData
      ? articles.length
      : Math.max(
          0,
          (savedSnapshotAt === null
            ? (data.totalArticles ?? data.articles.length)
            : baseSavedCount) +
            snapshotCountDelta +
            protectedSavedDelta,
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
  const loadedArticles = $derived<OfflineArticle[]>(data.articles);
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
        protectedSavedDelta = 0;
        hiddenByPendingUnsaveIds.clear();
      }
      baseSavedCount = data.totalArticles ?? loadedArticles.length;
      articles = loadedArticles;
    } else if (enteredFallback) {
      savedSnapshotAt = null;
      snapshotCountDelta = 0;
      protectedSavedDelta = 0;
      hiddenByPendingUnsaveIds.clear();
      baseSavedCount = 0;
      articles = [];
    }
  });

  function applySnapshotCountDelta(delta: number): void {
    snapshotCountDelta += delta;
  }

  $effect(() => {
    if (
      typeof window === 'undefined' ||
      !page.data.sessionId ||
      isFallbackPageData ||
      data.page !== 1
    ) {
      return;
    }
    const scope = String(page.data.userId || 'admin');
    const serverSnapshot = loadedArticles;
    let cancelled = false;
    let requestSeq = 0;

    const syncProtectedBookmarks = () => {
      const currentSeq = ++requestSeq;
      void getProtectedSavedState(scope)
        .then(
          ({ protectedSavedArticles: protectedArticles, pendingUnsaveIds }) => {
            if (cancelled || currentSeq !== requestSeq || isFallbackPageData) {
              return;
            }
            const serverIds = new Set(serverSnapshot.map((item) => item.id));
            const pendingUnsaves = new Set(pendingUnsaveIds);

            for (const id of [...hiddenByPendingUnsaveIds]) {
              if (!pendingUnsaves.has(id) || !serverIds.has(id)) {
                hiddenByPendingUnsaveIds.delete(id);
              }
            }

            const currentArticles = untrack(() => articles);
            for (const item of currentArticles) {
              if (serverIds.has(item.id) && pendingUnsaves.has(item.id)) {
                hiddenByPendingUnsaveIds.add(item.id);
              }
            }

            const missingProtected = protectedArticles
              .filter(
                (item) =>
                  !serverIds.has(item.id) && !pendingUnsaves.has(item.id),
              )
              .map((item) => ({
                ...item,
                saved: true,
                local_only: true,
              }));

            protectedSavedDelta =
              missingProtected.length - hiddenByPendingUnsaveIds.size;

            const missingIds = new Set(missingProtected.map((item) => item.id));
            const retained = currentArticles.filter((item) => {
              if (pendingUnsaves.has(item.id)) return false;
              if (item.local_only && !missingIds.has(item.id)) return false;
              return !missingIds.has(item.id);
            });

            const nextArticles = [...missingProtected, ...retained];
            const unchanged =
              nextArticles.length === currentArticles.length &&
              nextArticles.every(
                (item, index) =>
                  item.id === currentArticles[index]?.id &&
                  Boolean(item.local_only) ===
                    Boolean(currentArticles[index]?.local_only),
              );
            if (!unchanged) {
              articles = nextArticles;
            }
          },
        )
        .catch(() => undefined);
    };

    syncProtectedBookmarks();
    window.addEventListener(
      'feed-me-maybe:offline-articles-changed',
      syncProtectedBookmarks,
    );
    return () => {
      cancelled = true;
      window.removeEventListener(
        'feed-me-maybe:offline-articles-changed',
        syncProtectedBookmarks,
      );
    };
  });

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
    if (data.page === 1) {
      const snapshotKey = `${scope}:${data.snapshotAt}`;
      if (snapshotKey !== lastReconciledSnapshotKey) {
        lastReconciledSnapshotKey = snapshotKey;
        void cacheSavedArticles(scope, data.articles, {
          snapshotAt: data.snapshotAt,
          offlineFallback: isFallbackData,
          page: data.page,
          totalPages: data.totalPages,
          totalArticles: data.totalArticles,
          hasMore: data.initialHasMore,
        }).catch(() => {
          if (lastReconciledSnapshotKey === snapshotKey) {
            lastReconciledSnapshotKey = null;
          }
        });
      }
    }
    if (data.page > 1 || articles.length > data.articles.length) {
      const batch = articles
        .filter((item) => !item.local_only)
        .slice(0, DEFAULT_OFFLINE_LIMITS.savedArticles);
      if (batch.length > 0) {
        void cacheArticles(scope, batch).catch(() => undefined);
      }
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
