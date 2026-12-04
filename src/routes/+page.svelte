<script lang="ts">
  import { getContext } from 'svelte';
  import PullToRefresh from '#lib/components/PullToRefresh.svelte';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import FeedToolbar from '#lib/components/FeedToolbar.svelte';
  import { goto } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import { normalizeCategory } from '#lib/category.ts';
  import { syncFeeds } from '#lib/feeds.ts';
  import { getCachedArticles } from '#lib/offline/index.ts';
  import {
    buildCategoryStreamHref,
    SHELL_FEED_STATE_CONTEXT_KEY,
    type ShellFeedStateContext,
  } from '#lib/utils/sidebar-state.ts';

  type ArticleSort = 'ranked' | 'newest' | 'oldest';
  type Article = {
    id: string;
    url: string;
    title: string;
    feed_open_mode?: string | null;
  };

  const SORT_OPTIONS: Array<{ value: ArticleSort; label: string }> = [
    { value: 'ranked', label: 'Ranked' },
    { value: 'newest', label: 'Newest' },
    { value: 'oldest', label: 'Oldest' },
  ];

  let { data: pageData } = $props<{
    data: {
      category?: string;
      sort?: ArticleSort;
      articles: Article[];
      initialHasMore: boolean;
      page: number;
      snapshotAt: number;
    };
  }>();

  const shellFeedState = getContext<ShellFeedStateContext | undefined>(
    SHELL_FEED_STATE_CONTEXT_KEY,
  );
  let articles = $state<Article[]>([]);
  let syncing = $state(false);
  const currentSort = $derived<ArticleSort>(pageData.sort || 'ranked');
  const loadMoreSearchParams = $derived.by(() => {
    const params: Record<string, string> = {
      snapshotAt: String(pageData.snapshotAt),
    };
    if (pageData.category) params.category = pageData.category;
    if (currentSort !== 'ranked') params.sort = currentSort;
    return params;
  });

  // Count refreshes can replace page data while reusing the loaded articles.
  const loadedArticles = $derived(pageData.articles);
  let lastLoadedArticles: Article[] | null = null;

  $effect(() => {
    if (loadedArticles !== lastLoadedArticles) {
      lastLoadedArticles = loadedArticles;
      articles = loadedArticles;
    }
  });

  $effect(() => {
    const activeCategory = normalizeCategory(pageData.category);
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
      category: activeCategory,
      feedCategoryById,
      sort,
      limit: 150,
    })
      .then((cached) => {
        if (cancelled || loadedArticles.length > 0) return;
        articles = cached;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  });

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
    if (!pageData.category || !unreadOnly) return;
    const target = buildCategoryStreamHref(
      pageData.category,
      true,
      currentSort,
    );
    void goto(target, {
      replace: true,
      reset: false,
    });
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
</script>

<svelte:head>
  <title>{pageData.category || 'All Articles'} · Feed Me Maybe</title>
</svelte:head>

<PullToRefresh onSync={handleSync} {syncing} mobileOnly>
  <StreamHeader
    eyebrow={pageData.category ? 'Category' : undefined}
    title={pageData.category || 'All Articles'}
    srOnly={!pageData.category}
  />
  <FeedToolbar>
    {#if pageData.category}
      <div
        class="feed-sort-tabs"
        role="group"
        aria-label="Filter category articles"
      >
        <button
          type="button"
          class="feed-sort-tab feed-sort-tab-active"
          aria-pressed={true}
          onclick={() => setCategoryUnreadMode(false)}>All</button
        >
        <button
          type="button"
          class="feed-sort-tab"
          aria-pressed={false}
          onclick={() => setCategoryUnreadMode(true)}>Unread</button
        >
      </div>
    {/if}
    <div class="feed-sort-tabs" role="group" aria-label="Sort articles">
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
  </FeedToolbar>
  {#key `${pageData.category || ''}:${currentSort}`}
    <ArticleList
      bind:articles
      initialHasMore={pageData.initialHasMore}
      initialPage={pageData.page}
      liveUpdates
      {loadMoreSearchParams}
    />
  {/key}
</PullToRefresh>
