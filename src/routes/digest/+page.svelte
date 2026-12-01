<script lang="ts">
  import { getContext, onMount } from 'svelte';
  import { SvelteURLSearchParams } from 'svelte/reactivity';
  import { page as pageStore } from '$app/state';
  import { syncFeeds } from '#lib/feeds.ts';
  import {
    cacheDigest,
    getCachedArticles,
    getCachedDigests,
    type CachedDigest,
    type OfflineArticle,
  } from '#lib/offline/index.ts';
  import type { OfflineJsonValue } from '#lib/offline/index.ts';
  import { formatContent } from '#lib/utils/format.ts';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import LoadingState from '#lib/components/LoadingState.svelte';
  import {
    buildReaderArticleHref,
    deduplicateArticleIds,
    READER_QUEUE_STORAGE_KEY,
    serializeReaderQueue,
    validateStreamOrigin,
  } from '#lib/reader-queue.ts';
  import {
    EMPTY_DIGEST,
    EMPTY_DIGEST_INCLUSION_COUNTS,
    inferDigestSynthesisStatus,
    type DigestArticle,
    type WeeklyDigestResult as WeeklyDigest,
    type WeeklyDigestStory as DigestStory,
  } from '#lib/digest-types.ts';

  const INCLUDED_PAGE_SIZE = 60;
  const PRESET_WINDOW_DAYS = [1, 3, 7, 14, 30] as const;

  type RankedStory = DigestStory & {
    section: string;
    accent: string;
  };

  let digest = $state<WeeklyDigest>(EMPTY_DIGEST);
  let loading = $state(true);
  let hasLoaded = $state(false);
  let refreshing = $state(false);
  let errorMessage = $state('');
  let statusAnnouncement = $state('');
  let selectedDays = $state(7);
  let showAll = $state(false);
  let allQuery = $state('');
  let activeFeedId = $state<string | null>(null);
  let activeFeedTitle = $state('');
  let activeClusterFilter = $state<{
    title: string;
    articleIds: string[];
  } | null>(null);
  let includedPagination = $state({ key: '', pages: 1 });
  let requestId = 0;
  let abortController: AbortController | null = null;
  let usingCachedFallback = $state(false);
  let fallbackWindowNotice = $state<{
    requestedDays: number;
    loadedDays: number;
  } | null>(null);
  const openCachedArticle = getContext<
    ((article: OfflineArticle) => Promise<void>) | undefined
  >('openCachedArticle');

  function offlineScope(): string {
    return String(pageStore.data.userId || 'admin');
  }

  const digestSource = $derived(
    validateStreamOrigin(`${pageStore.url.pathname}${pageStore.url.search}`) ??
      '/digest',
  );

  function digestArticleHref(articleId: string): string {
    return buildReaderArticleHref(articleId, {
      mode: 'app',
      from: digestSource,
    });
  }

  function writeDigestSectionQueue(sectionIds: readonly string[]): void {
    try {
      const serialized = serializeReaderQueue({
        ids: deduplicateArticleIds(sectionIds),
        source: digestSource,
        pagination: null,
      });
      if (serialized) {
        sessionStorage.setItem(READER_QUEUE_STORAGE_KEY, serialized);
      }
    } catch {
      // Direct reader navigation still works without session storage.
    }
  }

  async function openDigestArticle(
    event: MouseEvent,
    article: {
      id: string;
      feed_id?: string | null;
      url: string;
      title: string;
      feed_title?: string | null;
      published_at?: number | null;
      fetched_at?: number | null;
      read?: boolean | number;
      saved?: boolean | number;
      hidden?: boolean | number;
    },
    sectionIds: readonly string[],
  ) {
    writeDigestSectionQueue(sectionIds);
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    if (
      (usingCachedFallback || navigator.onLine === false) &&
      openCachedArticle
    ) {
      event.preventDefault();
      const cached = await getCachedArticles(offlineScope()).catch(() => []);
      const found = cached.find((item) => item.id === article.id);
      await openCachedArticle(
        found ?? {
          id: article.id,
          ...(article.feed_id ? { feed_id: article.feed_id } : {}),
          url: article.url,
          title: article.title,
          feed_title: article.feed_title ?? null,
          published_at: article.published_at ?? null,
          fetched_at: article.fetched_at ?? null,
          read: isTrue(article.read),
          saved: isTrue(article.saved),
          hidden: isTrue(article.hidden),
        },
      );
    }
  }

  function renderDigestMarkdown(text: string | null | undefined): string {
    if (!text) return '';
    const html = formatContent(text).trim();
    const singleParagraph = html.match(/^<p>([\s\S]*?)<\/p>$/i);
    if (
      singleParagraph &&
      !/<\/?(?:p|ul|ol|li|blockquote|pre|table|div)\b/i.test(singleParagraph[1])
    ) {
      return singleParagraph[1];
    }
    return html;
  }

  const rankedStories = $derived.by<RankedStory[]>(() => {
    const groups = [
      {
        section: 'Top signal',
        accent: 'var(--color-primary-300)',
        stories: digest.briefing?.topSignal || digest.topStories || [],
      },
      {
        section: 'Worth your time',
        accent: 'var(--color-secondary-300)',
        stories: digest.briefing?.worthYourTime || digest.missedStories || [],
      },
      {
        section: 'What changed',
        accent: 'var(--color-warning-300)',
        stories: digest.briefing?.whatChanged || [],
      },
    ];
    const seen: Record<string, true> = Object.create(null);
    const result: RankedStory[] = [];
    for (const group of groups) {
      for (const story of group.stories) {
        if (seen[story.article.id]) continue;
        seen[story.article.id] = true;
        result.push({ ...story, section: group.section, accent: group.accent });
      }
    }
    return result;
  });

  const rankedStoryIds = $derived(
    rankedStories.map((story) => story.article.id),
  );

  function formatFeedTitle(
    value: string | null | undefined,
    fallback = 'Unknown feed',
  ): string {
    return value?.trim() || fallback;
  }

  function formatWindowOptionLabel(days: number): string {
    return days === 1 ? 'Past day' : `Past ${days} days`;
  }

  const windowOptions = $derived.by<number[]>(() => {
    const values: number[] = [...PRESET_WINDOW_DAYS];
    for (const candidate of [selectedDays, hasLoaded ? digest.windowDays : 0]) {
      if (
        Number.isInteger(candidate) &&
        candidate >= 1 &&
        !values.includes(candidate)
      ) {
        values.push(candidate);
      }
    }
    values.sort((a, b) => a - b);
    return values;
  });

  const retainedArticleCount = $derived(digest.allArticles.length);
  const hasBoundedArticleSet = $derived(
    digest.totalArticles > retainedArticleCount,
  );

  const displayedActiveFeeds = $derived.by(() => {
    if (!usingCachedFallback && !hasBoundedArticleSet) {
      return digest.activeFeeds.filter((feed) => feed.count > 0);
    }
    const countsByFeed: Record<string, number> = Object.create(null);
    const titlesByFeed: Record<string, string> = Object.create(null);
    for (const article of digest.allArticles) {
      if (!article.feed_id) continue;
      countsByFeed[article.feed_id] = (countsByFeed[article.feed_id] || 0) + 1;
      if (!titlesByFeed[article.feed_id] && article.feed_title?.trim()) {
        titlesByFeed[article.feed_id] = article.feed_title.trim();
      }
    }
    const seen: Record<string, true> = Object.create(null);
    const result: Array<{ feedId: string; title: string; count: number }> = [];
    for (const feed of digest.activeFeeds) {
      const count = countsByFeed[feed.feedId] || 0;
      if (count <= 0 || seen[feed.feedId]) continue;
      seen[feed.feedId] = true;
      result.push({
        feedId: feed.feedId,
        title: formatFeedTitle(feed.title, 'Unknown Feed'),
        count,
      });
    }
    for (const feedId of Object.keys(countsByFeed)) {
      if (seen[feedId] || countsByFeed[feedId] <= 0) continue;
      seen[feedId] = true;
      result.push({
        feedId,
        title: titlesByFeed[feedId] || 'Unknown Feed',
        count: countsByFeed[feedId],
      });
    }
    return result.sort(
      (a, b) =>
        b.count - a.count ||
        a.title.localeCompare(b.title) ||
        a.feedId.localeCompare(b.feedId),
    );
  });

  const visibleHistory = $derived(
    digest.history.filter((item) => item.totalArticles > 0),
  );

  const activeFeedLabel = $derived.by(() => {
    if (!activeFeedId) return '';
    const matched =
      displayedActiveFeeds.find((feed) => feed.feedId === activeFeedId) ??
      digest.activeFeeds.find((feed) => feed.feedId === activeFeedId);
    return formatFeedTitle(matched?.title || activeFeedTitle);
  });

  const isAllListVisible = $derived(showAll);

  const filteredAllArticles = $derived.by(() => {
    const query = allQuery.trim().toLowerCase();
    const clusterIds: Record<string, true> | null = activeClusterFilter
      ? Object.create(null)
      : null;
    if (clusterIds && activeClusterFilter) {
      for (const id of activeClusterFilter.articleIds) {
        clusterIds[id] = true;
      }
    }

    return digest.allArticles.filter((article) => {
      if (clusterIds && !clusterIds[article.id]) return false;
      if (activeFeedId !== null && article.feed_id !== activeFeedId) {
        return false;
      }
      if (!query) return true;
      return `${article.title} ${article.feed_title || ''}`
        .toLowerCase()
        .includes(query);
    });
  });

  const filteredAllArticleIds = $derived(
    filteredAllArticles.map((article) => article.id),
  );

  const includedSliceKey = $derived(
    `${selectedDays}\u0000${isAllListVisible ? '1' : '0'}\u0000${allQuery}\u0000${activeFeedId ?? ''}\u0000${activeClusterFilter ? `${activeClusterFilter.title}:${activeClusterFilter.articleIds.join(',')}` : ''}`,
  );

  const visibleIncludedLimit = $derived(
    (includedPagination.key === includedSliceKey
      ? includedPagination.pages
      : 1) * INCLUDED_PAGE_SIZE,
  );

  const visibleAllArticles = $derived(
    filteredAllArticles.slice(0, visibleIncludedLimit),
  );

  const remainingIncludedCount = $derived(
    Math.max(0, filteredAllArticles.length - visibleAllArticles.length),
  );

  function resetIncludedPagination() {
    includedPagination = { key: '', pages: 1 };
  }

  function showMoreIncludedArticles() {
    const currentPages =
      includedPagination.key === includedSliceKey
        ? includedPagination.pages
        : 1;
    includedPagination = {
      key: includedSliceKey,
      pages: currentPages + 1,
    };
  }

  function isTrue(value: boolean | number | undefined): boolean {
    return value === true || value === 1;
  }
  function articleDate(article: DigestArticle): number {
    return article.published_at || article.fetched_at || Date.now();
  }
  function timeAgo(date: number): string {
    const seconds = Math.max(0, Math.floor((Date.now() - date) / 1000));
    if (seconds < 60) return 'just now';
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
    if (seconds < 2592000) return `${Math.floor(seconds / 86400)}d ago`;
    return new Date(date).toLocaleDateString();
  }
  function windowLabel(value: number): string {
    return new Date(value).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
    });
  }
  function formatError(value: unknown): string {
    return value instanceof Error
      ? value.message
      : typeof value === 'string'
        ? value
        : 'Unable to load the calm daily briefing.';
  }

  function briefingFromLegacy(data: WeeklyDigest): WeeklyDigest {
    const activeFeeds = (data.activeFeeds || []).map((feed, index) => ({
      ...feed,
      title: formatFeedTitle(feed.title, 'Unknown Feed'),
      feedId:
        typeof feed.feedId === 'string' && feed.feedId.trim().length > 0
          ? feed.feedId
          : `${feed.title}-${index}`,
    }));
    const synthesisStatus = inferDigestSynthesisStatus(data);
    if (data.briefing) {
      return {
        ...data,
        activeFeeds,
        aiEnabled: Boolean(data.aiEnabled),
        aiGenerated: Boolean(data.aiGenerated),
        synthesisStatus,
      };
    }
    return {
      ...data,
      activeFeeds,
      aiEnabled: Boolean(data.aiEnabled),
      aiGenerated: Boolean(data.aiGenerated),
      synthesisStatus,
      briefing: {
        headline: data.headline,
        summary: data.summary,
        topSignal: data.topStories || [],
        worthYourTime: data.missedStories || [],
        whatChanged: [],
        uncertainty: [],
      },
      inclusionCounts: data.inclusionCounts || {
        ...EMPTY_DIGEST_INCLUSION_COUNTS,
      },
      allArticles: data.allArticles || [],
      history: data.history || [],
      deduplicatedArticles: data.deduplicatedArticles || data.totalArticles,
    };
  }

  function storyClusterLabel(story: DigestStory): string | null {
    if (story.sourceCount > 1) {
      return `${story.sourceCount} sources`;
    }
    if (story.relatedArticleIds.length > 1) {
      return `${story.relatedArticleIds.length} related`;
    }
    return null;
  }

  function filterByCluster(story: DigestStory) {
    resetIncludedPagination();
    activeFeedId = null;
    activeFeedTitle = '';
    activeClusterFilter = {
      title: story.article.title,
      articleIds:
        story.relatedArticleIds.length > 0
          ? story.relatedArticleIds
          : [story.article.id],
    };
    showAll = true;
    document
      .getElementById('all-included')
      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function filterBySource(
    feedId: string | null | undefined,
    feedTitle = 'Unknown feed',
  ) {
    resetIncludedPagination();
    activeClusterFilter = null;
    if (typeof feedId === 'string' && feedId.trim().length > 0) {
      activeFeedId = feedId;
      activeFeedTitle = formatFeedTitle(feedTitle);
    } else {
      activeFeedId = null;
      activeFeedTitle = '';
      allQuery = formatFeedTitle(feedTitle);
    }
    showAll = true;
    document
      .getElementById('all-included')
      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function clearClusterFilter() {
    resetIncludedPagination();
    activeClusterFilter = null;
  }

  function clearSourceFilter() {
    resetIncludedPagination();
    activeFeedId = null;
    activeFeedTitle = '';
  }

  function clearQueryFilter() {
    resetIncludedPagination();
    allQuery = '';
  }

  function clearIncludedFilters() {
    resetIncludedPagination();
    activeClusterFilter = null;
    activeFeedId = null;
    activeFeedTitle = '';
    allQuery = '';
  }

  function revalidateIncludedFilters(nextDigest: WeeklyDigest) {
    const articleIds: Record<string, true> = Object.create(null);
    const feedIds: Record<string, true> = Object.create(null);
    for (const article of nextDigest.allArticles) {
      articleIds[article.id] = true;
      if (article.feed_id) feedIds[article.feed_id] = true;
    }

    if (activeFeedId !== null) {
      if (!feedIds[activeFeedId]) {
        activeFeedId = null;
        activeFeedTitle = '';
      } else {
        const matchedFeed = nextDigest.activeFeeds.find(
          (feed) => feed.feedId === activeFeedId,
        );
        if (matchedFeed?.title) {
          activeFeedTitle = formatFeedTitle(matchedFeed.title);
        }
      }
    }

    if (activeClusterFilter !== null) {
      const matchedClusterIds = activeClusterFilter.articleIds.filter(
        (id) => articleIds[id],
      );
      if (matchedClusterIds.length === 0) {
        activeClusterFilter = null;
      } else {
        activeClusterFilter = {
          title: activeClusterFilter.title,
          articleIds: matchedClusterIds,
        };
      }
    }
  }

  function isAuthoritativeBriefingPayload(
    payload: Partial<WeeklyDigest> | null | undefined,
  ): boolean {
    if (!payload) return false;
    const status = inferDigestSynthesisStatus(payload);
    return status === 'ai' || status === 'heuristic';
  }

  function getCachedDigestTimestamp(item: CachedDigest): number {
    const payload = item.payload as Partial<WeeklyDigest> | null | undefined;
    if (
      typeof payload?.generatedAt === 'number' &&
      Number.isFinite(payload.generatedAt)
    ) {
      return payload.generatedAt;
    }
    if (
      typeof item.generatedAt === 'number' &&
      Number.isFinite(item.generatedAt)
    ) {
      return item.generatedAt;
    }
    return item.updatedAt || 0;
  }

  function compareCachedBriefings(a: CachedDigest, b: CachedDigest): number {
    const payloadA = a.payload as Partial<WeeklyDigest> | null | undefined;
    const payloadB = b.payload as Partial<WeeklyDigest> | null | undefined;
    const authDiff =
      Number(isAuthoritativeBriefingPayload(payloadB)) -
      Number(isAuthoritativeBriefingPayload(payloadA));
    if (authDiff !== 0) return authDiff;
    return (
      getCachedDigestTimestamp(b) - getCachedDigestTimestamp(a) ||
      (b.updatedAt || 0) - (a.updatedAt || 0)
    );
  }

  function selectCachedBriefingForWindow(
    cached: readonly CachedDigest[],
    requestedDays: number,
  ): CachedDigest | undefined {
    const matchingWindow = cached
      .filter((item) => {
        const payload = item.payload as Partial<WeeklyDigest> | null;
        return payload?.windowDays === requestedDays;
      })
      .sort(compareCachedBriefings);
    if (matchingWindow.length > 0) return matchingWindow[0];
    return [...cached].sort(compareCachedBriefings)[0];
  }

  async function loadDigest(options: { sync?: boolean; force?: boolean } = {}) {
    const currentRequest = ++requestId;
    const requestedDays = selectedDays;
    abortController?.abort();
    abortController = new AbortController();
    if (!hasLoaded) loading = true;
    else refreshing = true;
    statusAnnouncement = hasLoaded
      ? 'Refreshing briefing.'
      : 'Loading briefing.';
    errorMessage = '';
    try {
      if (options.sync) await syncFeeds({ silent: true });
      const params = new SvelteURLSearchParams({ days: String(requestedDays) });
      if (options.force) params.set('refresh', '1');
      const res = await fetch(`/api/digest?${params.toString()}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.any([
          abortController.signal,
          AbortSignal.timeout(15_000),
        ]),
      });
      if (!res.ok)
        throw new Error(
          res.status === 401 ? 'Unauthorized' : 'Failed to load the briefing.',
        );
      const data = briefingFromLegacy((await res.json()) as WeeklyDigest);
      if (currentRequest !== requestId) return;
      const nextDays = data.windowDays || requestedDays;
      if (data.synthesisStatus !== 'empty' && data.totalArticles > 0) {
        void cacheDigest(offlineScope(), {
          id: `briefing-${nextDays}-${data.generatedAt}`,
          generatedAt: data.generatedAt,
          payload: data as unknown as OfflineJsonValue,
        }).catch(() => undefined);
      }
      usingCachedFallback = false;
      fallbackWindowNotice = null;
      resetIncludedPagination();
      revalidateIncludedFilters(data);
      digest = data;
      selectedDays = nextDays;
      hasLoaded = true;
      if (data.synthesisStatus === 'empty' || data.totalArticles === 0) {
        statusAnnouncement =
          'No eligible stories arrived in the selected window.';
      } else if (data.synthesisStatus === 'fallback') {
        statusAnnouncement = `AI synthesis unavailable; showing heuristic fallback briefing for ${data.totalArticles} eligible stories from ${data.totalFeeds} feeds.`;
        if (options.force) {
          addToast(
            'AI synthesis unavailable — showing heuristic fallback briefing.',
            'warning',
          );
        }
      } else if (data.synthesisStatus === 'ai' && data.aiGenerated) {
        statusAnnouncement = `AI briefing ready. ${data.totalArticles} eligible stories from ${data.totalFeeds} feeds.`;
      } else {
        statusAnnouncement = `Heuristic briefing ready (AI disabled). ${data.totalArticles} eligible stories from ${data.totalFeeds} feeds.`;
      }
    } catch (err) {
      if (abortController?.signal.aborted) return;
      if (currentRequest !== requestId) return;
      const cached = await getCachedDigests(offlineScope(), 8).catch(() => []);
      const cachedBriefing = selectCachedBriefingForWindow(
        cached,
        requestedDays,
      );
      if (cachedBriefing) {
        const nextDigest = briefingFromLegacy(
          cachedBriefing.payload as unknown as WeeklyDigest,
        );
        const loadedDays = nextDigest.windowDays || requestedDays;
        resetIncludedPagination();
        revalidateIncludedFilters(nextDigest);
        digest = nextDigest;
        selectedDays = loadedDays;
        usingCachedFallback = true;
        fallbackWindowNotice = { requestedDays, loadedDays };
        hasLoaded = true;
        errorMessage = '';
        statusAnnouncement =
          requestedDays !== loadedDays
            ? `Offline fallback: ${formatWindowOptionLabel(requestedDays)} is not cached; showing cached ${formatWindowOptionLabel(loadedDays)} briefing with ${nextDigest.allArticles.length} cached stories.`
            : `Offline mode: showing cached ${formatWindowOptionLabel(loadedDays)} briefing with ${nextDigest.allArticles.length} cached stories.`;
        return;
      }
      errorMessage = formatError(err);
      statusAnnouncement = '';
    } finally {
      if (currentRequest === requestId) {
        loading = false;
        refreshing = false;
        hasLoaded = true;
      }
    }
  }

  onMount(() => {
    void loadDigest();
    return () => abortController?.abort();
  });
  function handleRefresh() {
    void loadDigest({ force: true });
  }
  function handleWindowChange(event: Event) {
    resetIncludedPagination();
    selectedDays =
      Number((event.currentTarget as HTMLSelectElement).value) || 7;
    void loadDigest();
  }
  function selectHistoryWindow(days: number) {
    resetIncludedPagination();
    selectedDays = days;
    void loadDigest();
  }
</script>

<svelte:head>
  <title>Calm Daily Briefing · Feed Me Maybe</title>
  <meta
    name="description"
    content="A calm, source-grounded briefing from your complete eligible reading set."
  />
</svelte:head>

<p class="sr-only" role="status" aria-live="polite" aria-atomic="true">
  {statusAnnouncement}
</p>

<div class="mx-auto max-w-6xl pb-12" aria-busy={refreshing || loading}>
  <header
    class="mb-8 flex flex-col gap-6 border-b border-surface-200/10 pb-7 md:flex-row md:items-end md:justify-between"
  >
    <div class="min-w-0">
      <div
        class="mb-3 flex items-center gap-2 text-xs font-bold uppercase tracking-[0.2em] text-primary-300"
      >
        <span
          class="inline-block h-2 w-2 rounded-full bg-primary-300 shadow-[0_0_18px_var(--color-primary-300)]"
        ></span>Calm Daily Briefing
      </div>
      <h1
        class="max-w-3xl text-3xl font-semibold tracking-tight text-surface-50 md:text-5xl"
      >
        {digest.briefing?.headline || digest.headline}
      </h1>
      {#if hasLoaded && !errorMessage}
        <p
          class="mt-3 max-w-2xl text-sm leading-relaxed text-surface-300 md:text-base"
        >
          {windowLabel(digest.windowStart)} – {windowLabel(digest.windowEnd)} · {digest.totalFeeds}
          {digest.totalFeeds === 1 ? 'feed' : 'feeds'} · {digest.totalArticles}
          eligible {digest.totalArticles === 1
            ? 'story'
            : 'stories'}{hasBoundedArticleSet
            ? ` · ${retainedArticleCount} cached offline`
            : ''}
        </p>
      {:else}
        <p
          class="mt-3 max-w-2xl text-sm leading-relaxed text-surface-300 md:text-base"
        >
          {formatWindowOptionLabel(selectedDays)}
        </p>
      {/if}
    </div>
    <div class="flex flex-wrap items-center gap-2">
      <label class="sr-only" for="briefing-window">Briefing window</label
      ><select
        id="briefing-window"
        class="input min-w-32"
        bind:value={
          () => String(selectedDays),
          (nextValue) => {
            selectedDays = Number(nextValue) || 7;
          }
        }
        onchange={handleWindowChange}
        >{#each windowOptions as days (days)}<option
            value={String(days)}
            selected={selectedDays === days}
            >{formatWindowOptionLabel(days)}</option
          >{/each}</select
      ><button
        type="button"
        class="btn preset-filled-surface-200-800"
        onclick={handleRefresh}
        disabled={refreshing}
        aria-busy={refreshing}
        aria-label="Refresh briefing"
        >{#if refreshing}<span
            class="inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent"
          ></span>{:else}Refresh{/if}</button
      >
    </div>
  </header>

  {#if loading && !hasLoaded}
    <LoadingState
      label="Loading briefing"
      announce={false}
      contentClass="space-y-6"
    >
      <div class="animate-pulse space-y-3 pt-2">
        <div class="h-3 w-32 rounded-full bg-surface-200/15"></div>
        <div class="h-10 w-3/4 rounded-sm bg-surface-200/15"></div>
        <div class="h-5 w-full max-w-2xl rounded-sm bg-surface-200/10"></div>
      </div>
      <div class="grid gap-4 lg:grid-cols-3">
        {#each [1, 2, 3] as item (item)}<div
            class="animate-pulse rounded-2xl border border-surface-200/10 bg-surface-900/25 p-5"
          >
            <div class="h-3 w-24 rounded bg-surface-200/10"></div>
            <div class="mt-5 h-6 w-full rounded bg-surface-200/10"></div>
            <div class="mt-3 h-4 w-5/6 rounded bg-surface-200/10"></div>
            <div class="mt-2 h-4 w-2/3 rounded bg-surface-200/10"></div>
          </div>{/each}
      </div>
    </LoadingState>
  {:else if errorMessage}
    <div class="glass-card mt-6 p-8 text-center">
      <p class="mb-2 text-lg font-medium text-surface-100">
        Briefing unavailable
      </p>
      <p class="section-subtitle" role="alert">{errorMessage}</p>
      <button
        type="button"
        class="btn preset-filled-surface-200-800 mt-6"
        onclick={handleRefresh}>Retry</button
      >
    </div>
  {:else}
    {#if usingCachedFallback}
      <div
        data-offline-banner
        class="mb-6 flex flex-col gap-2 rounded-2xl border border-secondary-400/30 bg-secondary-500/10 p-4 text-sm text-surface-100 sm:flex-row sm:items-center sm:justify-between"
        role="status"
      >
        <div class="flex items-start gap-3">
          <span
            class="mt-0.5 inline-flex flex-none items-center rounded-full bg-secondary-500/20 px-2.5 py-0.5 text-xs font-bold uppercase tracking-wider text-secondary-200"
          >
            {fallbackWindowNotice &&
            fallbackWindowNotice.requestedDays !==
              fallbackWindowNotice.loadedDays
              ? 'Cross-window fallback'
              : 'Offline cache'}
          </span>
          <p class="leading-relaxed text-surface-200">
            {#if fallbackWindowNotice && fallbackWindowNotice.requestedDays !== fallbackWindowNotice.loadedDays}
              Offline fallback: <strong
                >{formatWindowOptionLabel(
                  fallbackWindowNotice.requestedDays,
                )}</strong
              >
              is not cached on this device. Showing cached
              <strong
                >{formatWindowOptionLabel(
                  fallbackWindowNotice.loadedDays,
                )}</strong
              >
              briefing instead ({retainedArticleCount}{hasBoundedArticleSet
                ? ` of ${digest.totalArticles} full-window`
                : ''}
              {retainedArticleCount === 1 ? 'story' : 'stories'} retained offline).
            {:else}
              Offline mode: showing cached <strong
                >{formatWindowOptionLabel(selectedDays)}</strong
              >
              briefing saved {timeAgo(digest.generatedAt)} ({retainedArticleCount}{hasBoundedArticleSet
                ? ` of ${digest.totalArticles} full-window`
                : ''}
              {retainedArticleCount === 1 ? 'story' : 'stories'} retained offline).
            {/if}
          </p>
        </div>
      </div>
    {/if}

    {#if digest.totalArticles > 0 && (digest.synthesisStatus === 'fallback' || digest.synthesisStatus === 'heuristic')}
      <div
        class="mb-6 flex flex-col gap-2 rounded-2xl border border-warning-400/25 bg-warning-500/10 p-4 text-sm text-surface-100 sm:flex-row sm:items-center sm:justify-between"
        role="status"
      >
        <div class="flex items-start gap-3">
          <span
            class="mt-0.5 inline-flex flex-none items-center rounded-full bg-warning-500/20 px-2.5 py-0.5 text-xs font-bold uppercase tracking-wider text-warning-300"
          >
            {digest.synthesisStatus === 'fallback'
              ? 'Heuristic fallback'
              : 'Heuristic mode'}
          </span>
          <p class="leading-relaxed text-surface-200">
            {#if digest.synthesisStatus === 'fallback'}
              AI synthesis was unavailable or rate-limited for this window.
              Showing a deterministic briefing grouped by ranking score and
              topic overlap.
            {:else}
              AI synthesis is turned off. Showing a deterministic briefing
              grouped by ranking score and topic overlap.
            {/if}
          </p>
        </div>
        {#if digest.synthesisStatus === 'heuristic'}
          <a
            href="/settings/ai"
            class="inline-flex min-h-7 flex-none items-center text-xs font-semibold text-primary-300 underline underline-offset-4 hover:text-primary-200"
          >
            Configure AI →
          </a>
        {/if}
      </div>
    {/if}

    <section
      class="mb-8 overflow-hidden rounded-3xl border border-primary-400/20 p-6 shadow-[0_20px_80px_color-mix(in_oklch,var(--color-primary-500)_8%,transparent)] md:p-8"
      style="background: radial-gradient(circle at 0% 0%, color-mix(in oklch, var(--color-primary-500) 16%, transparent), transparent 52%), color-mix(in oklch, var(--color-surface-900) 65%, transparent);"
    >
      <div
        class="flex flex-col gap-6 lg:flex-row lg:items-start lg:justify-between"
      >
        <div class="max-w-3xl">
          <div
            class="mb-3 text-xs font-bold uppercase tracking-[0.18em] text-primary-300"
          >
            The short version
          </div>
          <div
            class="text-lg leading-relaxed text-surface-50 md:text-2xl md:leading-snug [&_a]:text-primary-300 [&_a]:underline [&_ul]:mt-2 [&_ul]:list-disc [&_ul]:pl-5"
          >
            <!-- eslint-disable-next-line svelte/no-at-html-tags -->
            {@html renderDigestMarkdown(
              digest.briefing?.summary ||
                digest.summary ||
                'A quiet readout of what mattered across your feeds.',
            )}
          </div>
        </div>
        <div
          class="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4 lg:min-w-[24rem]"
        >
          <div
            class="rounded-2xl border border-surface-200/10 bg-surface-950/20 p-3"
          >
            <div class="text-surface-300">Eligible</div>
            <div class="mt-1 text-xl font-semibold text-surface-50">
              {digest.inclusionCounts.eligibleArticles}
            </div>
          </div>
          <div
            class="rounded-2xl border border-surface-200/10 bg-surface-950/20 p-3"
          >
            <div class="text-surface-300">Read</div>
            <div class="mt-1 text-xl font-semibold text-surface-50">
              {digest.inclusionCounts.read}
            </div>
          </div>
          <div
            class="rounded-2xl border border-surface-200/10 bg-surface-950/20 p-3"
          >
            <div class="text-surface-300">Unread</div>
            <div class="mt-1 text-xl font-semibold text-secondary-300">
              {digest.inclusionCounts.unread}
            </div>
          </div>
          <div
            class="rounded-2xl border border-surface-200/10 bg-surface-950/20 p-3"
          >
            <div class="text-surface-300">Grouped</div>
            <div class="mt-1 text-xl font-semibold text-warning-300">
              {digest.inclusionCounts.deduplicatedArticles}
            </div>
          </div>
        </div>
      </div>
      <div
        class="mt-6 flex flex-wrap gap-2 text-[11px] font-semibold uppercase tracking-wider text-surface-300"
      >
        <span
          class="rounded-full px-3 py-1.5 {digest.aiGenerated
            ? 'bg-primary-500/15 text-primary-300'
            : digest.synthesisStatus === 'fallback' && digest.totalArticles > 0
              ? 'bg-warning-500/15 text-warning-300'
              : 'bg-surface-200/10 text-surface-300'}"
        >
          {digest.aiGenerated
            ? 'AI synthesized'
            : digest.synthesisStatus === 'empty' || digest.totalArticles === 0
              ? 'Quiet window'
              : digest.synthesisStatus === 'fallback'
                ? 'Heuristic fallback'
                : 'Heuristic briefing'}
        </span><span
          class="rounded-full bg-success-500/10 px-3 py-1.5 text-success-300"
          >Read + unread processed</span
        ><span
          class="rounded-full bg-primary-500/10 px-3 py-1.5 text-primary-300"
          >{digest.inclusionCounts.hiddenRead} hidden read included</span
        >{#if digest.inclusionCounts.duplicateArticles > 0}<span
            class="rounded-full bg-warning-500/10 px-3 py-1.5 text-warning-300"
            >{digest.inclusionCounts.duplicateArticles} related duplicates grouped</span
          >{/if}{#if digest.cacheHit}<span
            class="rounded-full bg-surface-200/10 px-3 py-1.5"
            >Cached · {timeAgo(digest.generatedAt)}</span
          >{:else}<span class="rounded-full bg-surface-200/10 px-3 py-1.5"
            >Updated {timeAgo(digest.generatedAt)}</span
          >{/if}
      </div>
      {#if digest.takeaways.length > 0}<div
          class="mt-6 grid gap-3 border-t border-surface-200/10 pt-5 md:grid-cols-3"
        >
          {#each digest.takeaways.slice(0, 3) as item, i (`${i}-${item}`)}<div
              class="flex gap-2 text-sm leading-relaxed text-surface-200"
            >
              <span
                class="mt-2 h-1.5 w-1.5 flex-none rounded-full bg-primary-300"
              ></span>
              <div
                class="[&_a]:text-primary-300 [&_a]:underline [&_ul]:list-disc [&_ul]:pl-4"
              >
                <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                {@html renderDigestMarkdown(item)}
              </div>
            </div>{/each}
        </div>{/if}
    </section>

    {#if digest.briefing?.uncertainty?.length > 0}<details
        class="mb-8 rounded-2xl border border-warning-400/20 bg-warning-500/5 p-4"
      >
        <summary
          class="flex min-h-7 cursor-pointer items-center text-sm font-semibold text-warning-300"
        >
          Notes about uncertainty ({digest.briefing.uncertainty.length})
        </summary>
        <div class="mt-3 space-y-1.5 text-sm leading-relaxed text-surface-200">
          {#each digest.briefing.uncertainty as note, i (`${i}-${note}`)}
            <div class="[&_a]:text-primary-300 [&_a]:underline">
              <!-- eslint-disable-next-line svelte/no-at-html-tags -->
              {@html renderDigestMarkdown(note)}
            </div>
          {/each}
        </div>
      </details>{/if}

    {#if digest.totalArticles === 0}
      <div class="glass-card p-10 text-center">
        <p class="mb-2 text-lg font-medium text-surface-100">
          Nothing needs your attention yet
        </p>
        <p class="section-subtitle">
          No eligible articles arrived in the selected window. Rejected,
          thumbs-down, and hidden-unread items stay out of the briefing.
        </p>
      </div>
    {:else}
      <div
        class="grid gap-8 lg:grid-cols-[minmax(0,1.55fr)_minmax(18rem,0.75fr)]"
      >
        <section class="min-w-0" aria-labelledby="start-here">
          <div class="mb-4 flex items-end justify-between gap-4">
            <div>
              <div
                class="mb-1 text-[11px] font-bold uppercase tracking-[0.18em] text-primary-300"
              >
                Start here
              </div>
              <h2
                id="start-here"
                class="text-2xl font-semibold tracking-tight text-surface-50"
              >
                Recommended reading
              </h2>
            </div>
            <span class="text-xs text-surface-300"
              >{rankedStories.length} stories</span
            >
          </div>
          {#if rankedStories.length > 0}<div class="space-y-3">
              {#each rankedStories as story, index (story.article.id)}<article
                  class="group rounded-2xl border border-surface-200/10 bg-surface-900/25 p-4 transition duration-300 hover:-translate-y-0.5 hover:border-primary-300/35 hover:bg-surface-900/45 md:p-5"
                >
                  <div class="flex gap-4">
                    <div
                      class="flex h-8 w-8 flex-none items-center justify-center rounded-xl bg-surface-200/10 text-xs font-bold"
                      style="color: {story.accent};"
                    >
                      {String(index + 1).padStart(2, '0')}
                    </div>
                    <div class="min-w-0 flex-1">
                      <div
                        class="mb-1 flex flex-wrap items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-surface-300"
                      >
                        <span style="color: {story.accent};"
                          >{story.section}</span
                        ><span>·</span><button
                          type="button"
                          class="inline-flex min-h-6 items-center rounded px-1.5 py-0.5 text-left transition hover:bg-surface-200/10 hover:text-primary-200"
                          aria-label="{formatFeedTitle(
                            story.article.feed_title,
                          )}, filter included stories by source"
                          onclick={() =>
                            filterBySource(
                              story.article.feed_id,
                              formatFeedTitle(story.article.feed_title),
                            )}
                          >{formatFeedTitle(story.article.feed_title)}</button
                        ><span>·</span><span
                          >{timeAgo(articleDate(story.article))}</span
                        ><span
                          class="rounded-full bg-surface-200/10 px-2 py-0.5"
                          >{story.status}</span
                        >{#if storyClusterLabel(story)}<button
                            type="button"
                            data-cluster-filter
                            class="inline-flex min-h-6 items-center rounded-full bg-primary-500/10 px-2.5 py-0.5 text-primary-300 transition hover:bg-primary-500/20"
                            aria-label="{storyClusterLabel(
                              story,
                            )}, show {Math.max(
                              story.relatedArticleIds.length,
                              story.sourceCount,
                            )} clustered stories for {story.article.title}"
                            onclick={() => filterByCluster(story)}
                            >{storyClusterLabel(story)}</button
                          >{/if}
                      </div>
                      <a
                        href={digestArticleHref(story.article.id)}
                        onauxclick={(e) => {
                          if (e.button === 1) {
                            writeDigestSectionQueue(rankedStoryIds);
                          }
                        }}
                        onclick={(e) =>
                          void openDigestArticle(
                            e,
                            story.article,
                            rankedStoryIds,
                          )}
                        class="block min-h-7 py-0.5 text-base font-semibold leading-snug text-surface-50 underline decoration-transparent underline-offset-4 transition group-hover:decoration-primary-300/50 md:text-lg"
                        >{story.article.title}</a
                      >{#if story.reason}<div
                          class="mt-2 text-sm leading-relaxed text-surface-300 [&_a]:text-primary-300 [&_a]:underline [&_ul]:list-disc [&_ul]:pl-4"
                        >
                          <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                          {@html renderDigestMarkdown(story.reason)}
                        </div>{/if}{#if story.uncertainty}<div
                          class="mt-2 text-xs leading-relaxed text-warning-300 [&_a]:text-primary-300 [&_a]:underline"
                        >
                          <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                          Uncertainty: {@html renderDigestMarkdown(
                            story.uncertainty,
                          )}
                        </div>{/if}
                      <div
                        class="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs"
                      >
                        <a
                          href={story.article.url}
                          target="_blank"
                          rel="noreferrer"
                          aria-label="Open source for {story.article.title}"
                          class="inline-flex min-h-6 items-center gap-1 py-1 text-primary-300 underline decoration-primary-400/30 underline-offset-2 hover:text-primary-200"
                          ><span>Open source</span><span aria-hidden="true"
                            >↗</span
                          ></a
                        >{#if isTrue(story.article.saved)}<span
                            class="text-success-300">Saved</span
                          >{/if}{#if isTrue(story.article.read)}<span
                            class="text-surface-300">Read</span
                          >{:else}<span class="text-secondary-300">Unread</span
                          >{/if}
                      </div>
                    </div>
                  </div>
                </article>{/each}
            </div>{:else}<div
              class="rounded-2xl border border-dashed border-surface-200/15 p-5 text-sm text-surface-300"
            >
              No recommended stories for the selected window.
            </div>{/if}
        </section>

        <aside class="space-y-8" aria-label="Themes and source coverage">
          <details
            class="rounded-2xl border border-surface-200/10 bg-surface-900/20 p-5"
          >
            <summary
              class="flex min-h-7 cursor-pointer items-center text-lg font-semibold text-surface-50"
            >
              Related themes <span
                class="ml-1 text-xs font-normal text-surface-300"
                >({digest.themes.length})</span
              >
            </summary>
            <div class="mt-4 space-y-4">
              {#each digest.themes as theme (theme.name)}<div>
                  <div class="text-sm font-semibold text-surface-100">
                    {theme.name}
                  </div>
                  <div
                    class="mt-1 text-xs leading-relaxed text-surface-300 [&_a]:text-primary-300 [&_a]:underline"
                  >
                    <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                    {@html renderDigestMarkdown(theme.summary)}
                  </div>
                  <div class="mt-2 space-y-1.5">
                    {#each theme.articles.slice(0, 3) as article (article.id)}<a
                        href={digestArticleHref(article.id)}
                        onauxclick={(e) => {
                          if (e.button === 1) {
                            writeDigestSectionQueue(
                              theme.articles.slice(0, 3).map((item) => item.id),
                            );
                          }
                        }}
                        onclick={(e) =>
                          void openDigestArticle(
                            e,
                            article,
                            theme.articles.slice(0, 3).map((item) => item.id),
                          )}
                        class="flex min-h-7 items-center truncate py-1.5 text-xs text-primary-300 hover:text-primary-200"
                        >{article.title}</a
                      >{/each}
                  </div>
                </div>{/each}{#if digest.themes.length === 0}<p
                  class="text-sm text-surface-300"
                >
                  Themes will appear as coverage accumulates.
                </p>{/if}
            </div>
          </details>
          <details
            class="rounded-2xl border border-surface-200/10 bg-surface-900/20 p-5"
          >
            <summary
              class="flex min-h-7 cursor-pointer items-center text-lg font-semibold text-surface-50"
            >
              Sources <span class="ml-1 text-xs font-normal text-surface-300"
                >({displayedActiveFeeds.length})</span
              >
            </summary>
            {#if hasBoundedArticleSet || (usingCachedFallback && displayedActiveFeeds.length < digest.totalFeeds)}
              <p class="mt-2 text-xs text-surface-400">
                Showing {retainedArticleCount} cached {retainedArticleCount ===
                1
                  ? 'story'
                  : 'stories'} across {displayedActiveFeeds.length}
                of {digest.totalFeeds} full-window {digest.totalFeeds === 1
                  ? 'feed'
                  : 'feeds'}.
              </p>
            {/if}
            <div class="mt-4 max-h-72 space-y-1.5 overflow-y-auto pr-1">
              {#each displayedActiveFeeds as feed (feed.feedId)}
                <button
                  type="button"
                  class="flex min-h-7 w-full items-center justify-between gap-3 rounded-lg px-2 py-1.5 text-left text-sm transition hover:bg-surface-200/10 {activeFeedId ===
                  feed.feedId
                    ? 'bg-primary-500/15 text-primary-200'
                    : ''}"
                  aria-pressed={activeFeedId === feed.feedId}
                  aria-label="{feed.title}, filter included stories by source ({feed.count} {feed.count ===
                  1
                    ? 'story'
                    : 'stories'})"
                  onclick={() => filterBySource(feed.feedId, feed.title)}
                >
                  <span
                    class="truncate {activeFeedId === feed.feedId
                      ? 'font-medium text-primary-200'
                      : 'text-surface-200'}">{feed.title}</span
                  ><span
                    aria-hidden="true"
                    class="flex-none rounded-full bg-surface-200/10 px-2 py-0.5 text-xs text-surface-300"
                    >{feed.count}</span
                  >
                </button>
              {/each}
            </div>
          </details>
          {#if visibleHistory.length > 0}<details
              class="rounded-2xl border border-surface-200/10 bg-surface-900/20 p-5"
            >
              <summary
                class="flex min-h-7 cursor-pointer items-center text-lg font-semibold text-surface-50"
              >
                Briefing history <span
                  class="ml-1 text-xs font-normal text-surface-300"
                  >({visibleHistory.length})</span
                >
              </summary>
              <div class="mt-4 space-y-1.5">
                {#each visibleHistory.slice(0, 5) as item (`${item.windowDays}-${item.generatedAt}-${item.signature}`)}<button
                    type="button"
                    data-history-window={item.windowDays}
                    class="flex min-h-7 w-full items-start justify-between gap-3 rounded-lg px-2 py-1.5 text-left text-xs transition hover:bg-surface-200/10 {selectedDays ===
                    item.windowDays
                      ? 'bg-primary-500/15 text-primary-200'
                      : ''}"
                    aria-pressed={selectedDays === item.windowDays}
                    onclick={() => selectHistoryWindow(item.windowDays)}
                  >
                    <div>
                      <div
                        class={selectedDays === item.windowDays
                          ? 'font-medium text-primary-200'
                          : 'text-surface-200'}
                      >
                        {item.headline}
                      </div>
                      <div class="mt-1 text-surface-500">
                        {item.windowDays}d · {item.totalArticles}
                        {item.totalArticles === 1 ? 'story' : 'stories'}
                      </div>
                    </div>
                    <time class="flex-none text-surface-500"
                      >{new Date(item.generatedAt).toLocaleDateString(
                        undefined,
                        { month: 'short', day: 'numeric' },
                      )}</time
                    >
                    <span class="sr-only">
                      — load {formatWindowOptionLabel(item.windowDays)}
                    </span>
                  </button>{/each}
              </div>
            </details>{/if}
        </aside>
      </div>

      <section
        class="mt-12 border-t border-surface-200/10 pt-8"
        aria-labelledby="all-included"
      >
        <div
          class="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between"
        >
          <div>
            <div
              class="mb-1 text-[11px] font-bold uppercase tracking-[0.18em] text-primary-300"
            >
              Full included list
            </div>
            <h2
              id="all-included"
              class="text-2xl font-semibold tracking-tight text-surface-50"
            >
              All included
            </h2>
            <p class="mt-1 text-sm text-surface-300">
              {#if hasBoundedArticleSet}
                Browse {retainedArticleCount} cached stories retained offline from
                {digest.totalArticles} full-window eligible stories, including read
                items and grouped coverage.
              {:else}
                Browse every eligible article used to build this briefing,
                including read items and grouped coverage.
              {/if}
            </p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <label class="sr-only" for="all-included-search"
              >Filter included articles</label
            ><input
              id="all-included-search"
              class="input w-48"
              type="search"
              placeholder="Filter stories"
              bind:value={allQuery}
              oninput={() => {
                resetIncludedPagination();
                if (allQuery.trim().length > 0) showAll = true;
              }}
            /><button
              type="button"
              class="btn preset-outlined-surface-300-700"
              aria-expanded={isAllListVisible}
              onclick={() => {
                resetIncludedPagination();
                showAll = !isAllListVisible;
              }}
              >{isAllListVisible
                ? 'Hide list'
                : `Browse ${retainedArticleCount}`}</button
            >
          </div>
        </div>
        {#if activeClusterFilter || activeFeedId || allQuery.trim()}
          <div
            class="mt-4 flex flex-wrap items-center gap-2 text-xs text-surface-300"
          >
            {#if activeClusterFilter}
              <button
                type="button"
                data-filter-chip="cluster"
                class="inline-flex min-h-6 items-center gap-1.5 rounded-full bg-primary-500/15 px-3 py-1 text-primary-300 transition hover:bg-primary-500/25"
                aria-label="Cluster: {activeClusterFilter.title} ({activeClusterFilter
                  .articleIds.length}), remove cluster filter"
                onclick={clearClusterFilter}
              >
                <span
                  >Cluster: {activeClusterFilter.title} ({activeClusterFilter
                    .articleIds.length})</span
                >
                <span aria-hidden="true">×</span>
              </button>
            {/if}
            {#if activeFeedId}
              <button
                type="button"
                data-filter-chip="source"
                class="inline-flex min-h-6 items-center gap-1.5 rounded-full bg-secondary-500/15 px-3 py-1 text-secondary-300 transition hover:bg-secondary-500/25"
                aria-label="Source: {activeFeedLabel}, remove source filter"
                onclick={clearSourceFilter}
              >
                <span>Source: {activeFeedLabel}</span>
                <span aria-hidden="true">×</span>
              </button>
            {/if}
            {#if allQuery.trim()}
              <button
                type="button"
                data-filter-chip="query"
                class="inline-flex min-h-6 items-center gap-1.5 rounded-full bg-surface-200/10 px-3 py-1 text-surface-200 transition hover:bg-surface-200/20"
                aria-label="Filter: “{allQuery.trim()}”, remove text filter"
                onclick={clearQueryFilter}
              >
                <span>Filter: “{allQuery.trim()}”</span>
                <span aria-hidden="true">×</span>
              </button>
            {/if}
            <button
              type="button"
              data-clear-all-filters
              class="inline-flex min-h-6 items-center rounded px-2 py-0.5 text-primary-300 underline hover:text-primary-200"
              onclick={clearIncludedFilters}
            >
              Clear all
            </button>
          </div>
        {/if}
        {#if isAllListVisible}<div class="mt-5 grid gap-2 md:grid-cols-2">
            {#each visibleAllArticles as article (article.id)}<article
                class="flex items-start gap-3 rounded-xl border border-surface-200/10 bg-surface-900/20 p-3"
              >
                <div class="min-w-0 flex-1">
                  <a
                    href={digestArticleHref(article.id)}
                    onauxclick={(e) => {
                      if (e.button === 1) {
                        writeDigestSectionQueue(filteredAllArticleIds);
                      }
                    }}
                    onclick={(e) =>
                      void openDigestArticle(e, article, filteredAllArticleIds)}
                    class="line-clamp-2 min-h-6 py-0.5 text-sm font-medium text-surface-100 hover:text-primary-200"
                    >{article.title}</a
                  >
                  <div
                    class="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-surface-500"
                  >
                    <span>{formatFeedTitle(article.feed_title)}</span><span
                      >·</span
                    ><span>{timeAgo(articleDate(article))}</span
                    >{#if isTrue(article.read)}<span class="text-surface-300"
                        >read</span
                      >{:else}<span class="text-secondary-300">unread</span
                      >{/if}{#if isTrue(article.hidden)}<span
                        class="text-warning-300">hidden read</span
                      >{/if}
                  </div>
                </div>
                <a
                  href={article.url}
                  target="_blank"
                  rel="noreferrer"
                  aria-label="Open source for {article.title}"
                  class="inline-flex min-h-6 min-w-6 flex-none items-center justify-center text-xs text-primary-300"
                  ><span aria-hidden="true">↗</span></a
                >
              </article>{/each}
          </div>
          {#if remainingIncludedCount > 0}<div
              class="mt-5 flex flex-col items-center justify-between gap-3 rounded-xl border border-surface-200/10 bg-surface-900/20 px-4 py-3 sm:flex-row"
            >
              <p class="text-xs text-surface-300">
                Showing {visibleAllArticles.length} of {filteredAllArticles.length}
                stories
              </p>
              <button
                type="button"
                class="btn preset-outlined-surface-300-700"
                onclick={showMoreIncludedArticles}
              >
                Show {Math.min(INCLUDED_PAGE_SIZE, remainingIncludedCount)} more
              </button>
            </div>{/if}
          {#if filteredAllArticles.length === 0}<p
              class="mt-5 rounded-xl border border-dashed border-surface-200/15 p-5 text-sm text-surface-300"
            >
              No included stories match that filter.
            </p>{/if}{/if}
      </section>
    {/if}
  {/if}
</div>
