<script lang="ts">
  import { getContext, untrack } from 'svelte';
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
    hasSyntheticOfflineFallback,
    OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
    shouldIgnoreStaleOfflineFallback,
  } from '#lib/offline/index.ts';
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
    feed_category?: string | null;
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
      offlineFallback?: boolean;
    };
  }>();

  const shellFeedState = getContext<ShellFeedStateContext | undefined>(
    SHELL_FEED_STATE_CONTEXT_KEY,
  );
  let articles = $state<Article[]>([]);
  let activeSnapshotAt = $state(0);
  let activeInitialHasMore = $state(false);
  let activePage = $state(1);
  let activeCategory = $state(untrack(() => pageData.category || ''));
  let activeSort = $state<ArticleSort>(
    untrack(() => pageData.sort || 'ranked'),
  );
  let syncing = $state(false);
  const isPageFallback = $derived(hasSyntheticOfflineFallback(pageData));
  const hasLiveSnapshot = $derived(activeSnapshotAt > 0);
  const currentSort = $derived<ArticleSort>(activeSort);
  const loadMoreSearchParams = $derived.by(() => {
    const params: Record<string, string> = {
      snapshotAt: String(
        hasLiveSnapshot ? activeSnapshotAt : pageData.snapshotAt,
      ),
    };
    if (activeCategory) params.category = activeCategory;
    if (currentSort !== 'ranked') params.sort = currentSort;
    return params;
  });

  // Count refreshes can replace page data while reusing the loaded articles.
  const loadedArticles = $derived(pageData.articles);
  let lastLoadedArticles: Article[] | null = null;
  let lastViewKey = '';

  $effect(() => {
    const incomingCategory = pageData.category || '';
    const incomingSort: ArticleSort = pageData.sort || 'ranked';
    const viewKey = `${incomingCategory}:${incomingSort}`;
    if (isPageFallback && (hasLiveSnapshot || articles.length > 0)) {
      const urlCategory =
        pageStore.url.searchParams.get('category')?.trim() || '';
      const rawUrlSort = pageStore.url.searchParams.get('sort');
      const urlSort: ArticleSort =
        rawUrlSort === 'newest' || rawUrlSort === 'oldest'
          ? rawUrlSort
          : 'ranked';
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
      activeSnapshotAt = pageData.snapshotAt;
      activeInitialHasMore = pageData.initialHasMore;
      activePage = pageData.page;
      articles = loadedArticles;
      return;
    }
    if (
      shouldIgnoreStaleOfflineFallback({
        isFallback: true,
        viewChanged,
        hasLiveSnapshot,
        recoveredCount: articles.length,
      })
    ) {
      return;
    }
    activeSnapshotAt = 0;
    activeInitialHasMore = false;
    activePage = 1;
    articles = [];
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    const handlePrivateDataCleared = () => {
      activeSnapshotAt = 0;
      activeInitialHasMore = false;
      activePage = 1;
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
    if (!activeCategory || !unreadOnly) return;
    const target = buildCategoryStreamHref(activeCategory, true, currentSort);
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
  <title>{activeCategory || 'All Articles'} · Feed Me Maybe</title>
</svelte:head>

<PullToRefresh onSync={handleSync} {syncing} mobileOnly>
  <StreamHeader
    eyebrow={activeCategory ? 'Category' : undefined}
    title={activeCategory || 'All Articles'}
    srOnly={!activeCategory}
  />
  <FeedToolbar>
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
  {#key `${activeCategory}:${currentSort}`}
    <ArticleList
      bind:articles
      initialHasMore={hasLiveSnapshot
        ? activeInitialHasMore
        : pageData.initialHasMore}
      initialPage={hasLiveSnapshot ? activePage : pageData.page}
      {hasLiveSnapshot}
      isOfflineFallback={isPageFallback && !hasLiveSnapshot}
      liveUpdates
      {loadMoreSearchParams}
    />
  {/key}
</PullToRefresh>
