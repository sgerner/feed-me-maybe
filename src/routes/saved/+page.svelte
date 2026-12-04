<script lang="ts">
  import { page } from '$app/state';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import {
    cacheArticles,
    cacheSavedArticles,
    getCachedArticles,
    getProtectedOnlineSaveIds,
    hasInFlightOnlineSaves,
    waitForInFlightOnlineSaves,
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
      nextCursor?: string | null;
      snapshotAt: number;
      snapshotRevision?: number;
    };
  }>();
  let articles = $state<OfflineArticle[]>([]);
  let snapshotCountDelta = $state(0);
  let mergedProtectedCount = $state(0);
  let baseSavedCount = $state(0);
  let savedSnapshotAt = $state<number | null>(null);
  let savedSnapshotRevision = $state<number | undefined>(undefined);

  const savedCount = $derived(
    data.snapshotAt === 0
      ? articles.length
      : Math.max(
          0,
          (savedSnapshotAt === null
            ? (data.totalArticles ?? data.articles.length)
            : baseSavedCount) +
            mergedProtectedCount +
            snapshotCountDelta,
        ),
  );

  const loadMoreSearchParams = $derived.by(() => {
    const params: Record<string, string> = {
      saved: '1',
    };
    if (data.snapshotAt > 0) {
      params.snapshotAt = String(data.snapshotAt);
      if (data.snapshotRevision !== undefined) {
        params.snapshotRevision = String(data.snapshotRevision);
      }
    }
    return params;
  });

  // Count refreshes can replace page data while reusing the loaded articles.
  const loadedArticles = $derived(data.articles);
  let lastLoadedArticles: OfflineArticle[] | null = null;

  async function mergeProtectedBookmarks(
    scope: string,
    snapshotMeta: { snapshotRevision?: number; snapshotAt?: number },
  ): Promise<void> {
    const protectedIds = getProtectedOnlineSaveIds(scope, snapshotMeta);
    if (protectedIds.size === 0) return;
    const cachedSaved = await getCachedArticles(scope, { savedOnly: true });
    const existingIds = new Set(articles.map((item) => item.id));
    const missing = cachedSaved.filter(
      (item) => protectedIds.has(item.id) && !existingIds.has(item.id),
    );
    if (missing.length > 0) {
      mergedProtectedCount += missing.length;
      articles = [...missing, ...articles];
    }
  }

  $effect(() => {
    if (loadedArticles === lastLoadedArticles) return;
    lastLoadedArticles = loadedArticles;
    if (
      data.snapshotAt !== savedSnapshotAt ||
      data.snapshotRevision !== savedSnapshotRevision
    ) {
      savedSnapshotAt = data.snapshotAt;
      savedSnapshotRevision = data.snapshotRevision;
      snapshotCountDelta = 0;
    }
    mergedProtectedCount = 0;
    baseSavedCount = data.totalArticles ?? loadedArticles.length;
    articles = loadedArticles;
    if (
      data.snapshotAt > 0 &&
      (data.page ?? 1) === 1 &&
      page.data.sessionId &&
      page.data.sessionId !== 'offline' &&
      navigator.onLine !== false
    ) {
      const scope = String(page.data.userId || 'admin');
      void mergeProtectedBookmarks(scope, {
        snapshotRevision: data.snapshotRevision,
        snapshotAt: data.snapshotAt,
      }).catch(() => undefined);
    }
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
    const scope = String(page.data.userId || 'admin');
    const snapshotArticles = data.articles;
    const snapshotAt = data.snapshotAt;
    const snapshotRevision = data.snapshotRevision;
    const snapshotMeta = { snapshotRevision, snapshotAt };
    const onFirstPage = (data.page ?? 1) === 1;
    const isFullSinglePage =
      onFirstPage && !data.initialHasMore && data.totalPages <= 1;
    let disposed = false;

    if (isFullSinglePage) {
      if (hasInFlightOnlineSaves(scope)) {
        void (async () => {
          await mergeProtectedBookmarks(scope, snapshotMeta);
          await waitForInFlightOnlineSaves(scope);
          if (disposed) return;
          await mergeProtectedBookmarks(scope, snapshotMeta);
          if (disposed) return;
          await cacheSavedArticles(scope, snapshotArticles, snapshotMeta);
        })().catch(() => undefined);
        return () => {
          disposed = true;
        };
      }

      void (async () => {
        await cacheSavedArticles(scope, snapshotArticles, snapshotMeta);
        if (disposed) return;
        await mergeProtectedBookmarks(scope, snapshotMeta);
      })().catch(() => undefined);

      return () => {
        disposed = true;
      };
    }

    const batch = (articles.length > 0 ? articles : snapshotArticles).slice(
      0,
      DEFAULT_OFFLINE_LIMITS.savedArticles,
    );
    if (hasInFlightOnlineSaves(scope)) {
      void (async () => {
        if (onFirstPage) {
          await mergeProtectedBookmarks(scope, snapshotMeta);
        }
        await waitForInFlightOnlineSaves(scope);
        if (disposed) return;
        if (onFirstPage) {
          await mergeProtectedBookmarks(scope, snapshotMeta);
        }
        if (disposed) return;
        if (batch.length > 0) {
          await cacheArticles(scope, batch);
        }
      })().catch(() => undefined);
      return () => {
        disposed = true;
      };
    }

    void (async () => {
      if (batch.length > 0) {
        await cacheArticles(scope, batch);
      }
      if (disposed || !onFirstPage) return;
      await mergeProtectedBookmarks(scope, snapshotMeta);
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
    subtitle={`${savedCount} saved ${savedCount === 1 ? 'article' : 'articles'}`}
  />
  <ArticleList
    bind:articles
    initialPage={data.page}
    initialHasMore={data.initialHasMore}
    initialNextCursor={data.nextCursor}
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
