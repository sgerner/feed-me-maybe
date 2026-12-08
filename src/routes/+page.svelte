<script lang="ts">
  import { untrack } from 'svelte';
  import { goto, refreshAll } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import PullToRefresh from '#lib/components/PullToRefresh.svelte';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import ArticleSortPills from '#lib/components/ArticleSortPills.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import FeedToolbar from '#lib/components/FeedToolbar.svelte';
  import type { ArticleSort } from '#lib/constants/article-sort.ts';
  import { syncFeeds } from '#lib/feeds.ts';
  import {
    hasSyntheticOfflineFallback,
    OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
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

  let articles = $state<Article[]>([]);
  let activeSnapshotAt = $state(0);
  let activeSnapshotRevision = $state<number | undefined>(undefined);
  let activeInitialHasMore = $state(false);
  let activeNextCursor = $state<string | null | undefined>(undefined);
  let activePage = $state(1);
  const defaultArticleSort = $derived<ArticleSort>(
    pageStore.data?.globalSettings?.defaultArticleSort === 'newest' ||
      pageStore.data?.globalSettings?.defaultArticleSort === 'oldest'
      ? pageStore.data.globalSettings.defaultArticleSort
      : 'ranked',
  );
  let activeCategory = $state(untrack(() => pageData.category || ''));
  let activeSort = $state<ArticleSort>(
    untrack(() => pageData.sort || defaultArticleSort),
  );
  let syncing = $state(false);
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

  $effect(() => {
    const incomingCategory = pageData.category || '';
    const incomingSort: ArticleSort = pageData.sort || defaultArticleSort;
    const viewKey = `${incomingCategory}:${incomingSort}`;
    if (isPageFallback && (hasLiveSnapshot || articles.length > 0)) {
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
        viewChanged,
        hasLiveSnapshot,
        recoveredCount: articles.length,
      })
    ) {
      return;
    }
    activeSnapshotAt = 0;
    activeSnapshotRevision = undefined;
    activeInitialHasMore = false;
    activeNextCursor = null;
    activePage = 1;
    articles = [];
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    const handlePrivateDataCleared = () => {
      activeSnapshotAt = 0;
      activeSnapshotRevision = undefined;
      activeInitialHasMore = false;
      activeNextCursor = null;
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
  <title>{activeCategory || 'All Articles'} · Feed Me Maybe</title>
</svelte:head>

<PullToRefresh onSync={handleSync} {syncing} mobileOnly>
  <StreamHeader
    eyebrow={activeCategory ? 'Category' : undefined}
    title={activeCategory || 'All Articles'}
    srOnly={!activeCategory}
    showQuickJump={false}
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
    />
  {/key}
</PullToRefresh>
