<script lang="ts">
  import { onMount } from 'svelte';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import { page as pageStore } from '$app/state';
  import {
    cacheHistoryArticles,
    getCachedHistoryArticles,
  } from '#lib/offline/index.ts';
  import { applyMatchCountDelta } from '#lib/search-query.ts';

  let { data } = $props();
  let articles = $state<typeof data.articles>([]);
  let totalArticles = $state(0);

  $effect(() => {
    articles = [...data.articles];
    totalArticles = data.totalArticles;
  });

  function offlineScope(): string {
    return String(pageStore.data.userId || 'admin');
  }

  $effect(() => {
    if (typeof window === 'undefined' || !pageStore.data.sessionId) return;
    if (articles.length === 0) return;
    void cacheHistoryArticles(offlineScope(), articles).catch((error) => {
      console.debug('Offline history cache unavailable', error);
    });
  });

  onMount(() => {
    const isOfflineShell =
      navigator.onLine !== false
        ? pageStore.data.sessionId === 'offline' || data.snapshotAt === 0
        : true;
    if (!isOfflineShell || articles.length > 0) return;

    void getCachedHistoryArticles(offlineScope())
      .then((cached) => {
        if (articles.length === 0 && cached.length > 0) {
          articles = cached.map((item) => ({
            ...item,
            read_at: item.read_at ?? null,
            hide_on_open: Boolean(item.hide_on_open),
          }));
          totalArticles = cached.length;
        }
      })
      .catch(() => undefined);
  });

  function handleSnapshotCountDelta(delta: number): void {
    totalArticles = applyMatchCountDelta(totalArticles, delta);
  }
</script>

<svelte:head>
  <title>History · Feed Me Maybe</title>
  <meta
    name="description"
    content="Recently read stories ordered from newest read time to oldest."
  />
</svelte:head>

<div class="mx-auto max-w-7xl">
  <StreamHeader
    eyebrow="Reading history"
    title="History"
    subtitle={`${totalArticles} read ${totalArticles === 1 ? 'story' : 'stories'}.`}
  >
    {#snippet actions()}
      <a href="/search?q=is%3Aread" class="btn preset-tonal no-underline"
        >Search read</a
      >
    {/snippet}
  </StreamHeader>

  <ArticleList
    bind:articles
    totalPages={data.totalPages}
    initialHasMore={data.initialHasMore}
    initialPage={data.page}
    historyOnly={true}
    loadMoreSearchParams={{
      history: '1',
      snapshotAt: String(data.snapshotAt),
    }}
    onSnapshotCountDelta={handleSnapshotCountDelta}
    emptyTitle="No reading history yet"
    emptyMessage="Stories you open or mark as read appear here from newest to oldest."
    emptyCtaHref={null}
  />
</div>
