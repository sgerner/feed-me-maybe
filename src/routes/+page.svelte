<script lang="ts">
  import { untrack } from 'svelte';
  import { goto, refreshAll } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import PullToRefresh from '#lib/components/PullToRefresh.svelte';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import ArticleSortPills from '#lib/components/ArticleSortPills.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import FeedToolbar, {
    type FeedToolbarMarkAllReadConfig,
  } from '#lib/components/FeedToolbar.svelte';
  import {
    applyTriageActionToArticle,
    type ScopedMarkReadResponse,
  } from '#lib/client/triage.ts';
  import type { ArticleSort } from '#lib/constants/article-sort.ts';
  import {
    evaluateCategorySortSnapshot,
    resolveDefaultArticleSort,
    subscribePrivateDataCleared,
    syncFeedsAndRefresh,
  } from '#lib/client/stream-offline-state.ts';
  import { syncFeeds } from '#lib/feeds.ts';
  import {
    hasSyntheticOfflineFallback,
    shouldIgnoreStaleOfflineFallback,
  } from '#lib/offline/index.ts';
  import { buildTokensSettingsHref } from '#lib/syndication.ts';
  import {
    buildCategorySearchHref,
    buildCategoryStreamHref,
  } from '#lib/utils/sidebar-state.ts';

  type Article = {
    id: string;
    url: string;
    title: string;
    feed_open_mode?: string | null;
    feed_category?: string | null;
    read?: boolean | null;
    read_at?: number | null;
  };

  let {
    data: pageData,
  }: {
    data: {
      category?: string;
      sort?: ArticleSort;
      articles: Article[];
      initialHasMore: boolean;
      nextCursor?: string | null;
      page: number;
      snapshotAt: number;
      snapshotRevision?: number;
      offlineFallback?: boolean;
    };
  } = $props();

  // Seeded from the load so server rendering includes the stories.
  let articles = $state<Article[]>(
    untrack(() =>
      hasSyntheticOfflineFallback(pageData) ? [] : pageData.articles,
    ),
  );
  let activeSnapshotAt = $state(0);
  let activeSnapshotRevision = $state<number | undefined>(undefined);
  let activeInitialHasMore = $state(false);
  let activeNextCursor = $state<string | null | undefined>(undefined);
  let activePage = $state(1);
  const defaultArticleSort = $derived<ArticleSort>(
    resolveDefaultArticleSort(
      pageStore.data?.globalSettings?.defaultArticleSort,
    ),
  );
  let activeCategory = $state(untrack(() => pageData.category || ''));
  let activeSort = $state<ArticleSort>(
    untrack(() => pageData.sort || defaultArticleSort),
  );
  let syncing = $state(false);
  let toolbarRef = $state<{ triggerMarkAllRead: () => void } | null>(null);
  let lastMarkReadArticles: Article[] = [];
  const isPageFallback = $derived(hasSyntheticOfflineFallback(pageData));
  const hasLiveSnapshot = $derived(activeSnapshotAt > 0);
  const currentSort = $derived<ArticleSort>(activeSort);
  const categoryFeedTokensHref = $derived(
    activeCategory
      ? buildTokensSettingsHref({
          stream: 'category',
          category: activeCategory,
          sort: currentSort !== 'newest' ? currentSort : null,
        })
      : '/settings/tokens',
  );
  const loadMoreSearchParams = $derived.by(() => {
    const params: Record<string, string> = {
      snapshotAt: String(
        hasLiveSnapshot ? activeSnapshotAt : pageData.snapshotAt,
      ),
    };
    const effectiveRevision = hasLiveSnapshot
      ? activeSnapshotRevision
      : pageData.snapshotRevision;
    if (effectiveRevision !== undefined) {
      params.snapshotRevision = String(effectiveRevision);
    }
    if (activeCategory) params.category = activeCategory;
    if (currentSort !== 'ranked') params.sort = currentSort;
    return params;
  });

  // Count refreshes can replace page data while reusing the loaded articles.
  const loadedArticles = $derived(pageData.articles);
  let lastLoadedArticles: Article[] | null = null;
  let lastViewKey = '';

  function resetSnapshotState(
    options: { clearLastLoaded?: boolean } = {},
  ): void {
    activeSnapshotAt = 0;
    activeSnapshotRevision = undefined;
    activeInitialHasMore = false;
    activeNextCursor = null;
    activePage = 1;
    if (options.clearLastLoaded) {
      lastLoadedArticles = null;
    }
    articles = [];
  }

  $effect(() => {
    const decision = evaluateCategorySortSnapshot({
      category: pageData.category,
      sort: pageData.sort,
      defaultSort: defaultArticleSort,
      isFallback: isPageFallback,
      recoveredCount: articles.length,
      getSearchParams: () => pageStore.url.searchParams,
      lastViewKey,
      loadedArticles,
      lastLoadedArticles,
      hasLiveSnapshot,
    });
    if (!decision) return;
    lastViewKey = decision.viewKey;
    activeCategory = decision.category;
    activeSort = decision.sort;
    if (decision.skip) return;
    lastLoadedArticles = loadedArticles;
    if (!isPageFallback) {
      activeSnapshotAt = pageData.snapshotAt;
      activeSnapshotRevision = pageData.snapshotRevision;
      activeInitialHasMore = pageData.initialHasMore;
      activeNextCursor = pageData.nextCursor;
      activePage = pageData.page;
      articles = loadedArticles;
      return;
    }
    if (
      shouldIgnoreStaleOfflineFallback({
        isFallback: true,
        viewChanged: decision.viewChanged,
        hasLiveSnapshot,
        recoveredCount: articles.length,
      })
    ) {
      return;
    }
    resetSnapshotState();
  });

  $effect(() =>
    subscribePrivateDataCleared(() => {
      resetSnapshotState({ clearLastLoaded: true });
    }),
  );

  function setCategoryUnreadMode(unreadOnly: boolean) {
    if (!activeCategory || !unreadOnly) return;
    const target = buildCategoryStreamHref(
      activeCategory,
      true,
      currentSort,
      defaultArticleSort,
    );
    void goto(target, {
      replace: true,
      reset: false,
    });
  }
  function handleSync() {
    return syncFeedsAndRefresh({
      isSyncing: () => syncing,
      setSyncing: (value) => {
        syncing = value;
      },
      sync: syncFeeds,
      refresh: refreshAll,
    });
  }

  function handleScopedMarkReadApplied(result: ScopedMarkReadResponse): void {
    const affected = new Set(
      result.loadedAffectedArticleIds?.length
        ? result.loadedAffectedArticleIds
        : result.affectedArticleIds,
    );
    lastMarkReadArticles = articles;
    articles = articles.map((item) =>
      affected.has(item.id) ? applyTriageActionToArticle(item, 'read') : item,
    );
  }

  function handleScopedMarkReadUndo(restoredArticleIds: string[]): void {
    const restored = new Set(restoredArticleIds);
    const previousById = new Map(
      lastMarkReadArticles.map((item) => [item.id, item]),
    );
    articles = articles.map((item) => {
      if (!restored.has(item.id)) return item;
      return (
        previousById.get(item.id) ?? applyTriageActionToArticle(item, 'unread')
      );
    });
    void refreshAll().catch(() => {});
  }

  let selectMode = $state(false);

  const markAllReadConfig = $derived<FeedToolbarMarkAllReadConfig>({
    category: activeCategory || undefined,
    scopeLabel: activeCategory ? `“${activeCategory}”` : 'all feeds',
    snapshotAt: hasLiveSnapshot ? activeSnapshotAt : pageData.snapshotAt,
    getLoadedArticleIds: () => articles.map((item) => item.id),
    onApplied: handleScopedMarkReadApplied,
    onUndo: handleScopedMarkReadUndo,
  });
</script>

<svelte:head>
  <title>{activeCategory || 'All Articles'} · Feed Me Maybe</title>
</svelte:head>

<PullToRefresh onSync={handleSync} {syncing} mobileOnly>
  <StreamHeader
    eyebrow={activeCategory ? 'Category' : undefined}
    title={activeCategory || 'All Articles'}
    srOnly={!activeCategory}
    showQuickJump={false}
  />
  <FeedToolbar
    bind:this={toolbarRef}
    bind:selectMode
    markAllRead={markAllReadConfig}
  >
    {#if activeCategory}
      <div
        class="feed-sort-tabs"
        role="group"
        aria-label="Filter category articles"
      >
        <button
          type="button"
          class="feed-sort-tab feed-sort-tab-active"
          aria-pressed={true}
          onclick={() => setCategoryUnreadMode(false)}
        >
          All
        </button>
        <button
          type="button"
          class="feed-sort-tab"
          aria-pressed={false}
          onclick={() => setCategoryUnreadMode(true)}
        >
          Unread
        </button>
      </div>
    {/if}
    <ArticleSortPills
      sort={currentSort}
      defaultSort={defaultArticleSort}
      feedFilter={activeCategory ? 'all' : undefined}
      ariaLabel="Sort articles"
      replace
      enableSaveDefault
    />
    {#snippet actions()}
      {#if activeCategory}
        <a
          href={categoryFeedTokensHref}
          data-get-category-feed-url
          class="btn preset-tonal no-underline"
        >
          Get feed URL
        </a>
        <a href="/feeds" class="btn preset-tonal no-underline">
          Manage feeds
        </a>
        <a
          href={buildCategorySearchHref(activeCategory)}
          class="btn preset-tonal no-underline"
        >
          Search category
        </a>
      {/if}
    {/snippet}
  </FeedToolbar>
  {#key `${activeCategory}:${currentSort}`}
    <ArticleList
      bind:articles
      bind:selectMode
      initialHasMore={hasLiveSnapshot
        ? activeInitialHasMore
        : pageData.initialHasMore}
      initialNextCursor={hasLiveSnapshot
        ? activeNextCursor
        : pageData.nextCursor}
      initialPage={hasLiveSnapshot ? activePage : pageData.page}
      {hasLiveSnapshot}
      isOfflineFallback={isPageFallback && !hasLiveSnapshot}
      liveUpdates
      {loadMoreSearchParams}
      onMarkAllRead={() => toolbarRef?.triggerMarkAllRead()}
    />
  {/key}
</PullToRefresh>
