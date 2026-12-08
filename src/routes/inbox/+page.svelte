<script lang="ts">
  import { getContext, untrack } from 'svelte';
  import { goto, refreshAll } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import PullToRefresh from '#lib/components/PullToRefresh.svelte';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import ArticleSortPills from '#lib/components/ArticleSortPills.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import FeedToolbar from '#lib/components/FeedToolbar.svelte';
  import { normalizeCategory } from '#lib/category.ts';
  import type { ArticleSort } from '#lib/constants/article-sort.ts';
  import { syncFeeds } from '#lib/feeds.ts';
  import {
    hasSyntheticOfflineFallback,
    OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
    shouldIgnoreStaleOfflineFallback,
    type CachedLayoutFeedSummary,
  } from '#lib/offline/index.ts';
  import { buildTokensSettingsHref } from '#lib/syndication.ts';
  import {
    buildCategorySearchUnreadHref,
    buildCategoryStreamHref,
  } from '#lib/utils/sidebar-state.ts';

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
  let articles = $state<Article[]>([]);
  let liveUnreadArticleIds = $state<string[]>([]);
  let snapshotCountDelta = $state(0);
  let baseUnreadCount = $state(0);
  let unreadSnapshotAt = $state(0);
  let unreadSnapshotRevision = $state<number | undefined>(undefined);
  let activeTotalPages = $state(1);
  let activeInitialHasMore = $state<boolean | undefined>(undefined);
  let activeNextCursor = $state<string | null | undefined>(undefined);
  const defaultArticleSort = $derived<ArticleSort>(
    pageStore.data?.globalSettings?.defaultArticleSort === 'newest' ||
      pageStore.data?.globalSettings?.defaultArticleSort === 'oldest'
      ? pageStore.data.globalSettings.defaultArticleSort
      : 'ranked',
  );
  let activeCategory = $state(untrack(() => data.category || ''));
  let activeSort = $state<ArticleSort>(
    untrack(() => data.sort || defaultArticleSort),
  );
  let syncing = $state(false);
  const isPageFallback = $derived(hasSyntheticOfflineFallback(data));
  const isFallbackLayout = $derived(
    hasSyntheticOfflineFallback(pageStore.data),
  );
  const hasLiveUnreadSnapshot = $derived(unreadSnapshotAt > 0);
  let unreadCount = $derived(
    isPageFallback && !hasLiveUnreadSnapshot
      ? articles.filter(
          (article) => !article.read && !article.hidden && !article.thumbs_down,
        ).length
      : Math.max(
          0,
          baseUnreadCount + snapshotCountDelta + liveUnreadArticleIds.length,
        ),
  );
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

  const searchUnreadHref = $derived(
    buildCategorySearchUnreadHref(activeCategory || ''),
  );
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

  $effect(() => {
    const incomingCategory = data.category || '';
    const incomingSort: ArticleSort = data.sort || defaultArticleSort;
    const viewKey = `${incomingCategory}:${incomingSort}`;
    if (isPageFallback && (hasLiveUnreadSnapshot || articles.length > 0)) {
      const urlCategory =
        pageStore.url.searchParams.get('category')?.trim() || '';
      const rawUrlSort = pageStore.url.searchParams.get('sort');
      const urlSort: ArticleSort =
        rawUrlSort === 'ranked' ||
        rawUrlSort === 'newest' ||
        rawUrlSort === 'oldest'
          ? rawUrlSort
          : rawUrlSort === 'latest'
            ? 'newest'
            : defaultArticleSort;
      if (incomingCategory !== urlCategory || incomingSort !== urlSort) {
        return;
      }
    }
    const viewChanged = lastViewKey !== '' && viewKey !== lastViewKey;
    lastViewKey = viewKey;
    activeCategory = incomingCategory;
    activeSort = incomingSort;
    if (loadedArticles === lastLoadedArticles && !viewChanged) return;
    lastLoadedArticles = loadedArticles;
    if (!isPageFallback) {
      if (
        data.snapshotAt !== unreadSnapshotAt ||
        data.snapshotRevision !== unreadSnapshotRevision
      ) {
        unreadSnapshotAt = data.snapshotAt;
        unreadSnapshotRevision = data.snapshotRevision;
        liveUnreadArticleIds = [];
        snapshotCountDelta = 0;
      }
      activeTotalPages = data.totalPages;
      activeInitialHasMore = data.initialHasMore;
      activeNextCursor = data.nextCursor;
      baseUnreadCount = data.totalArticles;
      articles = loadedArticles;
      return;
    }
    if (
      shouldIgnoreStaleOfflineFallback({
        isFallback: true,
        viewChanged,
        hasLiveSnapshot: hasLiveUnreadSnapshot,
        recoveredCount: articles.length,
      })
    ) {
      return;
    }
    unreadSnapshotAt = 0;
    unreadSnapshotRevision = undefined;
    activeTotalPages = 1;
    activeInitialHasMore = false;
    activeNextCursor = null;
    liveUnreadArticleIds = [];
    snapshotCountDelta = 0;
    baseUnreadCount = 0;
    articles = [];
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    const handlePrivateDataCleared = () => {
      unreadSnapshotAt = 0;
      unreadSnapshotRevision = undefined;
      activeTotalPages = 1;
      activeInitialHasMore = false;
      activeNextCursor = null;
      liveUnreadArticleIds = [];
      snapshotCountDelta = 0;
      baseUnreadCount = 0;
      lastLoadedArticles = null;
      articles = [];
    };
    window.addEventListener(
      OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
      handlePrivateDataCleared,
    );
    return () => {
      window.removeEventListener(
        OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
        handlePrivateDataCleared,
      );
    };
  });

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
    snapshotCountDelta += delta;
  }

  async function handleSync() {
    if (syncing) return false;
    syncing = true;
    try {
      const synced = await syncFeeds();
      if (synced || navigator.onLine !== false) {
        await refreshAll();
      }
      return synced;
    } finally {
      syncing = false;
    }
  }
</script>

<svelte:head>
  <title>Inbox · Feed Me Maybe</title>
  <meta name="description" content="Your calm unread reading queue." />
</svelte:head>

<PullToRefresh onSync={handleSync} {syncing} mobileOnly>
  <StreamHeader
    eyebrow="Unread"
    title={activeCategory ? `${activeCategory} inbox` : 'Inbox'}
    subtitle={`${unreadCount} unread ${unreadCount === 1 ? 'story' : 'stories'}.`}
    showQuickJump={false}
  />
  <FeedToolbar>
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
          class="btn preset-tonal no-underline"
        >
          Get feed URL
        </a>
        <a href="/feeds" class="btn preset-tonal no-underline">
          Manage feeds
        </a>
      {/if}
      <a href={searchUnreadHref} class="btn preset-tonal no-underline">
        Search unread
      </a>
    {/snippet}
  </FeedToolbar>

  {#key `${activeCategory}:${currentSort}`}
    <ArticleList
      bind:articles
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
