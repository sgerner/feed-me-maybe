<script lang="ts">
  import PullToRefresh from '#lib/components/PullToRefresh.svelte';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import ArticleSortPills from '#lib/components/ArticleSortPills.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import FeedToolbar from '#lib/components/FeedToolbar.svelte';
  import type { ArticleSort } from '#lib/constants/article-sort.ts';
  import { syncFeeds } from '#lib/feeds.ts';

  type Article = {
    id: string;
    url: string;
    external_url?: string | null;
    comments_url?: string | null;
    title: string;
    feed_open_mode?: string | null;
  };

  let { data: pageData } = $props<{
    data: {
      category?: string;
      sort?: ArticleSort;
      articles: Article[];
      initialHasMore: boolean;
      nextCursor?: string | null;
      page: number;
      snapshotAt: number;
    };
  }>();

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
    <ArticleSortPills sort={currentSort} ariaLabel="Sort articles" />
  </FeedToolbar>
  {#key `${pageData.category || ''}:${currentSort}`}
    <ArticleList
      bind:articles
      initialHasMore={pageData.initialHasMore}
      initialNextCursor={pageData.nextCursor}
      initialPage={pageData.page}
      liveUpdates
      {loadMoreSearchParams}
    />
  {/key}
</PullToRefresh>
