<script lang="ts">
  import PullToRefresh from '#lib/components/PullToRefresh.svelte';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import FeedToolbar from '#lib/components/FeedToolbar.svelte';
  import { goto } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import { syncFeeds } from '#lib/feeds.ts';
  import { hasSyntheticOfflineFallback } from '#lib/offline/index.ts';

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

  let articles = $state<Article[]>([]);
  let syncing = $state(false);
  const isFallbackData = $derived(
    hasSyntheticOfflineFallback(pageData, pageStore.data),
  );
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
  let lastViewKey = '';
  let wasFallbackData = false;

  $effect(() => {
    const viewKey = `${pageData.category || ''}:${currentSort}`;
    const viewChanged = viewKey !== lastViewKey;
    const enteredFallback = isFallbackData && !wasFallbackData;
    lastViewKey = viewKey;
    wasFallbackData = isFallbackData;
    if (loadedArticles !== lastLoadedArticles) {
      lastLoadedArticles = loadedArticles;
      if (!isFallbackData) {
        articles = loadedArticles;
      } else if (viewChanged || enteredFallback) {
        articles = [];
      }
    }
  });

  function setSort(nextSort: ArticleSort) {
    const next = new URL(pageStore.url.href);
    if (nextSort === 'ranked') {
      next.searchParams.delete('sort');
    } else {
      next.searchParams.set('sort', nextSort);
    }
    next.searchParams.delete('page');
    void goto(`${next.pathname}${next.search}`, { reset: false });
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
  <title>{pageData.category || 'All Articles'} · Feed Me Maybe</title>
</svelte:head>

<PullToRefresh onSync={handleSync} {syncing} mobileOnly>
  <StreamHeader
    title={pageData.category || 'All Articles'}
    srOnly={!pageData.category}
  />
  <FeedToolbar>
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
