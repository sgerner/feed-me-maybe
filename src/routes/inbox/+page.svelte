<script lang="ts">
  import { getContext } from 'svelte';
  import { SvelteURLSearchParams } from 'svelte/reactivity';
  import { goto } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import PullToRefresh from '#lib/components/PullToRefresh.svelte';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import { syncFeeds } from '#lib/feeds.ts';
  import {
    hasSyntheticOfflineFallback,
    type CachedLayoutFeedSummary,
  } from '#lib/offline/index.ts';
  import { buildUnreadSearchQuery } from '#lib/search-query.ts';

  type ArticleSort = 'ranked' | 'newest' | 'oldest';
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

  const SORT_OPTIONS: Array<{ value: ArticleSort; label: string }> = [
    { value: 'ranked', label: 'Ranked' },
    { value: 'newest', label: 'Newest' },
    { value: 'oldest', label: 'Oldest' },
  ];

  let {
    data,
  }: {
    data: {
      articles: Article[];
      totalPages: number;
      totalArticles: number;
      category: string;
      sort?: ArticleSort;
      snapshotAt: number;
      offlineFallback?: boolean;
    };
  } = $props();
  let articles = $state<Article[]>([]);
  let liveUnreadArticleIds = $state<string[]>([]);
  let snapshotCountDelta = $state(0);
  let baseUnreadCount = $state(0);
  let syncing = $state(false);
  const isFallbackData = $derived(
    hasSyntheticOfflineFallback(data, pageStore.data),
  );
  const isFallbackLayout = $derived(
    hasSyntheticOfflineFallback(pageStore.data),
  );
  let unreadCount = $derived(
    isFallbackData
      ? articles.filter(
          (article) => !article.read && !article.hidden && !article.thumbs_down,
        ).length
      : Math.max(
          0,
          baseUnreadCount + snapshotCountDelta + liveUnreadArticleIds.length,
        ),
  );
  let unreadSnapshotAt = $state(0);
  let lastLoadedArticles: Article[] | null = null;
  let lastViewKey = '';
  let wasFallbackData = false;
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
    if (!data.category) return activeFeedsCount;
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
      return categories.includes(data.category) ? 1 : 0;
    }
    return activeFeeds.filter(
      (feed: { category?: string | null }) =>
        (feed.category?.trim() || '') === data.category,
    ).length;
  });
  const inboxPausedEmpty = $derived(
    totalFeedsCount > 0 &&
      (activeFeedsCount === 0 ||
        (Boolean(data.category) &&
          activeCategoryFeedsCount === 0 &&
          pausedFeedsCount > 0)),
  );
  const currentSort = $derived<ArticleSort>(data.sort || 'ranked');
  const loadMoreSearchParams = $derived.by(() => {
    const params: Record<string, string> = {
      unread: '1',
      snapshotAt: String(data.snapshotAt),
    };
    if (data.category) params.category = data.category;
    if (currentSort !== 'ranked') params.sort = currentSort;
    return params;
  });

  const unreadSearchHref = $derived.by(() => {
    const params = new SvelteURLSearchParams();
    params.set('q', buildUnreadSearchQuery(data.category));
    return `/search?${params.toString()}`;
  });

  function setSort(nextSort: ArticleSort) {
    const next = new URL(pageStore.url.href);
    if (nextSort === 'ranked') {
      next.searchParams.delete('sort');
    } else {
      next.searchParams.set('sort', nextSort);
    }
    next.searchParams.delete('page');
    const target = `${next.pathname}${next.search}`;
    void goto(target, { replaceState: true, reset: false });
  }

  // Count refreshes can replace page data while reusing the loaded articles.
  const loadedArticles = $derived(data.articles);

  $effect(() => {
    const viewKey = `${data.category}:${currentSort}`;
    const viewChanged = viewKey !== lastViewKey;
    const enteredFallback = isFallbackData && !wasFallbackData;
    lastViewKey = viewKey;
    wasFallbackData = isFallbackData;
    if (loadedArticles === lastLoadedArticles) return;
    lastLoadedArticles = loadedArticles;
    if (!isFallbackData) {
      if (data.snapshotAt !== unreadSnapshotAt) {
        unreadSnapshotAt = data.snapshotAt;
        liveUnreadArticleIds = [];
        snapshotCountDelta = 0;
      }
      baseUnreadCount = data.totalArticles;
      articles = loadedArticles;
    } else if (viewChanged || enteredFallback) {
      unreadSnapshotAt = 0;
      liveUnreadArticleIds = [];
      snapshotCountDelta = 0;
      baseUnreadCount = 0;
      articles = [];
    }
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
    if (syncing) return;
    syncing = true;
    try {
      await syncFeeds();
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
  <div
    class="mb-3 flex flex-col gap-2 md:mb-6 md:flex-row md:items-end md:justify-between"
  >
    <div>
      <p class="eyebrow text-primary-300">Unread</p>
      <h1 class="section-title">
        {data.category ? `${data.category} inbox` : 'Inbox'}
      </h1>
      <p class="section-subtitle">
        {unreadCount} unread {unreadCount === 1 ? 'story' : 'stories'}.
      </p>
    </div>
    <div
      class="-mx-3 flex flex-wrap items-center justify-between gap-2 border-b px-3 md:mx-0 md:border-0 md:px-0"
      style="border-color: color-mix(in oklch, var(--color-surface-100) 8%, transparent);"
    >
      <div class="feed-sort-tabs" role="group" aria-label="Sort unread stories">
        {#each SORT_OPTIONS as option (option.value)}
          <button
            type="button"
            class="feed-sort-tab"
            class:feed-sort-tab-active={currentSort === option.value}
            aria-pressed={currentSort === option.value}
            onclick={() => setSort(option.value)}>{option.label}</button
          >
        {/each}
      </div>
      <a href={unreadSearchHref} class="btn preset-tonal no-underline"
        >Search unread</a
      >
    </div>
  </div>

  {#key `${data.category}:${currentSort}`}
    <ArticleList
      bind:articles
      totalPages={data.totalPages}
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
