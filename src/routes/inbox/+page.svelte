<script lang="ts">
  import { getContext, untrack } from 'svelte';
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
  import { normalizeCategory } from '#lib/category.ts';
  import {
    evaluateCategorySortSnapshot,
    resolveDefaultArticleSort,
    subscribePrivateDataCleared,
    syncFeedsAndRefresh,
  } from '#lib/client/stream-offline-state.ts';
  import type { ArticleSort } from '#lib/constants/article-sort.ts';
  import { syncFeeds } from '#lib/feeds.ts';
  import {
    hasSyntheticOfflineFallback,
    shouldIgnoreStaleOfflineFallback,
    type CachedLayoutFeedSummary,
  } from '#lib/offline/index.ts';
  import { buildTokensSettingsHref } from '#lib/syndication.ts';
  import { buildCategoryStreamHref } from '#lib/utils/sidebar-state.ts';

  type Article = {
    id: string;
    url: string;
    title: string;
    summary?: string | null;
    image_url?: string | null;
    published_at?: number | null;
    fetched_at?: number | null;
    feed_id?: string | null;
    feed_title?: string | null;
    feed_open_mode?: string | null;
    feed_category?: string | null;
    feed_url?: string | null;
    read?: boolean | null;
    saved?: boolean | null;
    hidden?: boolean | null;
    thumbs_up?: boolean | null;
    thumbs_down?: boolean | null;
  };

  let {
    data,
  }: {
    data: {
      articles: Article[];
      totalPages: number;
      totalArticles: number;
      initialHasMore?: boolean;
      nextCursor?: string | null;
      category: string;
      sort?: ArticleSort;
      snapshotAt: number;
      snapshotRevision?: number;
      offlineFallback?: boolean;
    };
  } = $props();
  // Seeded from the load so server rendering includes the stories.
  let articles = $state<Article[]>(
    untrack(() => (hasSyntheticOfflineFallback(data) ? [] : data.articles)),
  );
  let liveUnreadArticleIds = $state<string[]>([]);
  let _snapshotCountDelta = $state(0);
  let _baseUnreadCount = $state(0);
  let unreadSnapshotAt = $state(0);
  let unreadSnapshotRevision = $state<number | undefined>(undefined);
  let activeTotalPages = $state(1);
  let activeInitialHasMore = $state<boolean | undefined>(undefined);
  let activeNextCursor = $state<string | null | undefined>(undefined);
  const defaultArticleSort = $derived<ArticleSort>(
    resolveDefaultArticleSort(
      pageStore.data?.globalSettings?.defaultArticleSort,
    ),
  );
  let activeCategory = $state(untrack(() => data.category || ''));
  let activeSort = $state<ArticleSort>(
    untrack(() => data.sort || defaultArticleSort),
  );
  let syncing = $state(false);
  let toolbarRef = $state<{ triggerMarkAllRead: () => void } | null>(null);
  let lastRemovedMarkReadEntries: Array<{ article: Article; index: number }> =
    [];
  const isPageFallback = $derived(hasSyntheticOfflineFallback(data));
  const isFallbackLayout = $derived(
    hasSyntheticOfflineFallback(pageStore.data),
  );
  const hasLiveUnreadSnapshot = $derived(unreadSnapshotAt > 0);
  let lastLoadedArticles: Article[] | null = null;
  let lastViewKey = '';
  const openAddFeed = getContext<(() => void) | undefined>('openAddFeed');
  const getLayoutFeedSummary = getContext<
    (() => CachedLayoutFeedSummary) | undefined
  >('layoutFeedSummary');
  const layoutSummary = $derived(getLayoutFeedSummary?.());
  const totalFeedsCount = $derived(
    isFallbackLayout
      ? Number(
          pageStore.data.totalFeeds ||
            layoutSummary?.totalFeeds ||
            pageStore.data.feeds?.length ||
            layoutSummary?.feeds?.length ||
            0,
        )
      : Number(
          pageStore.data.totalFeeds ?? (pageStore.data.feeds?.length || 0),
        ),
  );
  const pausedFeedsCount = $derived(
    isFallbackLayout
      ? Number(pageStore.data.pausedFeeds || layoutSummary?.pausedFeeds || 0)
      : Number(pageStore.data.pausedFeeds ?? 0),
  );
  const activeFeedsCount = $derived(
    Math.max(0, totalFeedsCount - pausedFeedsCount),
  );
  const activeCategoryFeedsCount = $derived.by(() => {
    if (!activeCategory) return activeFeedsCount;
    const pageFeeds = Array.isArray(pageStore.data.feeds)
      ? pageStore.data.feeds
      : [];
    const activeFeeds =
      isFallbackLayout && pageFeeds.length === 0
        ? (layoutSummary?.feeds ?? [])
        : pageFeeds;
    if (isFallbackLayout && activeFeeds.length === 0) {
      const categories = Array.isArray(pageStore.data.feedCategories)
        ? pageStore.data.feedCategories
        : (layoutSummary?.feedCategories ?? []);
      return categories.includes(activeCategory) ? 1 : 0;
    }
    return activeFeeds.filter(
      (feed: { category?: string | null; enabled?: boolean | number }) =>
        feed.enabled !== false &&
        feed.enabled !== 0 &&
        normalizeCategory(feed.category) === normalizeCategory(activeCategory),
    ).length;
  });
  const inboxPausedEmpty = $derived(
    totalFeedsCount > 0 &&
      (activeFeedsCount === 0 ||
        (Boolean(activeCategory) &&
          activeCategoryFeedsCount === 0 &&
          pausedFeedsCount > 0)),
  );
  const currentSort = $derived<ArticleSort>(activeSort);
  const loadMoreSearchParams = $derived.by(() => {
    const params: Record<string, string> = {
      unread: '1',
      snapshotAt: String(
        hasLiveUnreadSnapshot ? unreadSnapshotAt : data.snapshotAt,
      ),
    };
    const effectiveRevision = hasLiveUnreadSnapshot
      ? unreadSnapshotRevision
      : data.snapshotRevision;
    if (effectiveRevision !== undefined) {
      params.snapshotRevision = String(effectiveRevision);
    }
    if (activeCategory) params.category = activeCategory;
    if (currentSort !== 'ranked') params.sort = currentSort;
    return params;
  });

  const categoryFeedTokensHref = $derived(
    activeCategory
      ? buildTokensSettingsHref({
          stream: 'category',
          category: activeCategory,
          unread: true,
          sort: currentSort !== 'newest' ? currentSort : null,
        })
      : '/settings/tokens',
  );

  function setCategoryUnreadMode(unreadOnly: boolean) {
    if (!activeCategory || unreadOnly) return;
    const target = buildCategoryStreamHref(
      activeCategory,
      false,
      currentSort,
      defaultArticleSort,
    );
    void goto(target, {
      replace: true,
      reset: false,
    });
  }
  // Count refreshes can replace page data while reusing the loaded articles.
  const loadedArticles = $derived(data.articles);

  function resetSnapshotState(
    options: { clearLastLoaded?: boolean } = {},
  ): void {
    unreadSnapshotAt = 0;
    unreadSnapshotRevision = undefined;
    activeTotalPages = 1;
    activeInitialHasMore = false;
    activeNextCursor = null;
    liveUnreadArticleIds = [];
    _snapshotCountDelta = 0;
    _baseUnreadCount = 0;
    if (options.clearLastLoaded) {
      lastLoadedArticles = null;
    }
    articles = [];
  }

  $effect(() => {
    const decision = evaluateCategorySortSnapshot({
      category: data.category,
      sort: data.sort,
      defaultSort: defaultArticleSort,
      isFallback: isPageFallback,
      recoveredCount: articles.length,
      getSearchParams: () => pageStore.url.searchParams,
      lastViewKey,
      loadedArticles,
      lastLoadedArticles,
      hasLiveSnapshot: hasLiveUnreadSnapshot,
    });
    if (!decision) return;
    lastViewKey = decision.viewKey;
    activeCategory = decision.category;
    activeSort = decision.sort;
    if (decision.skip) return;
    lastLoadedArticles = loadedArticles;
    if (!isPageFallback) {
      if (
        data.snapshotAt !== unreadSnapshotAt ||
        data.snapshotRevision !== unreadSnapshotRevision
      ) {
        unreadSnapshotAt = data.snapshotAt;
        unreadSnapshotRevision = data.snapshotRevision;
        liveUnreadArticleIds = [];
        _snapshotCountDelta = 0;
      }
      activeTotalPages = data.totalPages;
      activeInitialHasMore = data.initialHasMore;
      activeNextCursor = data.nextCursor;
      _baseUnreadCount = data.totalArticles;
      articles = loadedArticles;
      return;
    }
    if (
      shouldIgnoreStaleOfflineFallback({
        isFallback: true,
        viewChanged: decision.viewChanged,
        hasLiveSnapshot: hasLiveUnreadSnapshot,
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

  function addLiveUnreadArticles(articleIds: string[]): void {
    liveUnreadArticleIds = Array.from(
      new Set([...liveUnreadArticleIds, ...articleIds]),
    );
  }

  function updateLiveUnreadVisibility(
    articleId: string,
    visible: boolean,
  ): void {
    liveUnreadArticleIds = visible
      ? Array.from(new Set([...liveUnreadArticleIds, articleId]))
      : liveUnreadArticleIds.filter((id) => id !== articleId);
  }

  function applySnapshotCountDelta(delta: number): void {
    _snapshotCountDelta += delta;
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
    const removed: Array<{ article: Article; index: number }> = [];
    const remaining: Article[] = [];
    for (let idx = 0; idx < articles.length; idx += 1) {
      const item = articles[idx];
      if (affected.has(item.id)) {
        removed.push({ article: item, index: idx });
      } else {
        remaining.push(item);
      }
    }
    lastRemovedMarkReadEntries = removed;
    articles = remaining;
    if (removed.length > 0) {
      applySnapshotCountDelta(-removed.length);
    }
    if (remaining.length === 0) {
      void refreshAll().catch(() => {});
    }
  }

  function handleScopedMarkReadUndo(restoredArticleIds: string[]): void {
    const restored = new Set(restoredArticleIds);
    const next = [...articles];
    const entriesToRestore = lastRemovedMarkReadEntries
      .filter((entry) => restored.has(entry.article.id))
      .sort((a, b) => a.index - b.index);
    for (const entry of entriesToRestore) {
      const existingIdx = next.findIndex(
        (item) => item.id === entry.article.id,
      );
      if (existingIdx >= 0) {
        next[existingIdx] = applyTriageActionToArticle(entry.article, 'unread');
      } else {
        next.splice(
          Math.min(entry.index, next.length),
          0,
          applyTriageActionToArticle(entry.article, 'unread'),
        );
      }
    }
    if (entriesToRestore.length > 0) {
      articles = next;
      applySnapshotCountDelta(entriesToRestore.length);
    }
    void refreshAll().catch(() => {});
  }

  let selectMode = $state(false);

  const markAllReadConfig = $derived<FeedToolbarMarkAllReadConfig>({
    category: activeCategory || undefined,
    scopeLabel: activeCategory ? `“${activeCategory}”` : 'all feeds',
    snapshotAt: hasLiveUnreadSnapshot ? unreadSnapshotAt : data.snapshotAt,
    getLoadedArticleIds: () => articles.map((item) => item.id),
    onApplied: handleScopedMarkReadApplied,
    onUndo: handleScopedMarkReadUndo,
  });
</script>

<svelte:head>
  <title>Inbox · Feed Me Maybe</title>
  <meta name="description" content="Your calm unread reading queue." />
</svelte:head>

<PullToRefresh onSync={handleSync} {syncing} mobileOnly>
  <StreamHeader
    title={activeCategory ? activeCategory : 'Unread'}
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
        aria-label="Filter category stories"
      >
        <button
          type="button"
          class="feed-sort-tab"
          aria-pressed={false}
          onclick={() => setCategoryUnreadMode(false)}
        >
          All
        </button>
        <button
          type="button"
          class="feed-sort-tab feed-sort-tab-active"
          aria-pressed={true}
          onclick={() => setCategoryUnreadMode(true)}
        >
          Unread
        </button>
      </div>
    {/if}
    <ArticleSortPills
      sort={currentSort}
      defaultSort={defaultArticleSort}
      feedFilter={activeCategory ? 'unread' : undefined}
      ariaLabel="Sort unread stories"
      replace
      enableSaveDefault
    />
    {#snippet actions()}
      {#if activeCategory}
        <a
          href={categoryFeedTokensHref}
          data-get-category-feed-url
          class="btn preset-tonal inline-flex h-9 items-center px-3 text-xs no-underline"
        >
          Get feed URL
        </a>
        <a
          href="/feeds"
          class="btn preset-tonal inline-flex h-9 items-center px-3 text-xs no-underline"
        >
          Manage feeds
        </a>
      {/if}
    {/snippet}
  </FeedToolbar>

  {#key `${activeCategory}:${currentSort}`}
    <ArticleList
      bind:articles
      bind:selectMode
      totalPages={hasLiveUnreadSnapshot ? activeTotalPages : data.totalPages}
      initialHasMore={hasLiveUnreadSnapshot
        ? activeInitialHasMore
        : data.initialHasMore}
      initialNextCursor={hasLiveUnreadSnapshot
        ? activeNextCursor
        : data.nextCursor}
      hasLiveSnapshot={hasLiveUnreadSnapshot}
      isOfflineFallback={isPageFallback && !hasLiveUnreadSnapshot}
      liveUpdates
      onLiveArticlesAdded={addLiveUnreadArticles}
      onLiveArticleVisibilityChanged={updateLiveUnreadVisibility}
      onSnapshotCountDelta={applySnapshotCountDelta}
      {loadMoreSearchParams}
      onMarkAllRead={() => toolbarRef?.triggerMarkAllRead()}
      emptyTitle={totalFeedsCount === 0
        ? 'No feeds yet'
        : inboxPausedEmpty
          ? 'All feeds are paused'
          : 'No unread stories'}
      emptyMessage={totalFeedsCount === 0
        ? 'Add an RSS, website, or Reddit feed to start building your reading queue.'
        : inboxPausedEmpty
          ? 'Resume a paused feed or add a new source to receive unread stories.'
          : pausedFeedsCount > 0
            ? 'You are all caught up on active feeds. Resume paused feeds anytime on Feeds.'
            : 'You are all caught up.'}
      emptyCtaAction={totalFeedsCount === 0 && openAddFeed ? openAddFeed : null}
      emptyCtaHref={totalFeedsCount === 0 && openAddFeed ? null : '/feeds'}
      emptyCtaLabel={totalFeedsCount === 0 ? 'Add feed' : 'Manage feeds'}
    />
  {/key}
</PullToRefresh>
