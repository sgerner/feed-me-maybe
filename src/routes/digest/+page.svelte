<script lang="ts">
  import { getContext, onMount, tick, untrack } from 'svelte';
  import { SvelteURLSearchParams } from 'svelte/reactivity';
  import { goto } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import { syncFeeds } from '#lib/feeds.ts';
  import {
    briefingFromLegacy,
    createBriefingRequestSignal,
    createBriefingRequestTracker,
    formatFeedTitle,
    selectCachedBriefingForWindow,
  } from '#lib/client/digest.ts';
  import {
    executeArticleTriage,
    type TriageAction,
  } from '#lib/client/triage.ts';
  import {
    canTriggerSingleKeyShortcut,
    SHORTCUT_SHELL_CONTEXT_KEY,
    type ShortcutKeyEvent,
    type ShortcutShellContext,
  } from '#lib/utils/keyboard-shortcuts.ts';
  import {
    cacheArticles,
    cacheDigest,
    getCachedArticles,
    getCachedDigests,
    type OfflineArticle,
    type OfflineJsonValue,
  } from '#lib/offline/index.ts';
  import { formatContent } from '#lib/utils/format.ts';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import LoadingState from '#lib/components/LoadingState.svelte';
  import PaginationControl from '#lib/components/PaginationControl.svelte';
  import ToggleButton from '#lib/components/ToggleButton.svelte';
  import {
    createFocusGuard,
    findElementById,
    focusElement,
    restorePaginationFocus,
  } from '#lib/utils/focus.ts';
  import {
    buildReaderArticleHref,
    deduplicateArticleIds,
    READER_QUEUE_STORAGE_KEY,
    serializeReaderQueue,
    validateStreamOrigin,
  } from '#lib/reader-queue.ts';
  import {
    EMPTY_DIGEST,
    type DigestArticle,
    type DigestHistoryEntry,
    type WeeklyDigestResult as WeeklyDigest,
    type WeeklyDigestStory as DigestStory,
  } from '#lib/digest-types.ts';

  const INCLUDED_PAGE_SIZE = 60;
  const PRESET_WINDOW_DAYS = [1, 3, 7, 14, 30] as const;

  type RankedStory = DigestStory & {
    section: string;
    accent: string;
  };

  type ScopeFeedOption = {
    id: string;
    title: string;
    category: string | null;
  };

  type DigestQueryParams = {
    days: number;
    category: string | null;
    feedId: string | null;
    signature: string | null;
  };

  type DigestPageProps = Partial<WeeklyDigest> & {
    snapshotUnavailable?: boolean;
    snapshotError?: string;
    requestedSignature?: string;
  };

  let { data = {} }: { data?: DigestPageProps } = $props();

  function parseUrlQueryParams(
    searchParams: Pick<URLSearchParams, 'get'> | null | undefined,
  ): DigestQueryParams {
    const rawDays =
      searchParams?.get('days') ?? searchParams?.get('windowDays') ?? '7';
    const parsedDays = Number(rawDays);
    const days =
      Number.isInteger(parsedDays) && parsedDays >= 1 && parsedDays <= 30
        ? parsedDays
        : 7;
    const category = searchParams?.get('category')?.trim() || null;
    const feedId = !category
      ? (searchParams?.get('feedId') ?? searchParams?.get('feed'))?.trim() ||
        null
      : null;
    const signature = searchParams?.get('signature')?.trim() || null;
    return { days, category, feedId, signature };
  }

  function buildQueryKey(query: DigestQueryParams): string {
    return `${query.days}\u0000${query.category ?? ''}\u0000${query.feedId ?? ''}\u0000${query.signature ?? ''}`;
  }

  const initialSnapshot = untrack(() => {
    const query = parseUrlQueryParams(pageStore.url?.searchParams);
    const isUnavailable = Boolean(data?.snapshotUnavailable);
    const hasSnapshot = Boolean(
      !isUnavailable &&
      data?.isHistorical &&
      data?.signature &&
      data.signature === query.signature,
    );
    const days = data?.windowDays || query.days;
    const category = data?.category ?? query.category;
    const feedId = data?.feedId ?? query.feedId;
    const signature = isUnavailable
      ? (data?.requestedSignature ?? query.signature)
      : hasSnapshot && data.signature
        ? data.signature
        : query.signature;
    const initialHistory = Array.isArray(data?.history) ? data.history : [];
    return {
      digest:
        hasSnapshot && data?.headline !== undefined
          ? briefingFromLegacy(data as WeeklyDigest)
          : {
              ...EMPTY_DIGEST,
              windowDays: days,
              category,
              feedId,
              signature: signature ?? '',
              history: initialHistory,
            },
      hasSnapshot,
      isUnavailable,
      unavailableError: isUnavailable
        ? data?.snapshotError ||
          'Saved briefing snapshot is no longer available.'
        : '',
      days,
      category,
      feedId,
      signature,
      loadedKey:
        hasSnapshot || isUnavailable
          ? buildQueryKey({ days, category, feedId, signature })
          : '',
    };
  });

  let digest = $state<WeeklyDigest>(initialSnapshot.digest);
  let loading = $state(
    !initialSnapshot.hasSnapshot && !initialSnapshot.isUnavailable,
  );
  let hasLoaded = $state(
    initialSnapshot.hasSnapshot || initialSnapshot.isUnavailable,
  );
  let refreshing = $state(false);
  let errorMessage = $state(initialSnapshot.unavailableError);
  let snapshotUnavailable = $state(initialSnapshot.isUnavailable);
  let statusAnnouncement = $state(initialSnapshot.unavailableError);
  let selectedDays = $state(initialSnapshot.days);
  let selectedCategory = $state<string | null>(initialSnapshot.category);
  let selectedFeedId = $state<string | null>(initialSnapshot.feedId);
  let selectedSignature = $state<string | null>(initialSnapshot.signature);
  let lastLoadedQueryKey = initialSnapshot.loadedKey;
  let lastObservedUrlKey = untrack(() =>
    buildQueryKey(parseUrlQueryParams(pageStore.url?.searchParams)),
  );
  let showAll = $state(false);
  let allQuery = $state('');
  let activeFeedId = $state<string | null>(null);
  let activeFeedTitle = $state('');
  let activeClusterFilter = $state<{
    title: string;
    articleIds: string[];
  } | null>(null);
  let pendingArticleIds = $state<Record<string, boolean>>({});
  let focusedCardKey = $state<string | null>(null);
  let includedPagination = $state({ key: '', pages: 1 });
  let refreshButtonEl = $state<HTMLButtonElement | null>(null);
  let retryButtonEl = $state<HTMLButtonElement | null>(null);
  let scopeSelectEl = $state<HTMLSelectElement | null>(null);
  let windowSelectEl = $state<HTMLSelectElement | null>(null);
  let allIncludedHeadingEl = $state<HTMLHeadingElement | null>(null);
  let allIncludedSearchEl = $state<HTMLInputElement | null>(null);
  let clearIncludedFiltersButtonEl = $state<HTMLButtonElement | null>(null);
  let includedPaginationButtonEl = $state<HTMLButtonElement | null>(null);
  let usingCachedFallback = $state(false);
  let fallbackWindowNotice = $state<{
    requestedDays: number;
    loadedDays: number;
  } | null>(null);

  const requestTracker = createBriefingRequestTracker();
  const openCachedArticle = getContext<
    ((article: OfflineArticle) => Promise<void>) | undefined
  >('openCachedArticle');
  const shortcutShell = getContext<ShortcutShellContext | undefined>(
    SHORTCUT_SHELL_CONTEXT_KEY,
  );

  function offlineScope(): string {
    return String(pageStore.data?.userId || 'admin');
  }

  function buildOfflineDigestId(
    days: number,
    category: string | null,
    feedId: string | null,
  ): string {
    if (feedId) {
      return `briefing-feed-${encodeURIComponent(feedId)}-${days}`;
    }
    if (category) {
      return `briefing-cat-${encodeURIComponent(category)}-${days}`;
    }
    return `briefing-${days}`;
  }

  const availableCategories = $derived.by<string[]>(() => {
    const raw = pageStore.data?.feedCategories;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (item): item is string =>
          typeof item === 'string' && item.trim().length > 0,
      )
      .map((item) => item.trim());
  });

  const availableFeeds = $derived.by<ScopeFeedOption[]>(() => {
    const raw = pageStore.data?.feeds;
    if (!Array.isArray(raw)) return [];
    return (
      raw as Array<{
        id?: unknown;
        title?: unknown;
        url?: unknown;
        category?: unknown;
      }>
    )
      .filter(
        (
          feed,
        ): feed is {
          id: string;
          title?: unknown;
          url?: unknown;
          category?: unknown;
        } => typeof feed?.id === 'string' && feed.id.trim().length > 0,
      )
      .map((feed) => ({
        id: feed.id.trim(),
        title:
          (typeof feed.title === 'string' && feed.title.trim()) ||
          (typeof feed.url === 'string' && feed.url.trim()) ||
          feed.id.trim(),
        category:
          typeof feed.category === 'string' && feed.category.trim()
            ? feed.category.trim()
            : null,
      }));
  });

  const selectedScopeValue = $derived(
    selectedCategory
      ? `category:${selectedCategory}`
      : selectedFeedId
        ? `feed:${selectedFeedId}`
        : '',
  );

  const selectedFeedTitle = $derived.by<string | null>(() => {
    if (!selectedFeedId) return null;
    const match = availableFeeds.find((feed) => feed.id === selectedFeedId);
    if (match) return match.title;
    const fromActive = digest.activeFeeds?.[0]?.title;
    return fromActive || selectedFeedId;
  });

  const activeScopeLabel = $derived(
    selectedCategory
      ? `Category: ${selectedCategory}`
      : selectedFeedId
        ? `Feed: ${selectedFeedTitle}`
        : null,
  );

  const digestSource = $derived(
    validateStreamOrigin(
      `${pageStore.url?.pathname ?? '/digest'}${pageStore.url?.search ?? ''}`,
    ) ?? '/digest',
  );

  function buildDigestHref(params: DigestQueryParams): string {
    const search = new SvelteURLSearchParams();
    if (params.days !== 7) search.set('days', String(params.days));
    if (params.category) search.set('category', params.category);
    else if (params.feedId) search.set('feedId', params.feedId);
    if (params.signature) search.set('signature', params.signature);
    const qs = search.toString();
    return qs ? `/digest?${qs}` : '/digest';
  }

  function syncDigestUrl(params: DigestQueryParams): void {
    lastObservedUrlKey = buildQueryKey(params);
    const target = buildDigestHref(params);
    const current = `${pageStore.url?.pathname ?? '/digest'}${pageStore.url?.search ?? ''}`;
    if (target !== current) {
      void Promise.resolve(
        goto(target, { replace: true, reset: false, shallow: true }),
      ).catch(() => undefined);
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

  function buildOfflineArticleFallback(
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
      thumbs_up?: boolean | number;
      thumbs_down?: boolean | number;
    },
    found?: OfflineArticle,
  ): OfflineArticle {
    if (found) {
      return {
        ...found,
        author: found.author || (article.author ?? null),
        summary: found.summary || (article.summary ?? null),
      };
    }
    return {
      id: article.id,
      ...(article.feed_id ? { feed_id: article.feed_id } : {}),
      url: article.url,
      title: article.title,
      author: article.author ?? null,
      summary: article.summary ?? null,
      feed_title: article.feed_title ?? null,
      published_at: article.published_at ?? null,
      fetched_at: article.fetched_at ?? null,
      read: isTrue(article.read),
      saved: isTrue(article.saved),
      hidden: isTrue(article.hidden),
      thumbs_up: isTrue(article.thumbs_up),
      thumbs_down: isTrue(article.thumbs_down),
    };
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
      thumbs_up?: boolean | number;
      thumbs_down?: boolean | number;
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
      await openCachedArticle(buildOfflineArticleFallback(article, found));
    }
  }

  async function openArticleViaKeyboard(
    article: DigestArticle,
    sectionIds: readonly string[],
    options: { forceTab?: boolean } = {},
  ): Promise<void> {
    writeDigestSectionQueue(sectionIds);
    const openInTab =
      options.forceTab ||
      pageStore.data?.globalSettings?.articleOpenMode === 'tab';
    if (openInTab) {
      window.open(article.url, '_blank', 'noopener,noreferrer');
      return;
    }
    if (
      (usingCachedFallback || navigator.onLine === false) &&
      openCachedArticle
    ) {
      const cached = await getCachedArticles(offlineScope()).catch(() => []);
      const found = cached.find((item) => item.id === article.id);
      await openCachedArticle(buildOfflineArticleFallback(article, found));
      return;
    }
    await goto(digestArticleHref(article.id));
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
    `${selectedDays}\u0000${selectedCategory ?? ''}\u0000${selectedFeedId ?? ''}\u0000${selectedSignature ?? ''}\u0000${isAllListVisible ? '1' : '0'}\u0000${allQuery}\u0000${activeFeedId ?? ''}\u0000${activeClusterFilter ? `${activeClusterFilter.title}:${activeClusterFilter.articleIds.join(',')}` : ''}`,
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

  async function showMoreIncludedArticles(trigger?: HTMLElement | null) {
    if (remainingIncludedCount <= 0) return;
    const focusGuard = createFocusGuard(trigger ?? includedPaginationButtonEl);
    const previousCount = visibleAllArticles.length;
    const firstNewItemId = filteredAllArticles[previousCount]?.id ?? null;
    const currentPages =
      includedPagination.key === includedSliceKey
        ? includedPagination.pages
        : 1;
    const nextPages = currentPages + 1;
    includedPagination = {
      key: includedSliceKey,
      pages: nextPages,
    };
    const nextVisibleCount = Math.min(
      filteredAllArticles.length,
      nextPages * INCLUDED_PAGE_SIZE,
    );
    const lastItemId =
      nextVisibleCount > 0
        ? (filteredAllArticles[nextVisibleCount - 1]?.id ?? null)
        : null;
    await tick();
    restorePaginationFocus({
      guard: focusGuard,
      firstNewItemId,
      lastItemId,
      resolveItemAnchor: (id) => findElementById(`digest-included-title-${id}`),
      paginationButton: () => includedPaginationButtonEl,
      fallbackTarget: () =>
        allIncludedSearchEl ??
        findElementById('all-included-search') ??
        allIncludedHeadingEl ??
        findElementById('all-included'),
    });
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

  function snapshotDateLabel(value: number): string {
    return new Date(value).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function formatError(value: unknown): string {
    return value instanceof Error
      ? value.message
      : typeof value === 'string'
        ? value
        : 'Unable to load the calm daily briefing.';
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

  function findDigestArticle(
    state: WeeklyDigest,
    articleId: string,
  ): DigestArticle | null {
    const fromAll = state.allArticles.find((item) => item.id === articleId);
    if (fromAll) return fromAll;
    for (const story of [
      ...(state.briefing?.topSignal || []),
      ...(state.briefing?.worthYourTime || []),
      ...(state.briefing?.whatChanged || []),
      ...(state.topStories || []),
      ...(state.missedStories || []),
    ]) {
      if (story.article.id === articleId) return story.article;
    }
    for (const theme of state.themes || []) {
      const found = theme.articles.find((item) => item.id === articleId);
      if (found) return found;
    }
    return null;
  }

  function toOfflineSnapshot(
    article: DigestArticle,
    overrides: Partial<OfflineArticle> = {},
  ): OfflineArticle {
    return {
      id: article.id,
      url: article.url,
      title: article.title,
      author: article.author ?? null,
      summary: article.summary ?? null,
      published_at: article.published_at ?? null,
      fetched_at: article.fetched_at ?? null,
      feed_id: article.feed_id ?? null,
      feed_title: article.feed_title ?? null,
      read: isTrue(article.read),
      saved: isTrue(article.saved),
      hidden: isTrue(article.hidden),
      thumbs_up: isTrue(article.thumbs_up),
      thumbs_down: isTrue(article.thumbs_down),
      ...overrides,
    };
  }

  function patchArticleForAction(
    article: DigestArticle,
    action: TriageAction,
  ): DigestArticle {
    if (action === 'save' || action === 'unsave') {
      return { ...article, saved: action === 'save' ? 1 : 0 };
    }
    if (action === 'read' || action === 'unread') {
      return { ...article, read: action === 'read' ? 1 : 0 };
    }
    if (action === 'thumbs_up' || action === 'unthumbs_up') {
      return {
        ...article,
        thumbs_up: action === 'thumbs_up' ? 1 : 0,
        thumbs_down: 0,
      };
    }
    return article;
  }

  function patchStoryForAction(
    story: DigestStory,
    articleId: string,
    action: TriageAction,
  ): DigestStory {
    if (story.article.id !== articleId) return story;
    return {
      ...story,
      article: patchArticleForAction(story.article, action),
    };
  }

  function applyOptimisticDigestTriage(
    current: WeeklyDigest,
    articleId: string,
    action: TriageAction,
  ): WeeklyDigest {
    const shouldRemove = action === 'hide' || action === 'thumbs_down';
    const nextAllArticles = shouldRemove
      ? current.allArticles.filter((item) => item.id !== articleId)
      : current.allArticles.map((item) =>
          item.id === articleId ? patchArticleForAction(item, action) : item,
        );

    const updateStories = (
      stories: DigestStory[] | undefined,
    ): DigestStory[] =>
      shouldRemove
        ? (stories || []).filter((story) => story.article.id !== articleId)
        : (stories || []).map((story) =>
            patchStoryForAction(story, articleId, action),
          );

    const nextThemes = (current.themes || []).map((theme) => ({
      ...theme,
      articles: shouldRemove
        ? theme.articles.filter((item) => item.id !== articleId)
        : theme.articles.map((item) =>
            item.id === articleId ? patchArticleForAction(item, action) : item,
          ),
    }));

    let readCount = 0;
    let unreadCount = 0;
    let savedCount = 0;
    let hiddenReadCount = 0;
    for (const item of nextAllArticles) {
      if (isTrue(item.read)) {
        readCount += 1;
        if (isTrue(item.hidden)) hiddenReadCount += 1;
      } else {
        unreadCount += 1;
      }
      if (isTrue(item.saved)) savedCount += 1;
    }

    const removedCount = Math.max(
      0,
      current.allArticles.length - nextAllArticles.length,
    );
    const nextDeduplicated = Math.max(
      0,
      (current.inclusionCounts?.deduplicatedArticles ??
        current.deduplicatedArticles ??
        nextAllArticles.length) - removedCount,
    );

    return {
      ...current,
      totalArticles: Math.max(0, current.totalArticles - removedCount),
      unreadArticles: unreadCount,
      savedArticles: savedCount,
      deduplicatedArticles: nextDeduplicated,
      allArticles: nextAllArticles,
      topStories: updateStories(current.topStories),
      missedStories: updateStories(current.missedStories),
      themes: nextThemes,
      briefing: current.briefing
        ? {
            ...current.briefing,
            topSignal: updateStories(current.briefing.topSignal),
            worthYourTime: updateStories(current.briefing.worthYourTime),
            whatChanged: updateStories(current.briefing.whatChanged),
          }
        : current.briefing,
      inclusionCounts: {
        ...current.inclusionCounts,
        eligibleArticles: Math.max(
          nextAllArticles.length,
          (current.inclusionCounts?.eligibleArticles ??
            nextAllArticles.length) - removedCount,
        ),
        read: readCount,
        unread: unreadCount,
        visibleUnread: unreadCount,
        saved: savedCount,
        hiddenRead: hiddenReadCount,
        deduplicatedArticles: nextDeduplicated,
        duplicateArticles: Math.max(
          0,
          nextAllArticles.length - nextDeduplicated,
        ),
      },
    };
  }

  function getVisibleDigestCardElements(): HTMLElement[] {
    if (typeof document === 'undefined') return [];
    return Array.from(
      document.querySelectorAll<HTMLElement>('[data-digest-card]'),
    ).filter((element) =>
      typeof element.getClientRects === 'function'
        ? element.getClientRects().length > 0
        : !element.hidden,
    );
  }

  function collectVisibleDigestArticleIds(targetArticleId: string): string[] {
    const ids = getVisibleDigestCardElements()
      .map((el) => el.dataset.articleId || '')
      .filter((id) => id.length > 0);
    if (!ids.includes(targetArticleId)) ids.unshift(targetArticleId);
    return deduplicateArticleIds(ids);
  }

  function resolveEffectiveTriageAction(
    article: DigestArticle,
    requested: 'save' | 'read' | 'hide' | 'thumbs_up' | 'thumbs_down',
  ): TriageAction {
    if (requested === 'save') {
      return isTrue(article.saved) ? 'unsave' : 'save';
    }
    if (requested === 'read') {
      return isTrue(article.read) ? 'unread' : 'read';
    }
    if (requested === 'thumbs_up') {
      return isTrue(article.thumbs_up) ? 'unthumbs_up' : 'thumbs_up';
    }
    return requested;
  }

  async function interactDigestArticle(
    articleId: string,
    requested: 'save' | 'read' | 'hide' | 'thumbs_up' | 'thumbs_down',
  ): Promise<void> {
    if (pendingArticleIds[articleId]) return;
    const targetArticle = findDigestArticle(digest, articleId);
    if (!targetArticle) return;

    const action = resolveEffectiveTriageAction(targetArticle, requested);
    const shouldRemove = action === 'hide' || action === 'thumbs_down';
    const previousDigest = structuredClone($state.snapshot(digest));
    const previousOfflineSnapshot = toOfflineSnapshot(targetArticle);
    const visibleCardsBefore = getVisibleDigestCardElements();
    const activeEl =
      typeof document !== 'undefined' ? document.activeElement : null;
    const focusedCardIndex = visibleCardsBefore.findIndex(
      (el) =>
        el.dataset.digestCard === focusedCardKey ||
        (activeEl instanceof Node && el.contains(activeEl)),
    );
    const wasFocusedOnRemovedArticle =
      shouldRemove &&
      focusedCardIndex >= 0 &&
      visibleCardsBefore[focusedCardIndex]?.dataset.articleId === articleId;

    const visibleArticleIds =
      action === 'thumbs_up' ||
      action === 'unthumbs_up' ||
      action === 'thumbs_down' ||
      action === 'save' ||
      action === 'hide'
        ? collectVisibleDigestArticleIds(articleId)
        : undefined;

    pendingArticleIds = { ...pendingArticleIds, [articleId]: true };
    digest = applyOptimisticDigestTriage(digest, articleId, action);

    if (wasFocusedOnRemovedArticle) {
      await tick();
      const remainingCards = getVisibleDigestCardElements();
      const nextCard =
        remainingCards[Math.min(focusedCardIndex, remainingCards.length - 1)] ??
        null;
      focusedCardKey = nextCard?.dataset.digestCard ?? null;
      nextCard
        ?.querySelector<HTMLElement>('[data-digest-primary-link]')
        ?.focus({ preventScroll: true });
    }

    try {
      const cacheSnapshot =
        action === 'save'
          ? toOfflineSnapshot(targetArticle, { saved: true })
          : action === 'thumbs_up'
            ? toOfflineSnapshot(targetArticle, {
                thumbs_up: true,
                thumbs_down: false,
              })
            : undefined;

      await executeArticleTriage({
        articleId,
        action,
        scope: offlineScope(),
        visibleArticleIds,
        cacheSnapshot,
        onUndo: () => {
          void cacheArticles(offlineScope(), [previousOfflineSnapshot]).catch(
            () => undefined,
          );
          digest = previousDigest;
        },
      });
    } catch (err) {
      digest = previousDigest;
      console.error('Briefing triage action failed', err);
      addToast('Action failed', 'error');
    } finally {
      const { [articleId]: _done, ...rest } = pendingArticleIds;
      pendingArticleIds = rest;
    }
  }

  function resolveFocusedCardContext(): {
    element: HTMLElement;
    article: DigestArticle;
    sectionIds: string[];
  } | null {
    const visibleCards = getVisibleDigestCardElements();
    if (visibleCards.length === 0) return null;

    const activeEl =
      typeof document !== 'undefined' ? document.activeElement : null;
    const fromDomFocus =
      activeEl instanceof HTMLElement
        ? activeEl.closest<HTMLElement>('[data-digest-card]')
        : null;
    const cardElement =
      (fromDomFocus && visibleCards.includes(fromDomFocus)
        ? fromDomFocus
        : null) ??
      visibleCards.find((el) => el.dataset.digestCard === focusedCardKey) ??
      visibleCards[0];

    const articleId = cardElement.dataset.articleId || '';
    const article = findDigestArticle(digest, articleId);
    if (!article) return null;

    const sectionAttr = cardElement.dataset.digestSection || 'recommended';
    let sectionIds: string[] = rankedStoryIds;
    if (sectionAttr === 'included') {
      sectionIds = filteredAllArticleIds;
    } else if (sectionAttr.startsWith('theme:')) {
      const themeIndex = Number(sectionAttr.slice('theme:'.length));
      const theme = digest.themes?.[themeIndex];
      if (theme) {
        sectionIds = theme.articles.slice(0, 3).map((item) => item.id);
      }
    }
    return { element: cardElement, article, sectionIds };
  }

  function handleDigestShortcut(event: ShortcutKeyEvent): boolean {
    const allowRepeat =
      !event.shiftKey && (event.key === 'j' || event.key === 'k');
    if (!canTriggerSingleKeyShortcut(event, { allowRepeat })) {
      return false;
    }
    if (event.shiftKey) {
      return false;
    }

    const key = event.key;
    if (key === 'j' || key === 'k') {
      const visibleCards = getVisibleDigestCardElements();
      if (visibleCards.length === 0) return false;
      event.preventDefault();
      const activeEl = document.activeElement;
      const currentIndex = visibleCards.findIndex(
        (el) =>
          el.dataset.digestCard === focusedCardKey ||
          (activeEl instanceof Node && el.contains(activeEl)),
      );
      const nextIndex =
        currentIndex < 0
          ? 0
          : key === 'j'
            ? Math.min(currentIndex + 1, visibleCards.length - 1)
            : Math.max(currentIndex - 1, 0);
      const target = visibleCards[nextIndex];
      focusedCardKey = target.dataset.digestCard ?? null;
      target
        .querySelector<HTMLElement>('[data-digest-primary-link]')
        ?.focus({ preventScroll: true });
      target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return true;
    }

    if (
      key !== 'o' &&
      key !== 'v' &&
      key !== 's' &&
      key !== 'f' &&
      key !== 'm' &&
      key !== 'h' &&
      key !== 'l' &&
      key !== 'x'
    ) {
      return false;
    }

    const context = resolveFocusedCardContext();
    if (!context) return false;

    event.preventDefault();
    focusedCardKey = context.element.dataset.digestCard ?? focusedCardKey;

    if (key === 'o') {
      void openArticleViaKeyboard(context.article, context.sectionIds);
      return true;
    }
    if (key === 'v') {
      window.open(context.article.url, '_blank', 'noopener,noreferrer');
      return true;
    }
    if (key === 's' || key === 'f') {
      void interactDigestArticle(context.article.id, 'save');
      return true;
    }
    if (key === 'm') {
      void interactDigestArticle(context.article.id, 'read');
      return true;
    }
    if (key === 'h') {
      void interactDigestArticle(context.article.id, 'hide');
      return true;
    }
    if (key === 'l') {
      void interactDigestArticle(context.article.id, 'thumbs_up');
      return true;
    }
    if (key === 'x') {
      void interactDigestArticle(context.article.id, 'thumbs_down');
      return true;
    }
    return false;
  }

  async function scrollAndFocusIncludedHeading(
    focusGuard: ReturnType<typeof createFocusGuard> | null,
  ) {
    await tick();
    const heading =
      allIncludedHeadingEl ??
      (document.getElementById('all-included') as HTMLElement | null);
    heading?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (!focusGuard || focusGuard.shouldRestore()) {
      focusElement(
        () => allIncludedHeadingEl ?? findElementById('all-included'),
        { preventScroll: true },
      );
    }
  }

  async function restoreClearedFilterFocus(
    focusGuard: ReturnType<typeof createFocusGuard> | null,
  ) {
    if (!focusGuard) return;
    await tick();
    focusGuard.restore([
      () => clearIncludedFiltersButtonEl,
      () => allIncludedSearchEl ?? findElementById('all-included-search'),
    ]);
  }

  async function filterByCluster(
    story: DigestStory,
    trigger?: HTMLElement | null,
  ) {
    const focusGuard = trigger ? createFocusGuard(trigger) : null;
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
    await scrollAndFocusIncludedHeading(focusGuard);
  }

  async function filterBySource(
    feedId: string | null | undefined,
    feedTitle = 'Unknown feed',
    trigger?: HTMLElement | null,
  ) {
    const focusGuard = trigger ? createFocusGuard(trigger) : null;
    resetIncludedPagination();
    activeClusterFilter = null;
    if (
      typeof feedId === 'string' &&
      feedId.trim().length > 0 &&
      !feedId.startsWith('legacy-feed:')
    ) {
      activeFeedId = feedId;
      activeFeedTitle = formatFeedTitle(feedTitle);
    } else {
      activeFeedId = null;
      activeFeedTitle = '';
      allQuery = formatFeedTitle(feedTitle);
    }
    showAll = true;
    await scrollAndFocusIncludedHeading(focusGuard);
  }

  async function clearClusterFilter(trigger?: HTMLElement | null) {
    const focusGuard = trigger ? createFocusGuard(trigger) : null;
    resetIncludedPagination();
    activeClusterFilter = null;
    await restoreClearedFilterFocus(focusGuard);
  }

  async function clearSourceFilter(trigger?: HTMLElement | null) {
    const focusGuard = trigger ? createFocusGuard(trigger) : null;
    resetIncludedPagination();
    activeFeedId = null;
    activeFeedTitle = '';
    await restoreClearedFilterFocus(focusGuard);
  }

  async function clearQueryFilter(trigger?: HTMLElement | null) {
    const focusGuard = trigger ? createFocusGuard(trigger) : null;
    resetIncludedPagination();
    allQuery = '';
    await restoreClearedFilterFocus(focusGuard);
  }

  async function clearIncludedFilters(trigger?: HTMLElement | null) {
    const focusGuard = trigger ? createFocusGuard(trigger) : null;
    resetIncludedPagination();
    activeClusterFilter = null;
    activeFeedId = null;
    activeFeedTitle = '';
    allQuery = '';
    await restoreClearedFilterFocus(focusGuard);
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

  class SnapshotNotFoundClientError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'SnapshotNotFoundClientError';
    }
  }

  async function loadDigest(
    options: {
      sync?: boolean;
      force?: boolean;
      query?: DigestQueryParams;
    } = {},
  ) {
    const query = options.query ?? {
      days: selectedDays,
      category: selectedCategory,
      feedId: selectedFeedId,
      signature: selectedSignature,
    };
    const queryKey = buildQueryKey(query);
    lastLoadedQueryKey = queryKey;
    const {
      requestId: currentRequest,
      controller,
      release,
    } = requestTracker.begin(queryKey);
    const { signal, cleanup: cleanupTimeout } = createBriefingRequestSignal(
      controller.signal,
    );

    if (!hasLoaded) loading = true;
    else refreshing = true;
    statusAnnouncement = query.signature
      ? 'Opening saved briefing snapshot.'
      : hasLoaded
        ? 'Refreshing briefing.'
        : 'Loading briefing.';
    errorMessage = '';
    snapshotUnavailable = false;

    try {
      if (options.sync && !query.signature) {
        await syncFeeds({ silent: true });
      }
      const params = new SvelteURLSearchParams({ days: String(query.days) });
      if (query.category) params.set('category', query.category);
      else if (query.feedId) params.set('feedId', query.feedId);
      if (query.signature) params.set('signature', query.signature);
      if (options.force && !query.signature) params.set('refresh', '1');

      const res = await fetch(`/api/digest?${params.toString()}`, {
        headers: { Accept: 'application/json' },
        signal,
      });

      if (!res.ok) {
        const errorBody = (await res
          .clone()
          .json()
          .catch(() => null)) as { error?: string; code?: string } | null;
        if (
          res.status === 404 &&
          (query.signature || errorBody?.code === 'SNAPSHOT_NOT_FOUND')
        ) {
          throw new SnapshotNotFoundClientError(
            errorBody?.error ||
              'Saved briefing snapshot is no longer available.',
          );
        }
        throw new Error(
          res.status === 401
            ? 'Unauthorized'
            : errorBody?.error || 'Failed to load the briefing.',
        );
      }

      const loaded = briefingFromLegacy((await res.json()) as WeeklyDigest);
      if (!requestTracker.isCurrent(currentRequest)) return;

      const nextDays = loaded.windowDays || query.days;
      if (
        !loaded.isHistorical &&
        loaded.synthesisStatus !== 'empty' &&
        loaded.totalArticles > 0
      ) {
        void cacheDigest(offlineScope(), {
          id: buildOfflineDigestId(
            nextDays,
            loaded.category ?? null,
            loaded.feedId ?? null,
          ),
          generatedAt: loaded.generatedAt,
          payload: loaded as unknown as OfflineJsonValue,
        }).catch(() => undefined);
      }

      usingCachedFallback = false;
      fallbackWindowNotice = null;
      snapshotUnavailable = false;
      resetIncludedPagination();
      revalidateIncludedFilters(loaded);
      digest = loaded;
      selectedDays = nextDays;
      selectedCategory = loaded.category ?? query.category;
      selectedFeedId = loaded.feedId ?? query.feedId;
      selectedSignature = loaded.isHistorical ? loaded.signature : null;
      hasLoaded = true;

      if (loaded.isHistorical) {
        statusAnnouncement = `Viewing saved briefing snapshot from ${snapshotDateLabel(loaded.generatedAt)}.`;
      } else if (
        loaded.synthesisStatus === 'empty' ||
        loaded.totalArticles === 0
      ) {
        statusAnnouncement =
          'No eligible stories arrived in the selected window.';
      } else if (loaded.synthesisStatus === 'fallback') {
        statusAnnouncement = `AI synthesis unavailable; showing heuristic fallback briefing for ${loaded.totalArticles} eligible stories from ${loaded.totalFeeds} feeds.`;
        if (options.force) {
          addToast(
            'AI synthesis unavailable — showing heuristic fallback briefing.',
            'warning',
          );
        }
      } else if (loaded.synthesisStatus === 'ai' && loaded.aiGenerated) {
        statusAnnouncement = `AI briefing ready. ${loaded.totalArticles} eligible stories from ${loaded.totalFeeds} feeds.`;
      } else {
        statusAnnouncement = `Heuristic briefing ready (AI disabled). ${loaded.totalArticles} eligible stories from ${loaded.totalFeeds} feeds.`;
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      if (!requestTracker.isCurrent(currentRequest)) return;

      const cached = await getCachedDigests(offlineScope(), 12).catch(() => []);
      if (query.signature) {
        const exactSnapshot = cached.find((item) => {
          if (!item?.payload || typeof item.payload !== 'object') return false;
          const payload = item.payload as Partial<WeeklyDigest>;
          return payload.signature === query.signature;
        });
        if (exactSnapshot) {
          const nextDigest = briefingFromLegacy({
            ...(exactSnapshot.payload as unknown as WeeklyDigest),
            isHistorical: true,
          });
          resetIncludedPagination();
          revalidateIncludedFilters(nextDigest);
          digest = nextDigest;
          selectedDays = nextDigest.windowDays || query.days;
          selectedCategory = nextDigest.category ?? query.category;
          selectedFeedId = nextDigest.feedId ?? query.feedId;
          selectedSignature = query.signature;
          usingCachedFallback = true;
          fallbackWindowNotice = null;
          snapshotUnavailable = false;
          hasLoaded = true;
          errorMessage = '';
          statusAnnouncement = `Loaded cached snapshot from ${snapshotDateLabel(nextDigest.generatedAt)}.`;
          return;
        }

        snapshotUnavailable = true;
        usingCachedFallback = false;
        fallbackWindowNotice = null;
        errorMessage =
          err instanceof SnapshotNotFoundClientError
            ? err.message
            : 'Saved briefing snapshot is no longer available.';
        statusAnnouncement = errorMessage;
        return;
      }

      const selectedCached = selectCachedBriefingForWindow(cached, query.days, {
        category: query.category,
        feedId: query.feedId,
      });
      if (selectedCached) {
        const nextDigest = briefingFromLegacy(
          selectedCached.entry.payload as unknown as WeeklyDigest,
        );
        const loadedDays = nextDigest.windowDays || query.days;
        resetIncludedPagination();
        revalidateIncludedFilters(nextDigest);
        digest = nextDigest;
        selectedDays = loadedDays;
        usingCachedFallback = true;
        fallbackWindowNotice = {
          requestedDays: query.days,
          loadedDays,
        };
        snapshotUnavailable = false;
        hasLoaded = true;
        errorMessage = '';
        statusAnnouncement =
          query.days !== loadedDays
            ? `Offline fallback: ${formatWindowOptionLabel(query.days)} is not cached; showing cached ${formatWindowOptionLabel(loadedDays)} briefing with ${nextDigest.allArticles.length} cached stories.`
            : `Offline mode: showing cached ${formatWindowOptionLabel(loadedDays)} briefing with ${nextDigest.allArticles.length} cached stories.`;
        return;
      }

      errorMessage = formatError(err);
      statusAnnouncement = '';
    } finally {
      cleanupTimeout();
      release();
      if (requestTracker.isCurrent(currentRequest)) {
        loading = false;
        refreshing = false;
        hasLoaded = true;
      }
    }
  }

  onMount(() => {
    const unregisterShortcuts = shortcutShell?.registerViewHandler({
      onShortcut: handleDigestShortcut,
    });

    const currentQuery = parseUrlQueryParams(pageStore.url?.searchParams);
    if (buildQueryKey(currentQuery) !== lastLoadedQueryKey) {
      void loadDigest({ query: currentQuery });
    }

    return () => {
      unregisterShortcuts?.();
      requestTracker.abortAll();
    };
  });

  $effect(() => {
    const urlQuery = parseUrlQueryParams(pageStore.url?.searchParams);
    const nextKey = buildQueryKey(urlQuery);
    if (nextKey === lastObservedUrlKey) return;
    lastObservedUrlKey = nextKey;
    untrack(() => {
      if (!lastLoadedQueryKey || nextKey === lastLoadedQueryKey) return;
      resetIncludedPagination();
      selectedDays = urlQuery.days;
      selectedCategory = urlQuery.category;
      selectedFeedId = urlQuery.feedId;
      selectedSignature = urlQuery.signature;
      snapshotUnavailable = false;
      activeClusterFilter = null;
      activeFeedId = null;
      activeFeedTitle = '';
      focusedCardKey = null;
      void loadDigest({ query: urlQuery });
    });
  });

  async function handleRefresh(trigger?: HTMLElement | null) {
    if (
      refreshing ||
      loading ||
      trigger?.getAttribute('aria-disabled') === 'true'
    ) {
      return;
    }
    const focusGuard = createFocusGuard(
      trigger ?? refreshButtonEl ?? retryButtonEl,
    );
    selectedSignature = null;
    snapshotUnavailable = false;
    const nextQuery: DigestQueryParams = {
      days: selectedDays,
      category: selectedCategory,
      feedId: selectedFeedId,
      signature: null,
    };
    syncDigestUrl(nextQuery);
    const refreshPromise = loadDigest({ force: true, query: nextQuery });
    await tick();
    if (refreshButtonEl && !refreshButtonEl.contains(document.activeElement)) {
      focusGuard.focusInterim(() => refreshButtonEl);
    }
    await refreshPromise;
    await tick();
    focusGuard.restore([() => refreshButtonEl, () => retryButtonEl]);
  }

  async function handleWindowChange(event: Event) {
    const selectEl = event.currentTarget as HTMLSelectElement;
    const focusGuard = createFocusGuard(selectEl);
    resetIncludedPagination();
    selectedDays = Number(selectEl.value) || 7;
    selectedSignature = null;
    snapshotUnavailable = false;
    focusedCardKey = null;
    const nextQuery: DigestQueryParams = {
      days: selectedDays,
      category: selectedCategory,
      feedId: selectedFeedId,
      signature: null,
    };
    syncDigestUrl(nextQuery);
    await loadDigest({ query: nextQuery });
    await tick();
    focusGuard.restore([() => windowSelectEl, () => retryButtonEl]);
  }

  async function handleScopeChange(event: Event) {
    const selectEl = event.currentTarget as HTMLSelectElement;
    const focusGuard = createFocusGuard(selectEl);
    resetIncludedPagination();
    const value = selectEl.value;
    if (value.startsWith('category:')) {
      selectedCategory = value.slice('category:'.length) || null;
      selectedFeedId = null;
    } else if (value.startsWith('feed:')) {
      selectedFeedId = value.slice('feed:'.length) || null;
      selectedCategory = null;
    } else {
      selectedCategory = null;
      selectedFeedId = null;
    }
    selectedSignature = null;
    snapshotUnavailable = false;
    activeClusterFilter = null;
    activeFeedId = null;
    activeFeedTitle = '';
    focusedCardKey = null;
    const nextQuery: DigestQueryParams = {
      days: selectedDays,
      category: selectedCategory,
      feedId: selectedFeedId,
      signature: null,
    };
    syncDigestUrl(nextQuery);
    await loadDigest({ query: nextQuery });
    await tick();
    focusGuard.restore([() => scopeSelectEl, () => retryButtonEl]);
  }

  function clearScope() {
    resetIncludedPagination();
    selectedCategory = null;
    selectedFeedId = null;
    selectedSignature = null;
    snapshotUnavailable = false;
    activeClusterFilter = null;
    activeFeedId = null;
    activeFeedTitle = '';
    focusedCardKey = null;
    const nextQuery: DigestQueryParams = {
      days: selectedDays,
      category: null,
      feedId: null,
      signature: null,
    };
    syncDigestUrl(nextQuery);
    void loadDigest({ query: nextQuery });
  }

  function scrollBriefingToTop(): void {
    if (typeof window === 'undefined') return;
    document
      .getElementById('main-content')
      ?.scrollTo({ top: 0, behavior: 'smooth' });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function openHistorySnapshot(item: DigestHistoryEntry) {
    resetIncludedPagination();
    const nextDays = item.windowDays || selectedDays;
    const nextCategory = item.category ?? null;
    const nextFeedId = !nextCategory ? (item.feedId ?? null) : null;
    const nextSignature =
      item.signature && !item.signature.startsWith('legacy-')
        ? item.signature
        : null;
    selectedDays = nextDays;
    selectedCategory = nextCategory;
    selectedFeedId = nextFeedId;
    selectedSignature = nextSignature;
    snapshotUnavailable = false;
    activeClusterFilter = null;
    activeFeedId = null;
    activeFeedTitle = '';
    focusedCardKey = null;
    const nextQuery: DigestQueryParams = {
      days: nextDays,
      category: nextCategory,
      feedId: nextFeedId,
      signature: nextSignature,
    };
    syncDigestUrl(nextQuery);
    scrollBriefingToTop();
    void loadDigest({ query: nextQuery });
  }

  async function returnToLiveBriefing(trigger?: HTMLElement | null) {
    const focusGuard = trigger ? createFocusGuard(trigger) : null;
    resetIncludedPagination();
    selectedSignature = null;
    snapshotUnavailable = false;
    focusedCardKey = null;
    const nextQuery: DigestQueryParams = {
      days: selectedDays,
      category: selectedCategory,
      feedId: selectedFeedId,
      signature: null,
    };
    syncDigestUrl(nextQuery);
    scrollBriefingToTop();
    await loadDigest({ query: nextQuery });
    if (focusGuard) {
      await tick();
      focusGuard.restore([() => refreshButtonEl, () => retryButtonEl]);
    }
  }

  function isActiveHistoryItem(item: DigestHistoryEntry): boolean {
    if (!digest.signature) {
      return selectedDays === item.windowDays && !selectedSignature;
    }
    if (digest.isHistorical) {
      return item.signature === digest.signature;
    }
    return (
      item.signature === digest.signature &&
      item.generatedAt === digest.generatedAt
    );
  }
</script>

<svelte:head>
  <title>Calm Daily Briefing · Feed Me Maybe</title>
  <meta
    name="description"
    content="A calm, source-grounded briefing from your complete eligible reading set."
  />
</svelte:head>

{#snippet triageButtons(article: DigestArticle, compact: boolean = false)}
  {@const isPending = Boolean(pendingArticleIds[article.id])}
  {@const saved = isTrue(article.saved)}
  {@const read = isTrue(article.read)}
  {@const liked = isTrue(article.thumbs_up)}
  {@const disliked = isTrue(article.thumbs_down)}
  <div
    class="flex flex-wrap items-center gap-1"
    role="group"
    aria-label="Triage actions for {article.title}"
  >
    <ToggleButton
      class="card-action-btn"
      pressedClass="card-action-btn-saved"
      disabled={isPending}
      pressed={saved}
      label="Save"
      accessibleLabel={`Save ${article.title}`}
      labelClass={compact ? 'sr-only sm:not-sr-only' : undefined}
      contextKey={article.id}
      title={saved ? 'Remove from Saved (s or f)' : 'Save for later (s or f)'}
      onclick={() => void interactDigestArticle(article.id, 'save')}
    >
      {#snippet icon()}
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill={saved ? 'currentColor' : 'none'}
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
          ><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" /></svg
        >
      {/snippet}
    </ToggleButton>

    <ToggleButton
      class="card-action-btn"
      pressedClass="text-primary-300"
      disabled={isPending}
      pressed={read}
      label="Read"
      accessibleLabel={`Read ${article.title}`}
      labelClass={compact ? 'sr-only sm:not-sr-only' : undefined}
      contextKey={article.id}
      title={read ? 'Mark as unread (m)' : 'Mark as read (m)'}
      onclick={() => void interactDigestArticle(article.id, 'read')}
    >
      {#snippet icon()}
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
          >{#if read}<path d="M20 6 9 17l-5-5" />{:else}<circle
              cx="12"
              cy="12"
              r="9"
            />{/if}</svg
        >
      {/snippet}
    </ToggleButton>

    <button
      type="button"
      class="card-action-btn"
      disabled={isPending}
      aria-label="Hide {article.title}"
      title="Hide story (h)"
      onclick={() => void interactDigestArticle(article.id, 'hide')}
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
        ><path d="M3 6h18" /><path
          d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"
        /><path d="M8 6V4a2 2 0 0 1 2-2h4c1 0 2 1 2 2v2" /></svg
      >
      <span class={compact ? 'sr-only sm:not-sr-only' : ''}>Hide</span>
    </button>

    <ToggleButton
      class="card-action-btn"
      pressedClass="card-action-btn-liked"
      disabled={isPending}
      pressed={liked}
      label="Like"
      accessibleLabel={`Like ${article.title}`}
      labelClass={compact ? 'sr-only' : 'hidden xl:inline'}
      contextKey={article.id}
      title={liked ? 'Remove like (l)' : 'Like story (l)'}
      onclick={() => void interactDigestArticle(article.id, 'thumbs_up')}
    >
      {#snippet icon()}
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill={liked ? 'currentColor' : 'none'}
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
          ><path d="M7 10v12" /><path
            d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2h0a3.13 3.13 0 0 1 3 3.88Z"
          /></svg
        >
      {/snippet}
    </ToggleButton>

    <button
      type="button"
      class="card-action-btn"
      class:card-action-btn-disliked={disliked}
      disabled={isPending}
      aria-label="Dislike and hide {article.title}"
      title="Dislike and hide story (x)"
      onclick={() => void interactDigestArticle(article.id, 'thumbs_down')}
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill={disliked ? 'currentColor' : 'none'}
        stroke="currentColor"
        stroke-width="2"
        aria-hidden="true"
        ><path d="M17 14V2" /><path
          d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22h0a3.13 3.13 0 0 1-3-3.88Z"
        /></svg
      >
      <span class={compact ? 'sr-only' : 'hidden xl:inline'}>Dislike</span>
    </button>
  </div>
{/snippet}

{#snippet historyPanel()}
  {#if visibleHistory.length > 0}
    <details
      open
      class="rounded-2xl border border-surface-200/10 bg-surface-900/20 p-5"
    >
      <summary
        class="flex min-h-7 cursor-pointer items-center text-lg font-semibold text-surface-50"
      >
        Briefing history
        <span class="ml-1 text-xs font-normal text-surface-300"
          >({Math.min(visibleHistory.length, 12)})</span
        >
      </summary>
      <div class="mt-4 space-y-2">
        {#each visibleHistory.slice(0, 12) as item (`${item.windowDays}-${item.generatedAt}-${item.signature}`)}
          {@const active = isActiveHistoryItem(item)}
          <button
            type="button"
            data-history-window={item.windowDays}
            data-history-signature={item.signature}
            aria-current={active ? 'true' : undefined}
            class="flex min-h-7 w-full items-start justify-between gap-3 rounded-xl border px-3 py-2.5 text-left text-xs transition {active
              ? 'border-primary-400/45 bg-primary-500/15 text-surface-50'
              : 'border-surface-200/10 bg-surface-950/20 text-surface-200 hover:border-primary-300/35 hover:bg-surface-900/50'}"
            onclick={() => openHistorySnapshot(item)}
          >
            <div class="min-w-0 flex-1">
              <div
                class="line-clamp-2 font-medium {active
                  ? 'text-primary-200'
                  : 'text-surface-100'}"
              >
                {item.headline}
              </div>
              <div
                class="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-surface-400"
              >
                <span>
                  {item.windowDays}d · {item.totalArticles}
                  {item.totalArticles === 1 ? 'story' : 'stories'}
                </span>
                {#if item.category}
                  <span>·</span>
                  <span class="text-primary-300">{item.category}</span>
                {:else if item.feedTitle || item.feedId}
                  <span>·</span>
                  <span class="truncate text-primary-300"
                    >{item.feedTitle || item.feedId}</span
                  >
                {/if}
                {#if active}
                  <span>·</span>
                  <span class="font-semibold text-primary-300"
                    >{digest.isHistorical ? 'Viewing' : 'Latest'}</span
                  >
                {/if}
              </div>
            </div>
            <time class="flex-none text-[11px] text-surface-400">
              {new Date(item.generatedAt).toLocaleDateString(undefined, {
                month: 'short',
                day: 'numeric',
              })}
            </time>
            <span class="sr-only">
              — load {formatWindowOptionLabel(item.windowDays)}
            </span>
          </button>
        {/each}
      </div>
    </details>
  {/if}
{/snippet}

<p class="sr-only" role="status" aria-live="polite" aria-atomic="true">
  {statusAnnouncement}
</p>

<div class="mx-auto max-w-6xl pb-12" aria-busy={refreshing || loading}>
  {#if !errorMessage}
    <header
      class="mb-8 flex flex-col gap-6 border-b border-surface-200/10 pb-7 md:flex-row md:items-end md:justify-between"
    >
      <div class="min-w-0">
        <div
          class="mb-3 flex flex-wrap items-center gap-2 text-xs font-bold uppercase tracking-[0.2em] text-primary-300"
        >
          <span
            class="inline-block h-2 w-2 rounded-full bg-primary-300 shadow-[0_0_18px_var(--color-primary-300)]"
          ></span>Calm Daily Briefing
          {#if activeScopeLabel}
            <span
              class="rounded-full bg-primary-500/15 px-2.5 py-0.5 text-[11px] tracking-normal normal-case text-primary-200"
            >
              {activeScopeLabel}
            </span>
          {/if}
        </div>
        <h1
          class="max-w-3xl text-3xl font-semibold tracking-tight text-surface-50 md:text-5xl"
        >
          {digest.briefing?.headline || digest.headline}
        </h1>
        {#if hasLoaded}
          <p
            class="mt-3 max-w-2xl text-sm leading-relaxed text-surface-300 md:text-base"
          >
            {windowLabel(digest.windowStart)} – {windowLabel(digest.windowEnd)} ·
            {digest.totalFeeds}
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
        <label class="sr-only" for="briefing-scope">Briefing scope</label>
        <select
          id="briefing-scope"
          bind:this={scopeSelectEl}
          class="input w-auto min-w-44 max-w-64"
          value={selectedScopeValue}
          onchange={(event) => void handleScopeChange(event)}
        >
          <option value="">All feeds</option>
          {#if availableCategories.length > 0 || selectedCategory}
            <optgroup label="Categories">
              {#if selectedCategory && !availableCategories.includes(selectedCategory)}
                <option value="category:{selectedCategory}"
                  >{selectedCategory}</option
                >
              {/if}
              {#each availableCategories as category (category)}
                <option value="category:{category}">{category}</option>
              {/each}
            </optgroup>
          {/if}
          {#if availableFeeds.length > 0 || selectedFeedId}
            <optgroup label="Feeds">
              {#if selectedFeedId && !availableFeeds.some((feed) => feed.id === selectedFeedId)}
                <option value="feed:{selectedFeedId}"
                  >{selectedFeedTitle}</option
                >
              {/if}
              {#each availableFeeds as feed (feed.id)}
                <option value="feed:{feed.id}">{feed.title}</option>
              {/each}
            </optgroup>
          {/if}
        </select>

        {#if activeScopeLabel}
          <button
            type="button"
            class="btn preset-outlined-surface-300-700"
            onclick={clearScope}
            aria-label="All feeds — reset briefing scope"
          >
            All feeds
          </button>
        {/if}

        <label class="sr-only" for="briefing-window">Briefing window</label
        ><select
          id="briefing-window"
          bind:this={windowSelectEl}
          class="input w-auto min-w-36"
          bind:value={
            () => String(selectedDays),
            (nextValue) => {
              selectedDays = Number(nextValue) || 7;
            }
          }
          onchange={(event) => void handleWindowChange(event)}
          >{#each windowOptions as days (days)}<option
              value={String(days)}
              selected={selectedDays === days}
              >{formatWindowOptionLabel(days)}</option
            >{/each}</select
        ><button
          bind:this={refreshButtonEl}
          type="button"
          class="btn preset-filled-surface-200-800 {refreshing
            ? 'cursor-not-allowed'
            : ''}"
          onclick={(event) => void handleRefresh(event.currentTarget)}
          aria-disabled={refreshing}
          aria-busy={refreshing}
          aria-label="Refresh briefing"
          >{#if refreshing}<span
              aria-hidden="true"
              class="inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent"
            ></span>{:else}Refresh{/if}</button
        >
      </div>
    </header>
  {/if}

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
    {#if snapshotUnavailable}
      <div
        data-snapshot-unavailable
        class="mt-12 grid gap-8 {visibleHistory.length > 0
          ? 'lg:grid-cols-[minmax(0,1.55fr)_minmax(18rem,0.75fr)]'
          : ''}"
      >
        <div class="glass-card p-8 text-center">
          <p class="mb-2 text-lg font-medium text-surface-100">
            Saved snapshot unavailable
          </p>
          <p class="section-subtitle" role="alert">{errorMessage}</p>
          <div class="mt-6 flex flex-wrap justify-center gap-3">
            <button
              bind:this={retryButtonEl}
              type="button"
              class="btn preset-filled-primary-500"
              onclick={(event) =>
                void returnToLiveBriefing(event.currentTarget)}
            >
              Return to live briefing
            </button>
          </div>
        </div>
        {#if visibleHistory.length > 0}
          <aside aria-label="Briefing history">
            {@render historyPanel()}
          </aside>
        {/if}
      </div>
    {:else}
      <div class="glass-card mt-12 p-8 text-center">
        <p class="mb-2 text-lg font-medium text-surface-100">
          Briefing unavailable
        </p>
        <p class="section-subtitle" role="alert">{errorMessage}</p>
        <button
          bind:this={retryButtonEl}
          type="button"
          class="btn preset-filled-surface-200-800 mt-6"
          onclick={(event) => void handleRefresh(event.currentTarget)}
          >Retry</button
        >
      </div>
    {/if}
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

    {#if digest.isHistorical}
      <div
        class="mb-6 flex flex-col gap-3 rounded-2xl border border-primary-400/30 bg-primary-500/10 p-4 text-sm text-surface-100 sm:flex-row sm:items-center sm:justify-between"
        role="status"
      >
        <div class="flex flex-wrap items-center gap-2.5">
          <span
            class="inline-flex flex-none items-center rounded-full bg-primary-500/20 px-2.5 py-0.5 text-xs font-bold uppercase tracking-wider text-primary-200"
          >
            Saved snapshot
          </span>
          <p class="leading-relaxed text-surface-200">
            Viewing past briefing generated {snapshotDateLabel(
              digest.generatedAt,
            )}. Triage actions still update your live reading state.
          </p>
        </div>
        <button
          type="button"
          class="btn preset-filled-primary-500 flex-none"
          onclick={(event) => void returnToLiveBriefing(event.currentTarget)}
        >
          Return to live briefing
        </button>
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
          >{/if}{#if digest.isHistorical}<span
            class="rounded-full bg-primary-500/15 px-3 py-1.5 text-primary-200"
            >Snapshot · {snapshotDateLabel(digest.generatedAt)}</span
          >{:else if digest.cacheHit}<span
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
      <div
        class="grid gap-8 {visibleHistory.length > 0
          ? 'lg:grid-cols-[minmax(0,1.55fr)_minmax(18rem,0.75fr)]'
          : ''}"
      >
        <div class="glass-card p-10 text-center">
          <p class="mb-2 text-lg font-medium text-surface-100">
            Nothing needs your attention yet
          </p>
          <p class="section-subtitle">
            No eligible articles arrived in the selected window. Rejected,
            thumbs-down, and hidden-unread items stay out of the briefing.
          </p>
        </div>
        {#if visibleHistory.length > 0}
          <aside aria-label="Briefing history">
            {@render historyPanel()}
          </aside>
        {/if}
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
              {#each rankedStories as story, index (story.article.id)}
                {@const cardKey = `recommended:${story.article.id}`}
                {@const clusterLabel = storyClusterLabel(story)}
                <article
                  data-digest-card={cardKey}
                  data-digest-section="recommended"
                  data-article-id={story.article.id}
                  onfocusin={() => {
                    focusedCardKey = cardKey;
                  }}
                  class="group rounded-2xl border bg-surface-900/25 p-4 transition duration-300 hover:-translate-y-0.5 hover:border-primary-300/35 hover:bg-surface-900/45 md:p-5 {focusedCardKey ===
                  cardKey
                    ? 'border-primary-300/50 ring-1 ring-primary-300/45'
                    : 'border-surface-200/10'}"
                >
                  <div class="flex gap-4">
                    <div
                      class="flex h-8 w-8 flex-none items-center justify-center rounded-full text-xs font-bold text-surface-50"
                      style="background: color-mix(in oklch, {story.accent} 18%, transparent);"
                    >
                      {index + 1}
                    </div>
                    <div class="min-w-0 flex-1">
                      <div
                        class="mb-1.5 flex flex-wrap items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-surface-300"
                      >
                        <span style="color: {story.accent}"
                          >{story.section}</span
                        ><span>·</span><button
                          type="button"
                          class="inline-flex min-h-6 items-center rounded px-1.5 py-0.5 text-left transition hover:bg-surface-200/10 hover:text-primary-200"
                          aria-label="{formatFeedTitle(
                            story.article.feed_title,
                          )}, filter included stories by source"
                          onclick={(event) =>
                            void filterBySource(
                              story.article.feed_id,
                              formatFeedTitle(story.article.feed_title),
                              event.currentTarget,
                            )}
                          >{formatFeedTitle(story.article.feed_title)}</button
                        ><span>·</span><span
                          >{timeAgo(articleDate(story.article))}</span
                        ><span
                          class="rounded-full bg-surface-200/10 px-2 py-0.5"
                          >{story.status}</span
                        >{#if clusterLabel}<button
                            type="button"
                            data-cluster-filter
                            class="inline-flex min-h-6 items-center rounded-full bg-primary-500/10 px-2.5 py-0.5 text-primary-300 transition hover:bg-primary-500/20"
                            aria-label="{clusterLabel}, show {Math.max(
                              story.relatedArticleIds.length,
                              story.sourceCount,
                            )} clustered stories for {story.article.title}"
                            onclick={(event) =>
                              void filterByCluster(story, event.currentTarget)}
                            >{clusterLabel}</button
                          >{/if}
                      </div>
                      <a
                        data-digest-primary-link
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
                        class="block py-0.5 text-lg font-semibold leading-snug text-surface-50 transition group-hover:text-primary-200"
                        >{story.article.title}</a
                      >
                      {#if story.reason}<div
                          class="mt-2 line-clamp-2 text-sm leading-relaxed text-surface-300 [&_a]:text-primary-300 [&_a]:underline"
                        >
                          <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                          {@html renderDigestMarkdown(story.reason)}
                        </div>{/if}{#if story.uncertainty}<div
                          class="mt-2 text-xs text-warning-300 [&_a]:underline"
                        >
                          <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                          {@html renderDigestMarkdown(story.uncertainty)}
                        </div>{/if}
                      <div
                        class="mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-surface-200/10 pt-2.5 text-xs"
                      >
                        <div
                          class="flex flex-wrap items-center gap-x-3 gap-y-1"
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
                          >
                        </div>
                        {@render triageButtons(story.article, false)}
                      </div>
                    </div>
                  </div>
                </article>
              {/each}
            </div>{/if}
        </section>

        <aside class="space-y-8" aria-label="Themes and source coverage">
          <details
            open={digest.themes.length > 0}
            class="rounded-2xl border border-surface-200/10 bg-surface-900/20 p-5"
          >
            <summary
              class="flex min-h-7 cursor-pointer items-center text-lg font-semibold text-surface-50"
            >
              Themes <span class="ml-1 text-xs font-normal text-surface-300"
                >({digest.themes.length})</span
              >
            </summary>
            <div class="mt-4 space-y-4">
              {#each digest.themes as theme, themeIndex (theme.name)}<div>
                  <div class="text-sm font-semibold text-surface-100">
                    {theme.name}
                  </div>
                  <div
                    class="mt-1 text-xs leading-relaxed text-surface-300 [&_a]:text-primary-300 [&_a]:underline"
                  >
                    <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                    {@html renderDigestMarkdown(theme.summary)}
                  </div>
                  <div class="mt-2 space-y-2">
                    {#each theme.articles.slice(0, 3) as article (article.id)}
                      {@const cardKey = `theme:${themeIndex}:${article.id}`}
                      <article
                        data-digest-card={cardKey}
                        data-digest-section="theme:{themeIndex}"
                        data-article-id={article.id}
                        onfocusin={() => {
                          focusedCardKey = cardKey;
                        }}
                        class="rounded-xl border bg-surface-950/25 p-2.5 transition {focusedCardKey ===
                        cardKey
                          ? 'border-primary-300/50 ring-1 ring-primary-300/45'
                          : 'border-surface-200/10 hover:border-primary-300/30'}"
                      >
                        <div class="flex items-start justify-between gap-2">
                          <a
                            data-digest-primary-link
                            href={digestArticleHref(article.id)}
                            onauxclick={(e) => {
                              if (e.button === 1) {
                                writeDigestSectionQueue(
                                  theme.articles
                                    .slice(0, 3)
                                    .map((item) => item.id),
                                );
                              }
                            }}
                            onclick={(e) =>
                              void openDigestArticle(
                                e,
                                article,
                                theme.articles
                                  .slice(0, 3)
                                  .map((item) => item.id),
                              )}
                            class="line-clamp-2 min-h-6 flex-1 py-0.5 text-xs font-medium text-primary-300 hover:text-primary-200"
                            >{article.title}</a
                          >
                          <a
                            href={article.url}
                            target="_blank"
                            rel="noreferrer"
                            aria-label="Open source for {article.title}"
                            class="inline-flex min-h-6 min-w-6 flex-none items-center justify-center text-xs text-surface-400 hover:text-primary-200"
                            ><span aria-hidden="true">↗</span></a
                          >
                        </div>
                        <div class="mt-1.5 border-t border-surface-200/10 pt-1">
                          {@render triageButtons(article, true)}
                        </div>
                      </article>{/each}
                  </div>
                </div>{/each}{#if digest.themes.length === 0}<p
                  class="text-sm text-surface-300"
                >
                  No recurring theme crossed the briefing threshold yet.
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
                  onclick={(event) =>
                    void filterBySource(
                      feed.feedId,
                      feed.title,
                      event.currentTarget,
                    )}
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

          {@render historyPanel()}
        </aside>
      </div>

      <section
        class="mt-10 rounded-3xl border border-surface-200/10 bg-surface-900/15 p-5 md:p-7"
        aria-labelledby="all-included"
      >
        <div
          class="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between"
        >
          <div>
            <div
              class="text-[11px] font-bold uppercase tracking-[0.18em] text-primary-300"
            >
              Complete set
            </div>
            <h2
              id="all-included"
              bind:this={allIncludedHeadingEl}
              tabindex="-1"
              class="scroll-mt-6 text-2xl font-semibold tracking-tight text-surface-50"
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
              bind:this={allIncludedSearchEl}
              class="input w-48"
              type="search"
              placeholder="Filter stories"
              bind:value={allQuery}
              oninput={() => {
                resetIncludedPagination();
                if (allQuery.trim().length > 0) {
                  showAll = true;
                }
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
                onclick={(event) =>
                  void clearClusterFilter(event.currentTarget)}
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
                onclick={(event) => void clearSourceFilter(event.currentTarget)}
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
                onclick={(event) => void clearQueryFilter(event.currentTarget)}
              >
                <span>Filter: “{allQuery.trim()}”</span>
                <span aria-hidden="true">×</span>
              </button>
            {/if}
            <button
              bind:this={clearIncludedFiltersButtonEl}
              type="button"
              data-clear-all-filters
              class="inline-flex min-h-6 items-center rounded px-2 py-0.5 text-primary-300 underline hover:text-primary-200"
              onclick={(event) =>
                void clearIncludedFilters(event.currentTarget)}
            >
              Clear all
            </button>
          </div>
        {/if}
        {#if isAllListVisible}<div class="mt-5 grid gap-2 md:grid-cols-2">
            {#each visibleAllArticles as article (article.id)}
              {@const cardKey = `included:${article.id}`}
              <article
                data-digest-card={cardKey}
                data-digest-section="included"
                data-article-id={article.id}
                onfocusin={() => {
                  focusedCardKey = cardKey;
                }}
                class="flex flex-col gap-2 rounded-xl border bg-surface-900/20 p-3 transition {focusedCardKey ===
                cardKey
                  ? 'border-primary-300/50 ring-1 ring-primary-300/45'
                  : 'border-surface-200/10 hover:border-primary-300/30'}"
              >
                <div class="flex items-start gap-3">
                  <div class="min-w-0 flex-1">
                    <a
                      id="digest-included-title-{article.id}"
                      data-digest-primary-link
                      href={digestArticleHref(article.id)}
                      onauxclick={(e) => {
                        if (e.button === 1) {
                          writeDigestSectionQueue(filteredAllArticleIds);
                        }
                      }}
                      onclick={(e) =>
                        void openDigestArticle(
                          e,
                          article,
                          filteredAllArticleIds,
                        )}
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
                </div>
                <div class="border-t border-surface-200/10 pt-1.5">
                  {@render triageButtons(article, true)}
                </div>
              </article>{/each}
          </div>
          {#if remainingIncludedCount > 0}
            <PaginationControl
              bind:buttonEl={includedPaginationButtonEl}
              summary="Showing {visibleAllArticles.length} of {filteredAllArticles.length} stories"
              label="Show {Math.min(
                INCLUDED_PAGE_SIZE,
                remainingIncludedCount,
              )} more"
              busyAnnouncement="Loading more included stories."
              disabled={refreshing}
              onActivate={(button) => showMoreIncludedArticles(button)}
            />
          {/if}
          {#if filteredAllArticles.length === 0}<p
              class="mt-5 rounded-xl border border-dashed border-surface-200/15 p-5 text-sm text-surface-300"
            >
              No included articles match that filter.
            </p>{/if}{/if}
      </section>
    {/if}
  {/if}
</div>
