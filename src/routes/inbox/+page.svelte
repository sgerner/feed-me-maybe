<script lang="ts">
  import { getContext } from 'svelte';
  import { goto } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import PullToRefresh from '#lib/components/PullToRefresh.svelte';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import FeedToolbar from '#lib/components/FeedToolbar.svelte';
  import { normalizeCategory } from '#lib/category.ts';
  import { syncFeeds } from '#lib/feeds.ts';
  import { getCachedArticles } from '#lib/offline/index.ts';
  import {
    buildCategorySearchUnreadHref,
    buildCategoryStreamHref,
    SHELL_FEED_STATE_CONTEXT_KEY,
    type ShellFeedStateContext,
  } from '#lib/utils/sidebar-state.ts';

  type ArticleSort = 'ranked' | 'newest' | 'oldest';
  type Article = {
    id: string;
    url: string;
    title: string;
    summary?: string | null;
    image_url?: string | null;
    published_at?: number | null;
    fetched_at?: number | null;
    feed_title?: string | null;
    feed_open_mode?: string | null;
    feed_url?: string | null;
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
    };
  } = $props();
  let articles = $state<Article[]>([]);
  let liveUnreadArticleIds = $state<string[]>([]);
  let snapshotCountDelta = $state(0);
  let baseUnreadCount = $state(0);
  let syncing = $state(false);
  let unreadCount = $derived(
    Math.max(
      0,
      baseUnreadCount + snapshotCountDelta + liveUnreadArticleIds.length,
    ),
  );
  let unreadSnapshotAt = $state(0);
  let lastLoadedArticles: Article[] | null = null;
  const openAddFeed = getContext<(() => void) | undefined>('openAddFeed');
  const shellFeedState = getContext<ShellFeedStateContext | undefined>(
    SHELL_FEED_STATE_CONTEXT_KEY,
  );
  const totalFeedsCount = $derived(
    pageStore.data.sessionId === 'offline' && shellFeedState
      ? shellFeedState.getTotalFeeds()
      : Number(
          pageStore.data.totalFeeds ?? (pageStore.data.feeds?.length || 0),
        ),
  );
  const pausedFeedsCount = $derived(
    pageStore.data.sessionId === 'offline' && shellFeedState
      ? shellFeedState.getPausedFeeds()
      : Number(pageStore.data.pausedFeeds ?? 0),
  );
  const activeFeedsCount = $derived(
    Math.max(0, totalFeedsCount - pausedFeedsCount),
  );
  const activeCategoryFeedsCount = $derived.by(() => {
    if (!data.category) return activeFeedsCount;
    const targetCategory = normalizeCategory(data.category);
    const activeFeeds =
      pageStore.data.sessionId === 'offline' && shellFeedState
        ? shellFeedState.getFeeds()
        : Array.isArray(pageStore.data.feeds)
          ? pageStore.data.feeds
          : [];
    return activeFeeds.filter(
      (feed: { category?: string | null }) =>
        normalizeCategory(feed.category) === targetCategory,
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

  const searchUnreadHref = $derived(
    buildCategorySearchUnreadHref(data.category || ''),
  );

  function setSort(nextSort: ArticleSort) {
    const next = new URL(pageStore.url.href);
    if (nextSort === 'ranked') {
      next.searchParams.delete('sort');
    } else {
      next.searchParams.set('sort', nextSort);
    }
    next.searchParams.delete('page');
    void goto(`${next.pathname}${next.search}`, {
      replace: true,
      reset: false,
    });
  }

  function setCategoryUnreadMode(unreadOnly: boolean) {
    if (!data.category || unreadOnly) return;
    const target = buildCategoryStreamHref(data.category, false, currentSort);
    void goto(target, {
      replace: true,
      reset: false,
    });
  }

  // Count refreshes can replace page data while reusing the loaded articles.
  const loadedArticles = $derived(data.articles);

  $effect(() => {
    if (loadedArticles === lastLoadedArticles) return;
    lastLoadedArticles = loadedArticles;
    if (data.snapshotAt !== unreadSnapshotAt) {
      unreadSnapshotAt = data.snapshotAt;
      liveUnreadArticleIds = [];
      snapshotCountDelta = 0;
    }
    baseUnreadCount = data.totalArticles;
    articles = loadedArticles;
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
      return await syncFeeds();
    } finally {
      syncing = false;
    }
  }

  $effect(() => {
    const activeCategory = normalizeCategory(data.category);
    const sort = currentSort;
    if (
      typeof navigator === 'undefined' ||
      navigator.onLine !== false ||
      loadedArticles.length > 0
    ) {
      return;
    }
    const feedsSource =
      Array.isArray(pageStore.data.feeds) && pageStore.data.feeds.length > 0
        ? pageStore.data.feeds
        : (shellFeedState?.getFeeds() ?? []);
    const feedCategoryById: Record<string, string> = Object.create(null);
    for (const feed of feedsSource) {
      if (feed?.id && typeof feed.category === 'string') {
        feedCategoryById[feed.id] = normalizeCategory(feed.category);
      }
    }
    const scope =
      shellFeedState?.getUserId() || String(pageStore.data.userId || 'admin');
    let cancelled = false;
    void getCachedArticles(scope, {
      visibleOnly: true,
      unreadOnly: true,
      category: activeCategory,
      feedCategoryById,
      sort,
      limit: 150,
    })
      .then((cached) => {
        if (cancelled || loadedArticles.length > 0) return;
        articles = cached;
        baseUnreadCount = cached.length;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  });
</script>

<svelte:head>
  <title>Inbox · Feed Me Maybe</title>
  <meta name="description" content="Your calm unread reading queue." />
</svelte:head>

<PullToRefresh onSync={handleSync} {syncing} mobileOnly>
  <StreamHeader
    eyebrow="Unread"
    title={data.category ? `${data.category} inbox` : 'Inbox'}
    subtitle={`${unreadCount} unread ${unreadCount === 1 ? 'story' : 'stories'}.`}
  />
  <FeedToolbar>
    {#if data.category}
      <div
        class="feed-sort-tabs"
        role="group"
        aria-label="Filter category stories"
      >
        <button
          type="button"
          class="feed-sort-tab"
          aria-pressed={false}
          onclick={() => setCategoryUnreadMode(false)}>All</button
        >
        <button
          type="button"
          class="feed-sort-tab feed-sort-tab-active"
          aria-pressed={true}
          onclick={() => setCategoryUnreadMode(true)}>Unread</button
        >
      </div>
    {/if}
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
    {#snippet actions()}
      <a href={searchUnreadHref} class="btn preset-tonal no-underline"
        >Search unread</a
      >
    {/snippet}
  </FeedToolbar>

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
