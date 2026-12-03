<script lang="ts">
  import { untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { page } from '$app/state';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import {
    advanceServerStateWatermark,
    cacheArticles,
    cacheSavedArticles,
    getServerStateWatermark,
    hasSyntheticOfflineFallback,
    OFFLINE_ARTICLES_CHANGED_EVENT,
    OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
    reconcileArticlesWithOfflineState,
    refreshOfflineArticleBodies,
    shouldIgnoreStaleOfflineFallback,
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
      offlineFallback?: boolean;
    };
  }>();
  let articles = $state<OfflineArticle[]>([]);
  let snapshotCountDelta = $state(0);
  let baseSavedCount = $state(0);
  let savedSnapshotAt = $state<number | null>(null);
  let initialReconcileDone = $state(false);
  const reconciledRemovedIds = new SvelteSet<string>();

  const isSyntheticFallback = $derived(
    hasSyntheticOfflineFallback(page.data, data),
  );
  const hasLiveSnapshot = $derived(
    savedSnapshotAt !== null && savedSnapshotAt > 0,
  );
  const ignoreStaleFallback = $derived(
    shouldIgnoreStaleOfflineFallback(isSyntheticFallback, hasLiveSnapshot),
  );

  const localOnlySavedCount = $derived(
    articles.filter((item) => item.local_only).length,
  );

  const savedCount = $derived(
    isSyntheticFallback && !ignoreStaleFallback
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
    const effectiveSnapshotAt =
      ignoreStaleFallback && savedSnapshotAt
        ? savedSnapshotAt
        : data.snapshotAt;
    if (effectiveSnapshotAt > 0) {
      params.snapshotAt = String(effectiveSnapshotAt);
    }
    return params;
  });

  // Count refreshes can replace page data while reusing the loaded articles.
  const loadedArticles = $derived(data.articles);
  let lastLoadedArticles: OfflineArticle[] | null = null;

  $effect(() => {
    if (loadedArticles === lastLoadedArticles) return;
    if (
      shouldIgnoreStaleOfflineFallback(
        hasSyntheticOfflineFallback(page.data, data),
        untrack(() => savedSnapshotAt !== null && savedSnapshotAt > 0),
      )
    ) {
      lastLoadedArticles = loadedArticles;
      return;
    }
    lastLoadedArticles = loadedArticles;
    if (data.snapshotAt !== savedSnapshotAt) {
      savedSnapshotAt = data.snapshotAt;
      snapshotCountDelta = 0;
      reconciledRemovedIds.clear();
      initialReconcileDone = false;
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
      isSyntheticFallback ||
      navigator.onLine === false ||
      !initialReconcileDone
    ) {
      return;
    }
    const isFullSinglePage =
      data.page === 1 && !data.initialHasMore && data.totalPages <= 1;
    if (isFullSinglePage) return;

    const scope = String(page.data.userId || 'admin');
    const batch = articles
      .filter((item) => !item.local_only)
      .slice(0, DEFAULT_OFFLINE_LIMITS.savedArticles);
    if (batch.length > 0) {
      void cacheArticles(scope, batch).catch(() => undefined);
    }
  });

  $effect(() => {
    if (!page.data.sessionId || isSyntheticFallback) {
      return;
    }
    const scope = String(page.data.userId || 'admin');
    const serverArticles: OfflineArticle[] = data.articles;
    const snapshotAt = data.snapshotAt;
    const serverStateAt = data.serverStateAt;
    const currentPage = data.page;
    const isFullSinglePage =
      currentPage === 1 && !data.initialHasMore && data.totalPages <= 1;
    let cancelled = false;

    async function reconcileSavedView() {
      const current = untrack(() => articles);
      const currentNonLocal =
        current.length > 0
          ? current.filter((item) => !item.local_only)
          : serverArticles;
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
          savedOnly: true,
          includeRetainedSaved: currentPage === 1,
          isFullSavedSnapshot: isFullSinglePage,
          snapshotAt,
        },
      );
      if (cancelled) return;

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
            Boolean(current[index]?.thumbs_down) === Boolean(item.thumbs_down),
        );
      if (!unchanged) {
        articles = reconciled;
      }
    }

    const onOfflineArticlesChanged = () => {
      void reconcileSavedView().catch(() => {
        // Ignore IndexedDB errors when offline storage is unavailable.
      });
    };

    const onPrivateDataCleared = () => {
      articles = articles.filter((item) => !item.local_only);
    };

    window.addEventListener(
      OFFLINE_ARTICLES_CHANGED_EVENT,
      onOfflineArticlesChanged,
    );
    window.addEventListener(
      OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
      onPrivateDataCleared,
    );

    void (async () => {
      try {
        if (navigator.onLine !== false) {
          if (isFullSinglePage) {
            await cacheSavedArticles(scope, serverArticles, {
              snapshotAt,
              serverStateAt,
            });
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
            } else {
              await advanceServerStateWatermark(scope, serverStateAt);
            }
          }
        }
        await reconcileSavedView();
      } catch {
        // Ignore IndexedDB errors when offline storage is unavailable.
      } finally {
        if (!cancelled) {
          initialReconcileDone = true;
        }
      }
    })();

    return () => {
      cancelled = true;
      window.removeEventListener(
        OFFLINE_ARTICLES_CHANGED_EVENT,
        onOfflineArticlesChanged,
      );
      window.removeEventListener(
        OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
        onPrivateDataCleared,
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
