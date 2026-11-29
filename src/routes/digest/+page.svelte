<script lang="ts">
  import { getContext, onMount } from 'svelte';
  import { SvelteURLSearchParams } from 'svelte/reactivity';
  import { afterNavigate, goto } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import { syncFeeds } from '#lib/feeds.ts';
  import {
    cacheDigest,
    getCachedArticles,
    getCachedDigests,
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
    type DigestHistoryEntry,
    type WeeklyDigestResult as WeeklyDigest,
    type WeeklyDigestStory as DigestStory,
    type WeeklyDigestTheme as DigestTheme,
  } from '#lib/digest-types.ts';

  const DEFAULT_WINDOW_DAYS = 7;
  const MIN_WINDOW_DAYS = 1;
  const MAX_WINDOW_DAYS = 30;
  const PRESET_WINDOW_DAYS = [1, 3, 7, 14, 30];
  const INCLUDED_PAGE_SIZE = 60;

  function parseWindowDays(url: {
    searchParams: { get(name: string): string | null };
  }): number {
    const raw =
      url.searchParams.get('days') ?? url.searchParams.get('windowDays');
    if (!raw) return DEFAULT_WINDOW_DAYS;
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return DEFAULT_WINDOW_DAYS;
    const parsed = Number(trimmed);
    if (
      !Number.isInteger(parsed) ||
      parsed < MIN_WINDOW_DAYS ||
      parsed > MAX_WINDOW_DAYS
    ) {
      return DEFAULT_WINDOW_DAYS;
    }
    return parsed;
  }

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
  let selectedDays = $state(parseWindowDays(pageStore.url));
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
  const openCachedArticle = getContext<
    ((article: OfflineArticle) => Promise<void>) | undefined
  >('openCachedArticle');

  function offlineScope(): string {
    return String(pageStore.data.userId || 'admin');
  }

  const digestSource = $derived.by(() => {
    const params = new SvelteURLSearchParams(pageStore.url.search);
    params.delete('windowDays');
    params.delete('refresh');
    if (selectedDays === DEFAULT_WINDOW_DAYS) {
      params.delete('days');
    } else {
      params.set('days', String(selectedDays));
    }
    const query = params.toString();
    return (
      validateStreamOrigin(
        `${pageStore.url.pathname}${query ? `?${query}` : ''}`,
      ) ?? '/digest'
    );
  });

  function syncWindowUrl(days: number): void {
    if (typeof window === 'undefined') return;
    const next = new URL(window.location.href);
    next.searchParams.delete('windowDays');
    next.searchParams.delete('refresh');
    if (days === DEFAULT_WINDOW_DAYS) {
      next.searchParams.delete('days');
    } else {
      next.searchParams.set('days', String(days));
    }
    const target = `${next.pathname}${next.search}`;
    const current = `${window.location.pathname}${window.location.search}`;
    if (target !== current) {
      void goto(target, { replace: true, reset: false });
    }
  }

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

  function findCachedDigestArticleMeta(
    cachedDigests: Array<{ payload: OfflineJsonValue }>,
    articleId: string,
  ): {
    author?: string | null;
    summary?: string | null;
    feed_id?: string | null;
    feed_title?: string | null;
  } | null {
    for (const entry of cachedDigests) {
      const payload = entry.payload as Partial<WeeklyDigest> | null;
      if (!payload || typeof payload !== 'object') continue;
      const candidates: Array<Partial<DigestArticle> | undefined> = [
        ...(payload.briefing?.topSignal ?? []).map((s) => s?.article),
        ...(payload.briefing?.worthYourTime ?? []).map((s) => s?.article),
        ...(payload.briefing?.whatChanged ?? []).map((s) => s?.article),
        ...(payload.topStories ?? []).map((s) => s?.article),
        ...(payload.missedStories ?? []).map((s) => s?.article),
        ...(payload.themes ?? []).flatMap((t) => t?.articles ?? []),
        ...(payload.allArticles ?? []),
      ];
      for (const candidate of candidates) {
        if (candidate?.id !== articleId) continue;
        if (
          candidate.author ||
          candidate.summary ||
          candidate.feed_id ||
          candidate.feed_title
        ) {
          return {
            author: candidate.author ?? null,
            summary: candidate.summary ?? null,
            feed_id: candidate.feed_id ?? null,
            feed_title: candidate.feed_title ?? null,
          };
        }
      }
    }
    return null;
  }

  async function openDigestArticle(
    event: MouseEvent,
    article: {
      id: string;
      feed_id?: string | null;
      url: string;
      title: string;
      author?: string | null;
      summary?: string | null;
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
      const scope = offlineScope();
      const cached = await getCachedArticles(scope).catch(() => []);
      const found = cached.find((item) => item.id === article.id);
      const needsDigestMeta =
        !(found?.summary || article.summary) ||
        !(found?.author || article.author);
      const digestMeta = needsDigestMeta
        ? findCachedDigestArticleMeta(
            await getCachedDigests(scope, 8).catch(() => []),
            article.id,
          )
        : null;
      const resolvedAuthor =
        found?.author || article.author || digestMeta?.author || null;
      const resolvedSummary =
        found?.summary || article.summary || digestMeta?.summary || null;
      const resolvedFeedId =
        found?.feed_id || article.feed_id || digestMeta?.feed_id || null;
      const resolvedFeedTitle =
        found?.feed_title ||
        article.feed_title ||
        digestMeta?.feed_title ||
        null;
      await openCachedArticle(
        found
          ? {
              ...found,
              author: resolvedAuthor,
              summary: resolvedSummary,
              feed_id: resolvedFeedId,
              feed_title: resolvedFeedTitle,
            }
          : {
              id: article.id,
              url: article.url,
              title: article.title,
              author: resolvedAuthor,
              summary: resolvedSummary,
              feed_id: resolvedFeedId,
              feed_title: resolvedFeedTitle,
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

  const activeFeedLabel = $derived.by(() => {
    if (!activeFeedId) return '';
    const matched = digest.activeFeeds.find(
      (feed) => feed.feedId === activeFeedId,
    );
    return formatFeedTitle(matched?.title || activeFeedTitle);
  });

  const isAllListVisible = $derived(
    showAll ||
      allQuery.trim().length > 0 ||
      activeClusterFilter !== null ||
      activeFeedId !== null,
  );

  const filteredAllArticles = $derived.by(() => {
    const query = allQuery.trim().toLowerCase();
    const clusterIds = activeClusterFilter
      ? new Set(activeClusterFilter.articleIds)
      : null;

    return digest.allArticles.filter((article) => {
      if (clusterIds && !clusterIds.has(article.id)) return false;
      if (activeFeedId !== null) {
        if (activeFeedId.startsWith('legacy-feed:')) {
          if (
            formatFeedTitle(
              article.feed_title,
              'Unknown Feed',
            ).toLowerCase() !== activeFeedTitle.trim().toLowerCase()
          ) {
            return false;
          }
        } else if (article.feed_id !== activeFeedId) {
          return false;
        }
      }
      if (!query) return true;
      return `${article.title} ${article.feed_title || 'Unknown feed'}`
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

  function normalizeThemes(themes: DigestTheme[] | undefined): DigestTheme[] {
    if (!Array.isArray(themes)) return [];
    const byKey: Record<string, DigestTheme> = Object.create(null);
    const orderedKeys: string[] = [];
    for (const theme of themes) {
      if (!theme?.name) continue;
      const key = theme.name.replace(/\s+/g, ' ').trim().toLowerCase();
      if (!key) continue;
      const articles = Array.isArray(theme.articles) ? theme.articles : [];
      const existing = byKey[key];
      if (existing) {
        if (!existing.summary && theme.summary) {
          existing.summary = theme.summary;
        }
        const seenIds: Record<string, true> = Object.create(null);
        for (const item of existing.articles) {
          if (item?.id) seenIds[item.id] = true;
        }
        for (const item of articles) {
          if (!item?.id || seenIds[item.id]) continue;
          seenIds[item.id] = true;
          existing.articles.push(item);
        }
      } else {
        const deduped: DigestArticle[] = [];
        const seenIds: Record<string, true> = Object.create(null);
        for (const item of articles) {
          if (!item?.id || seenIds[item.id]) continue;
          seenIds[item.id] = true;
          deduped.push(item);
        }
        byKey[key] = {
          name: theme.name,
          summary: theme.summary || '',
          articles: deduped,
        };
        orderedKeys.push(key);
      }
    }
    return orderedKeys.map((key) => byKey[key]);
  }

  function normalizeHistory(
    history: DigestHistoryEntry[] | undefined,
  ): DigestHistoryEntry[] {
    if (!Array.isArray(history)) return [];
    const seen: Record<string, true> = Object.create(null);
    const result: DigestHistoryEntry[] = [];
    for (const entry of history) {
      if (!entry || !entry.generatedAt) continue;
      const rawSig =
        typeof entry.signature === 'string' ? entry.signature.trim() : '';
      const signature =
        rawSig ||
        `legacy-${entry.generatedAt}-${entry.windowDays}-${entry.totalArticles}-${entry.headline}`;
      if (seen[signature]) continue;
      seen[signature] = true;
      result.push({
        ...entry,
        signature,
      });
    }
    return result;
  }

  function briefingFromLegacy(data: WeeklyDigest): WeeklyDigest {
    const themes = normalizeThemes(data.themes);
    const history = normalizeHistory(data.history);
    const seenFeedIds: Record<string, true> = Object.create(null);
    const activeFeeds = (
      Array.isArray(data.activeFeeds) ? data.activeFeeds : []
    ).map((feed, index) => {
      const title = formatFeedTitle(feed.title, 'Unknown Feed');
      const rawId =
        typeof feed.feedId === 'string' && feed.feedId.trim().length > 0
          ? feed.feedId.trim()
          : `legacy-feed:${index}:${title}`;
      const feedId = seenFeedIds[rawId] ? `${rawId}:${index}` : rawId;
      seenFeedIds[feedId] = true;
      return {
        ...feed,
        title,
        feedId,
      };
    });
    const synthesisStatus = inferDigestSynthesisStatus(data);
    if (data.briefing) {
      return {
        ...data,
        themes,
        history,
        activeFeeds,
        aiEnabled: Boolean(data.aiEnabled),
        aiGenerated: Boolean(data.aiGenerated),
        synthesisStatus,
      };
    }
    return {
      ...data,
      themes,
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
      history,
      deduplicatedArticles: data.deduplicatedArticles || data.totalArticles,
    };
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

  function clearSourceFilter() {
    resetIncludedPagination();
    activeFeedId = null;
    activeFeedTitle = '';
  }

  function clearIncludedFilters() {
    resetIncludedPagination();
    activeClusterFilter = null;
    activeFeedId = null;
    activeFeedTitle = '';
    allQuery = '';
  }

  async function loadDigest(options: { sync?: boolean; force?: boolean } = {}) {
    const currentRequest = ++requestId;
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
      const params = new SvelteURLSearchParams({ days: String(selectedDays) });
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
      const windowDays = data.windowDays || selectedDays;
      if (data.synthesisStatus !== 'empty' && data.totalArticles > 0) {
        void cacheDigest(offlineScope(), {
          id: `briefing-${windowDays}`,
          generatedAt: data.generatedAt,
          payload: data as unknown as OfflineJsonValue,
        }).catch(() => undefined);
      }
      usingCachedFallback = false;
      resetIncludedPagination();
      digest = data;
      selectedDays = windowDays;
      syncWindowUrl(windowDays);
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
      const matchingWindow = cached.filter((item) => {
        const payload = item.payload as Partial<WeeklyDigest>;
        return (
          item.id === `briefing-${selectedDays}` ||
          payload.windowDays === selectedDays
        );
      });
      const cachedBriefing =
        matchingWindow.find((item) => {
          const payload = item.payload as Partial<WeeklyDigest>;
          return (
            payload.aiGenerated === true || payload.synthesisStatus === 'ai'
          );
        }) ??
        matchingWindow[0] ??
        cached[0];
      if (cachedBriefing) {
        resetIncludedPagination();
        digest = briefingFromLegacy(
          cachedBriefing.payload as unknown as WeeklyDigest,
        );
        selectedDays = digest.windowDays || selectedDays;
        syncWindowUrl(selectedDays);
        usingCachedFallback = true;
        hasLoaded = true;
        errorMessage = '';
        statusAnnouncement = `Loaded cached briefing. ${digest.totalArticles} eligible stories.`;
        if (options.force) {
          addToast(
            'Unable to refresh briefing — showing cached briefing.',
            'warning',
          );
        }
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

  afterNavigate(({ type }) => {
    if (type === 'goto') return;
    const urlDays = parseWindowDays(pageStore.url);
    if (urlDays !== selectedDays) {
      resetIncludedPagination();
      selectedDays = urlDays;
      void loadDigest();
    }
  });

  onMount(() => {
    const initialRefresh = ['1', 'true'].includes(
      (pageStore.url.searchParams.get('refresh') || '').trim().toLowerCase(),
    );
    syncWindowUrl(selectedDays);
    void loadDigest({ force: initialRefresh });
    return () => abortController?.abort();
  });
  function handleRefresh() {
    void loadDigest({ force: true });
  }
  function handleWindowChange(event: Event) {
    resetIncludedPagination();
    const nextDays =
      Number((event.currentTarget as HTMLSelectElement).value) ||
      DEFAULT_WINDOW_DAYS;
    selectedDays = nextDays;
    syncWindowUrl(nextDays);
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
    <div class="glass-card mt-12 p-8 text-center">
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
        <p
          class="mt-3 max-w-2xl text-sm leading-relaxed text-surface-300 md:text-base"
        >
          {windowLabel(digest.windowStart)} – {windowLabel(digest.windowEnd)} · {digest.totalFeeds}
          feeds · {digest.totalArticles} eligible stories
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <label class="sr-only" for="briefing-window">Briefing window</label
        ><select
          id="briefing-window"
          class="input min-w-32"
          value={String(selectedDays)}
          onchange={handleWindowChange}
          >{#if !PRESET_WINDOW_DAYS.includes(selectedDays)}<option
              value={String(selectedDays)}
              >Past {selectedDays} {selectedDays === 1 ? 'day' : 'days'}</option
            >{/if}<option value="1">Past day</option><option value="3"
            >Past 3 days</option
          ><option value="7">Past 7 days</option><option value="14"
            >Past 14 days</option
          ><option value="30">Past 30 days</option></select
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
              {#each rankedStories as story, index (`${index}:${story.article.id}`)}<article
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
                          aria-label="Filter included stories by source {formatFeedTitle(
                            story.article.feed_title,
                          )}"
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
                        >{#if story.sourceCount > 1}<button
                            type="button"
                            class="inline-flex min-h-6 items-center rounded-full bg-primary-500/10 px-2.5 py-0.5 text-primary-300 transition hover:bg-primary-500/20"
                            aria-label="Show {story.sourceCount} clustered sources for {story
                              .article.title}"
                            onclick={() => filterByCluster(story)}
                            >{story.sourceCount} sources</button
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
                          class="inline-flex min-h-6 items-center py-1 text-primary-300 underline decoration-primary-400/30 underline-offset-2 hover:text-primary-200"
                          >Open source ↗</a
                        >{#if isTrue(story.article.saved)}<span
                            class="text-success-300">Saved</span
                          >{/if}{#if isTrue(story.article.read)}<span
                            class="text-surface-300">Read</span
                          >{:else}<span class="text-secondary-300">Unread</span
                          >{/if}{#if story.relatedArticleIds.length > 1}<button
                            type="button"
                            class="inline-flex min-h-6 items-center rounded px-1.5 py-0.5 text-surface-300 underline decoration-surface-400/40 underline-offset-2 transition hover:text-primary-300"
                            aria-label="Show {story.relatedArticleIds
                              .length} related stories for {story.article
                              .title}"
                            onclick={() => filterByCluster(story)}
                            >+{story.relatedArticleIds.length - 1} related</button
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
              {#each digest.themes as theme, themeIndex (`${themeIndex}:${theme.name.toLowerCase()}`)}<div
                >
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
                    {#each theme.articles.slice(0, 3) as article, articleIndex (`${articleIndex}:${article.id}`)}<a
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
                >({digest.activeFeeds.length})</span
              >
            </summary>
            <div class="mt-4 max-h-72 space-y-1.5 overflow-y-auto pr-1">
              {#each digest.activeFeeds as feed (feed.feedId)}
                <button
                  type="button"
                  class="flex min-h-7 w-full items-center justify-between gap-3 rounded-lg px-2 py-1.5 text-left text-sm transition hover:bg-surface-200/10 {activeFeedId ===
                  feed.feedId
                    ? 'bg-primary-500/15 text-primary-200'
                    : ''}"
                  aria-pressed={activeFeedId === feed.feedId}
                  aria-label="Filter included stories by source {feed.title} ({feed.count} stories)"
                  onclick={() => filterBySource(feed.feedId, feed.title)}
                >
                  <span
                    class="truncate {activeFeedId === feed.feedId
                      ? 'font-medium text-primary-200'
                      : 'text-surface-200'}">{feed.title}</span
                  ><span
                    class="flex-none rounded-full bg-surface-200/10 px-2 py-0.5 text-xs text-surface-300"
                    >{feed.count}</span
                  >
                </button>
              {/each}
            </div>
          </details>
          {#if digest.history.length > 1}<details
              class="rounded-2xl border border-surface-200/10 bg-surface-900/20 p-5"
            >
              <summary
                class="flex min-h-7 cursor-pointer items-center text-lg font-semibold text-surface-50"
              >
                Briefing history <span
                  class="ml-1 text-xs font-normal text-surface-300"
                  >({digest.history.length})</span
                >
              </summary>
              <div class="mt-4 space-y-3">
                {#each digest.history.slice(0, 5) as item, historyIndex (`${historyIndex}:${item.signature || item.generatedAt}`)}<div
                    class="flex items-start justify-between gap-3 text-xs"
                  >
                    <div>
                      <div class="text-surface-200">{item.headline}</div>
                      <div class="mt-1 text-surface-500">
                        {item.windowDays}d · {item.totalArticles} stories
                      </div>
                    </div>
                    <time class="flex-none text-surface-500"
                      >{new Date(item.generatedAt).toLocaleDateString(
                        undefined,
                        { month: 'short', day: 'numeric' },
                      )}</time
                    >
                  </div>{/each}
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
              Browse every eligible article used to build this briefing,
              including read items and grouped coverage.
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
              onclick={() => {
                resetIncludedPagination();
                if (isAllListVisible) {
                  showAll = false;
                  clearIncludedFilters();
                } else {
                  showAll = true;
                }
              }}
              >{isAllListVisible
                ? 'Hide list'
                : `Browse ${digest.totalArticles}`}</button
            >
          </div>
        </div>
        {#if activeClusterFilter || activeFeedId || allQuery.trim()}
          <div
            class="mt-4 flex flex-wrap items-center gap-2 text-xs text-surface-300"
          >
            {#if activeClusterFilter}
              <span
                class="rounded-full bg-primary-500/15 px-3 py-1 text-primary-300"
              >
                Cluster: {activeClusterFilter.title} ({activeClusterFilter
                  .articleIds.length})
              </span>
            {/if}
            {#if activeFeedId}
              <button
                type="button"
                class="inline-flex min-h-6 items-center gap-1.5 rounded-full bg-secondary-500/15 px-3 py-1 text-secondary-300 transition hover:bg-secondary-500/25"
                aria-label="Remove source filter {activeFeedLabel}"
                onclick={clearSourceFilter}
              >
                <span>Source: {activeFeedLabel}</span>
                <span aria-hidden="true">×</span>
              </button>
            {/if}
            {#if allQuery.trim()}
              <span
                class="rounded-full bg-surface-200/10 px-3 py-1 text-surface-200"
              >
                Filter: “{allQuery.trim()}”
              </span>
            {/if}
            <button
              type="button"
              class="inline-flex min-h-6 items-center rounded px-2 py-0.5 text-primary-300 underline hover:text-primary-200"
              onclick={clearIncludedFilters}
            >
              Clear filter
            </button>
          </div>
        {/if}
        {#if isAllListVisible}<div class="mt-5 grid gap-2 md:grid-cols-2">
            {#each visibleAllArticles as article, articleIndex (`${articleIndex}:${article.id}`)}<article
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
                  >↗</a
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
