<script lang="ts">
  import { goto } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import PullToRefresh from '#lib/components/PullToRefresh.svelte';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import ArticleSortPills from '#lib/components/ArticleSortPills.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import FeedToolbar from '#lib/components/FeedToolbar.svelte';
  import type { ArticleSort } from '#lib/constants/article-sort.ts';
  import { syncFeeds } from '#lib/feeds.ts';
  import {
    getCachedArticles,
    matchesOfflineVisibility,
  } from '#lib/offline/index.ts';
  import { buildCategoryStreamHref } from '#lib/utils/sidebar-state.ts';

  type Article = {
    id: string;
    url: string;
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
      snapshotRevision?: number;
    };
  }>();

  let articles = $state<Article[]>([]);
  let syncing = $state(false);
  const currentSort = $derived<ArticleSort>(pageData.sort || 'ranked');
  const loadMoreSearchParams = $derived.by(() => {
    const params: Record<string, string> = {
      snapshotAt: String(pageData.snapshotAt),
    };
    if (pageData.snapshotRevision !== undefined) {
      params.snapshotRevision = String(pageData.snapshotRevision);
    }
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
    const activeCategory = pageData.category?.trim() || '';
    if (
      typeof navigator === 'undefined' ||
      navigator.onLine !== false ||
      loadedArticles.length > 0
    ) {
      return;
    }
    const feedCategoryById: Record<string, string> = Object.create(null);
    if (Array.isArray(pageStore.data.feeds)) {
      for (const feed of pageStore.data.feeds) {
        if (feed?.id && typeof feed.category === 'string') {
          feedCategoryById[feed.id] = feed.category.trim();
        }
      }
    }
    void getCachedArticles(String(pageStore.data.userId || 'admin'), {
      limit: 150,
      sort: currentSort,
    })
      .then((cached) => {
        if (loadedArticles.length > 0) return;
        articles = cached.filter((article) => {
          const effectiveArticle =
            article.feed_category === undefined &&
            article.feed_id &&
            feedCategoryById[article.feed_id] !== undefined
              ? { ...article, feed_category: feedCategoryById[article.feed_id] }
              : article;
          return matchesOfflineVisibility(effectiveArticle, {
            category: activeCategory,
          });
        });
      })
      .catch(() => undefined);
  });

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
    <ArticleSortPills sort={currentSort} ariaLabel="Sort articles" replace />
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
