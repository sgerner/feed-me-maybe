<script lang="ts">
  import { getContext, onMount, tick, untrack } from 'svelte';
  import { SvelteURLSearchParams } from 'svelte/reactivity';
  import { afterNavigate, goto } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import { syncFeeds } from '#lib/feeds.ts';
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
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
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
  import {
    briefingFromLegacy,
    createBriefingRequestSignal,
    createBriefingRequestTracker,
    formatFeedTitle,
    normalizeBriefingHistory,
    selectCachedBriefingForWindow,
  } from '#lib/client/digest.ts';

  const DEFAULT_WINDOW_DAYS = 7;
  const MIN_WINDOW_DAYS = 1;
  const MAX_WINDOW_DAYS = 30;
  const PRESET_WINDOW_DAYS = [1, 3, 7, 14, 30] as const;
  const INCLUDED_PAGE_SIZE = 60;

  type RankedStory = DigestStory & {
    section: string;
    accent: string;
  };

  type DigestQueryParams = {
    days: number;
    category: string | null;
    feedId: string | null;
    signature: string | null;
  };

  type ScopeFeedOption = {
    id: string;
    title: string;
    category: string | null;
  };

  type NonFallbackError = Error & {
    skipOfflineFallback?: boolean;
  };

  let { data = {} }: { data?: Record<string, unknown> } = $props();

  function parseQueryFromUrl(url: {
    searchParams: { get(name: string): string | null };
  }): DigestQueryParams {
    const rawDays =
      url.searchParams.get('days') || url.searchParams.get('windowDays');
    const parsedDays = rawDays ? Number(rawDays) : DEFAULT_WINDOW_DAYS;
    const days =
      Number.isInteger(parsedDays) &&
      parsedDays >= MIN_WINDOW_DAYS &&
      parsedDays <= MAX_WINDOW_DAYS
        ? parsedDays
        : DEFAULT_WINDOW_DAYS;
    const category = url.searchParams.get('category')?.trim() || null;
    const rawFeed =
      url.searchParams.get('feedId') ?? url.searchParams.get('feed');
    const feedId = !category && rawFeed?.trim() ? rawFeed.trim() : null;
    const signature = url.searchParams.get('signature')?.trim() || null;
    return { days, category, feedId, signature };
  }

  function buildQueryKey(params: DigestQueryParams): string {
    return `${params.days}\u0000${params.category ?? ''}\u0000${params.feedId ?? ''}\u0000${params.signature ?? ''}`;
  }

  function isServerSnapshot(
    candidate: Record<string, unknown>,
  ): candidate is WeeklyDigest & Record<string, unknown> {
    return (
      Boolean(candidate) &&
      typeof candidate === 'object' &&
      'headline' in candidate &&
      Boolean((candidate as Partial<WeeklyDigest>).isHistorical)
    );
  }

  function isServerSignatureUnavailable(
    candidate: Record<string, unknown>,
  ): candidate is {
    signatureUnavailable: true;
    requestedSignature?: string;
    windowDays?: number;
    category?: string | null;
    feedId?: string | null;
    history?: DigestHistoryEntry[];
  } {
    return (
      Boolean(candidate) &&
      typeof candidate === 'object' &&
      candidate.signatureUnavailable === true
    );
  }

  function formatWindowOptionLabel(days: number): string {
    return days === 1 ? 'Past day' : `Past ${days} days`;
  }

  const initialState = untrack(() => {
    const parsedUrl = parseQueryFromUrl(
      pageStore.shallow?.url ?? pageStore.url,
    );
    if (isServerSnapshot(data)) {
      const hydrated = briefingFromLegacy(data as unknown as WeeklyDigest);
      const query: DigestQueryParams = {
        days: hydrated.windowDays || parsedUrl.days,
        category: hydrated.category ?? parsedUrl.category,
        feedId: hydrated.feedId ?? parsedUrl.feedId,
        signature: hydrated.signature || parsedUrl.signature,
      };
      return {
        digest: hydrated,
        loading: false,
        hasLoaded: true,
        errorMessage: '',
        query,
        queryKey: buildQueryKey(query),
      };
    }
    if (isServerSignatureUnavailable(data)) {
      const query: DigestQueryParams = {
        days:
          typeof data.windowDays === 'number' && data.windowDays > 0
            ? data.windowDays
            : parsedUrl.days,
        category:
          typeof data.category === 'string' && data.category.trim()
            ? data.category.trim()
            : parsedUrl.category,
        feedId:
          typeof data.feedId === 'string' && data.feedId.trim()
            ? data.feedId.trim()
            : parsedUrl.feedId,
        signature:
          typeof data.requestedSignature === 'string' &&
          data.requestedSignature.trim()
            ? data.requestedSignature.trim()
            : parsedUrl.signature,
      };
      return {
        digest: {
          ...EMPTY_DIGEST,
          history: normalizeBriefingHistory(data.history),
        },
        loading: false,
        hasLoaded: true,
        errorMessage: 'Saved briefing snapshot is no longer available.',
        query,
        queryKey: buildQueryKey(query),
      };
    }
    return {
      digest: EMPTY_DIGEST,
      loading: true,
      hasLoaded: false,
      errorMessage: '',
      query: parsedUrl,
      queryKey: '',
    };
  });

  let digest = $state<WeeklyDigest>(initialState.digest);
  let loading = $state(initialState.loading);
  let hasLoaded = $state(initialState.hasLoaded);
  let refreshing = $state(false);
  let errorMessage = $state(initialState.errorMessage);
  let statusAnnouncement = $state('');
  let selectedDays = $state(initialState.query.days);
  let selectedCategory = $state<string | null>(initialState.query.category);
  let selectedFeedId = $state<string | null>(initialState.query.feedId);
  let selectedSignature = $state<string | null>(initialState.query.signature);
  let lastLoadedQueryKey = $state(initialState.queryKey);
  let showAll = $state(false);
  let allQuery = $state('');
  let activeFeedId = $state<string | null>(null);
  let activeFeedTitle = $state('');
  let activeClusterFilter = $state<{
    title: string;
    articleIds: string[];
  } | null>(null);
  let includedPagination = $state({ key: '', pages: 1 });
  let pendingArticleIds = $state<Record<string, true>>({});
  let focusedCardKey = $state<string | null>(null);
  let usingCachedFallback = $state(false);
  let fallbackWindowNotice = $state<{
    requestedDays: number;
    loadedDays: number;
  } | null>(null);

  let scopeSelectEl = $state<HTMLSelectElement | null>(null);
  let windowSelectEl = $state<HTMLSelectElement | null>(null);
  let refreshButtonEl = $state<HTMLButtonElement | null>(null);
  let retryButtonEl = $state<HTMLButtonElement | null>(null);
  let returnToLiveButtonEl = $state<HTMLButtonElement | null>(null);
  let allIncludedHeadingEl = $state<HTMLElement | null>(null);
  let allIncludedSearchEl = $state<HTMLInputElement | null>(null);
  let toggleIncludedListButtonEl = $state<HTMLButtonElement | null>(null);
  let clearIncludedFiltersButtonEl = $state<HTMLButtonElement | null>(null);
  let includedPaginationButtonEl = $state<HTMLButtonElement | null>(null);

  const requestTracker = createBriefingRequestTracker();
  const openCachedArticle = getContext<
    ((article: OfflineArticle) => Promise<void>) | undefined
  >('openCachedArticle');
  const shortcutShell = getContext<ShortcutShellContext | undefined>(
    SHORTCUT_SHELL_CONTEXT_KEY,
  );

  function offlineScope(): string {
    return String(pageStore.data.userId || 'admin');
  }

  const windowOptions = $derived.by(() => {
    const seen: Record<number, true> = Object.create(null);
    const values: number[] = [];
    const addOption = (days: number) => {
      if (
        Number.isInteger(days) &&
        days >= MIN_WINDOW_DAYS &&
        days <= MAX_WINDOW_DAYS &&
        !seen[days]
      ) {
        seen[days] = true;
        values.push(days);
      }
    };
    for (const preset of PRESET_WINDOW_DAYS) addOption(preset);
    addOption(selectedDays);
    addOption(digest.windowDays);
    return values.sort((a, b) => a - b);
  });

  const availableCategories = $derived.by<string[]>(() => {
    const raw = pageStore.data.feedCategories;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (item): item is string =>
          typeof item === 'string' && item.trim().length > 0,
      )
      .map((item) => item.trim());
  });

  const availableFeeds = $derived.by<ScopeFeedOption[]>(() => {
    const raw = pageStore.data.feeds;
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

  const activePageUrl = $derived(pageStore.shallow?.url ?? pageStore.url);

  const digestSource = $derived(
    validateStreamOrigin(`${activePageUrl.pathname}${activePageUrl.search}`) ??
      '/digest',
  );

  function buildDigestHref(params: DigestQueryParams): string {
    const search = new SvelteURLSearchParams();
    if (params.days !== DEFAULT_WINDOW_DAYS) {
      search.set('days', String(params.days));
    }
    if (params.category) search.set('category', params.category);
    else if (params.feedId) search.set('feedId', params.feedId);
    if (params.signature) search.set('signature', params.signature);
    const qs = search.toString();
    return qs ? `/digest?${qs}` : '/digest';
  }

  function syncDigestUrl(params: DigestQueryParams): void {
    const target = buildDigestHref(params);
    const current = `${activePageUrl.pathname}${activePageUrl.search}`;
    if (target !== current) {
      void goto(target, { replace: true, shallow: true, reset: false }).catch(
        () => undefined,
      );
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

  async function buildOfflineModalArticle(article: {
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
  }): Promise<OfflineArticle> {
    const cached = await getCachedArticles(offlineScope()).catch(() => []);
    const found = cached.find((item) => item.id === article.id);
    const fromDigest = findDigestArticle(digest, article.id);
    if (found) {
      if (found.content?.trim()) return found;
      const preferredSummary =
        fromDigest?.summary ?? article.summary ?? found.summary ?? null;
      const preferredAuthor =
        found.author ?? article.author ?? fromDigest?.author ?? null;
      return {
        ...found,
        ...(preferredAuthor ? { author: preferredAuthor } : {}),
        ...(preferredSummary ? { summary: preferredSummary } : {}),
      };
    }
    const feedId = article.feed_id ?? fromDigest?.feed_id ?? undefined;
    const author = article.author ?? fromDigest?.author ?? null;
    const summary = article.summary ?? fromDigest?.summary ?? null;
    return {
      id: article.id,
      ...(feedId ? { feed_id: feedId } : {}),
      url: article.url,
      title: article.title,
      ...(author ? { author } : {}),
      ...(summary ? { summary } : {}),
      feed_title: article.feed_title ?? fromDigest?.feed_title ?? null,
      published_at: article.published_at ?? fromDigest?.published_at ?? null,
      fetched_at: article.fetched_at ?? fromDigest?.fetched_at ?? null,
      read: isTrue(article.read ?? fromDigest?.read),
      saved: isTrue(article.saved ?? fromDigest?.saved),
      hidden: isTrue(article.hidden ?? fromDigest?.hidden),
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
      await openCachedArticle(await buildOfflineModalArticle(article));
    }
  }

  async function openArticleViaKeyboard(
    article: DigestArticle,
    sectionIds: readonly string[],
  ): Promise<void> {
    writeDigestSectionQueue(sectionIds);
    if (
      (usingCachedFallback || navigator.onLine === false) &&
      openCachedArticle
    ) {
      await openCachedArticle(await buildOfflineModalArticle(article));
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

  const retainedArticleCount = $derived(digest.allArticles.length);
  const hasBoundedArticleSet = $derived(
    digest.totalArticles > retainedArticleCount && retainedArticleCount > 0,
  );

  const displayedActiveFeeds = $derived.by<WeeklyDigest['activeFeeds']>(() => {
    if (!hasBoundedArticleSet && !usingCachedFallback) {
      return digest.activeFeeds.filter((feed) => feed.count > 0);
    }
    const countsById: Record<
      string,
      { feedId: string; title: string; count: number }
    > = Object.create(null);
    for (const article of digest.allArticles) {
      const feedId =
        typeof article.feed_id === 'string' && article.feed_id.trim().length > 0
          ? article.feed_id
          : formatFeedTitle(article.feed_title, 'Unknown Feed');
      const existing = countsById[feedId];
      if (existing) {
        existing.count += 1;
      } else {
        countsById[feedId] = {
          feedId,
          title: formatFeedTitle(article.feed_title, 'Unknown Feed'),
          count: 1,
        };
      }
    }
    for (const feed of digest.activeFeeds) {
      const entry = countsById[feed.feedId];
      if (entry && feed.title) {
        entry.title = formatFeedTitle(feed.title, entry.title);
      }
    }
    return Object.values(countsById).sort(
      (a, b) => b.count - a.count || a.title.localeCompare(b.title),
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
    const clusterIds = activeClusterFilter
      ? new Set(activeClusterFilter.articleIds)
      : null;

    return digest.allArticles.filter((article) => {
      if (clusterIds && !clusterIds.has(article.id)) return false;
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

  async function showMoreIncludedArticles(trigger?: HTMLButtonElement | null) {
    const focusGuard = createFocusGuard(trigger ?? includedPaginationButtonEl);
    const previousVisibleCount = visibleAllArticles.length;
    const firstNewItemId =
      filteredAllArticles[previousVisibleCount]?.id ?? null;
    const currentPages =
      includedPagination.key === includedSliceKey
        ? includedPagination.pages
        : 1;
    includedPagination = {
      key: includedSliceKey,
      pages: currentPages + 1,
    };
    await tick();
    const lastItemId = visibleAllArticles.at(-1)?.id ?? null;
    restorePaginationFocus({
      guard: focusGuard,
      firstNewItemId,
      lastItemId,
      resolveItemAnchor: (id) => findElementById(`digest-included-title-${id}`),
      paginationButton: () => includedPaginationButtonEl,
      fallbackTarget: () =>
        toggleIncludedListButtonEl ??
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
    return value instanceof Error && value.message
      ? value.message
      : typeof value === 'string' && value
        ? value
        : 'Unable to load the calm daily briefing.';
  }

  function storyClusterLabel(story: DigestStory): string | null {
    if (story.sourceCount > 1) {
      return `${story.sourceCount} sources`;
    }
    if (story.relatedArticleIds.length > 1) {
      return `+${story.relatedArticleIds.length - 1} related`;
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
      ...(article.author ? { author: article.author } : {}),
      ...(article.summary ? { summary: article.summary } : {}),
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

    const updateStories = (stories: DigestStory[]) =>
      shouldRemove
        ? stories.filter((story) => story.article.id !== articleId)
        : stories.map((story) => patchStoryForAction(story, articleId, action));

    const nextThemes = (current.themes || [])
      .map((theme) => ({
        ...theme,
        articles: shouldRemove
          ? theme.articles.filter((item) => item.id !== articleId)
          : theme.articles.map((item) =>
              item.id === articleId
                ? patchArticleForAction(item, action)
                : item,
            ),
      }))
      .filter((theme) => !shouldRemove || theme.articles.length > 0);

    const readCount = nextAllArticles.filter((item) =>
      isTrue(item.read),
    ).length;
    const unreadCount = nextAllArticles.length - readCount;
    const savedCount = nextAllArticles.filter((item) =>
      isTrue(item.saved),
    ).length;
    const hiddenReadCount = nextAllArticles.filter(
      (item) => isTrue(item.hidden) && isTrue(item.read),
    ).length;
    const removedCount = Math.max(
      0,
      current.allArticles.length - nextAllArticles.length,
    );
    const nextDeduplicated = Math.max(
      0,
      current.deduplicatedArticles - removedCount,
    );

    return {
      ...current,
      totalArticles: nextAllArticles.length,
      totalFeeds: new Set(
        nextAllArticles
          .map((item) => item.feed_id)
          .filter((id): id is string => Boolean(id)),
      ).size,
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
        eligibleArticles: nextAllArticles.length,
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
    ).filter((element) => {
      if (typeof element.getClientRects === 'function') {
        const rects = element.getClientRects();
        if (rects.length > 0) return true;
      }
      return !element.closest('[hidden]');
    });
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
      (
        nextCard?.querySelector<HTMLElement>('[data-digest-primary-link]') ??
        refreshButtonEl ??
        windowSelectEl
      )?.focus({ preventScroll: true });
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
      () => toggleIncludedListButtonEl,
      () => allIncludedHeadingEl ?? findElementById('all-included'),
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
    if (typeof feedId === 'string' && feedId.trim().length > 0) {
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

  function buildOfflineCacheId(
    windowDays: number,
    category: string | null,
    feedId: string | null,
  ): string {
    if (category) {
      return `briefing-cat-${encodeURIComponent(category)}-${windowDays}`;
    }
    if (feedId) {
      return `briefing-feed-${encodeURIComponent(feedId)}-${windowDays}`;
    }
    return `briefing-${windowDays}`;
  }

  async function loadDigest(
    options: {
      sync?: boolean;
      force?: boolean;
      query?: DigestQueryParams;
    } = {},
  ) {
    const query: DigestQueryParams = options.query ?? {
      days: Number(selectedDays) || DEFAULT_WINDOW_DAYS,
      category: selectedCategory,
      feedId: selectedFeedId,
      signature: options.force ? null : selectedSignature,
    };
    const queryKey = buildQueryKey(query);
    lastLoadedQueryKey = queryKey;
    const {
      requestId: currentRequest,
      controller: requestController,
      release,
    } = requestTracker.begin(queryKey);
    const { signal, cleanup: clearRequestTimeout } =
      createBriefingRequestSignal(requestController.signal);

    if (!hasLoaded) loading = true;
    else refreshing = true;
    statusAnnouncement = query.signature
      ? 'Opening saved briefing snapshot.'
      : hasLoaded
        ? 'Refreshing briefing.'
        : 'Loading briefing.';
    errorMessage = '';

    try {
      if (options.sync && !query.signature) {
        await syncFeeds({ silent: true });
      }
      if (requestController.signal.aborted) {
        return;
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
        if (res.status === 404 || res.status === 400 || res.status === 401) {
          let serverError =
            res.status === 401
              ? 'Unauthorized'
              : res.status === 404
                ? 'Saved briefing snapshot is no longer available.'
                : 'Failed to load the briefing.';
          try {
            const payload = (await res.json()) as { error?: unknown };
            if (typeof payload?.error === 'string' && payload.error.trim()) {
              serverError = payload.error.trim();
            }
          } catch {
            // Keep default status message when body is non-JSON.
          }
          const nonFallbackErr: NonFallbackError = new Error(serverError);
          nonFallbackErr.skipOfflineFallback = true;
          throw nonFallbackErr;
        }
        throw new Error('Failed to load the briefing.');
      }

      const loaded = briefingFromLegacy((await res.json()) as WeeklyDigest);
      if (
        requestController.signal.aborted ||
        !requestTracker.isCurrent(currentRequest) ||
        lastLoadedQueryKey !== queryKey
      ) {
        return;
      }
      if (
        !query.signature &&
        typeof loaded.windowDays === 'number' &&
        loaded.windowDays > 0 &&
        loaded.windowDays !== query.days
      ) {
        const mismatchErr: NonFallbackError = new Error(
          'Failed to load the briefing for the selected window.',
        );
        mismatchErr.skipOfflineFallback = true;
        throw mismatchErr;
      }

      const nextDays = loaded.windowDays || query.days;
      const nextCategory: string | null =
        loaded.category ?? query.category ?? null;
      const nextFeedId: string | null = loaded.feedId ?? query.feedId ?? null;
      const nextSignature: string | null = loaded.isHistorical
        ? loaded.signature || null
        : null;
      const normalizedData: WeeklyDigest =
        loaded.windowDays === nextDays
          ? loaded
          : { ...loaded, windowDays: nextDays };

      if (
        normalizedData.synthesisStatus !== 'empty' &&
        normalizedData.totalArticles > 0
      ) {
        void cacheDigest(offlineScope(), {
          id: buildOfflineCacheId(nextDays, nextCategory, nextFeedId),
          generatedAt: normalizedData.generatedAt,
          payload: normalizedData as unknown as OfflineJsonValue,
        }).catch(() => undefined);
      }

      usingCachedFallback = false;
      fallbackWindowNotice = null;
      resetIncludedPagination();
      revalidateIncludedFilters(normalizedData);
      digest = normalizedData;
      selectedDays = nextDays;
      selectedCategory = nextCategory;
      selectedFeedId = nextFeedId;
      selectedSignature = nextSignature;
      const resolvedQuery: DigestQueryParams = {
        days: nextDays,
        category: nextCategory,
        feedId: nextFeedId,
        signature: nextSignature,
      };
      lastLoadedQueryKey = buildQueryKey(resolvedQuery);
      syncDigestUrl(resolvedQuery);
      hasLoaded = true;

      if (normalizedData.isHistorical) {
        statusAnnouncement = `Viewing saved briefing snapshot from ${snapshotDateLabel(normalizedData.generatedAt)}.`;
      } else if (
        normalizedData.synthesisStatus === 'empty' ||
        normalizedData.totalArticles === 0
      ) {
        statusAnnouncement =
          'No eligible stories arrived in the selected window.';
      } else if (normalizedData.synthesisStatus === 'fallback') {
        statusAnnouncement = `AI synthesis unavailable; showing heuristic fallback briefing for ${normalizedData.totalArticles} eligible stories from ${normalizedData.totalFeeds} feeds.`;
        if (options.force) {
          addToast(
            'AI synthesis unavailable — showing heuristic fallback briefing.',
            'warning',
          );
        }
      } else if (
        normalizedData.synthesisStatus === 'ai' &&
        normalizedData.aiGenerated
      ) {
        statusAnnouncement = `AI briefing ready. ${normalizedData.totalArticles} eligible stories from ${normalizedData.totalFeeds} feeds.`;
      } else {
        statusAnnouncement = `Heuristic briefing ready (AI disabled). ${normalizedData.totalArticles} eligible stories from ${normalizedData.totalFeeds} feeds.`;
      }
    } catch (err) {
      if (requestController.signal.aborted) return;
      if (
        !requestTracker.isCurrent(currentRequest) ||
        lastLoadedQueryKey !== queryKey
      ) {
        return;
      }

      const skipOffline = Boolean(
        (err as NonFallbackError)?.skipOfflineFallback,
      );
      if (!skipOffline) {
        const cached = await getCachedDigests(offlineScope(), 12).catch(
          () => [],
        );
        if (
          requestController.signal.aborted ||
          !requestTracker.isCurrent(currentRequest) ||
          lastLoadedQueryKey !== queryKey
        ) {
          return;
        }
        const selectedCached = query.signature
          ? (() => {
              const exactSig = cached.find((item) => {
                if (!item?.payload || typeof item.payload !== 'object') {
                  return false;
                }
                const payload = item.payload as Partial<WeeklyDigest>;
                return payload.signature === query.signature;
              });
              return exactSig
                ? { entry: exactSig, exactWindow: true }
                : undefined;
            })()
          : selectCachedBriefingForWindow(cached, query.days, {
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
          selectedCategory = nextDigest.category ?? query.category ?? null;
          selectedFeedId = nextDigest.feedId ?? query.feedId ?? null;
          selectedSignature = query.signature
            ? nextDigest.signature || query.signature
            : null;
          const fallbackQuery: DigestQueryParams = {
            days: loadedDays,
            category: selectedCategory,
            feedId: selectedFeedId,
            signature: selectedSignature,
          };
          lastLoadedQueryKey = buildQueryKey(fallbackQuery);
          syncDigestUrl(fallbackQuery);
          usingCachedFallback = true;
          fallbackWindowNotice = { requestedDays: query.days, loadedDays };
          hasLoaded = true;
          errorMessage = '';
          statusAnnouncement =
            query.days !== loadedDays
              ? `Offline fallback: ${formatWindowOptionLabel(query.days)} is not cached; showing cached ${formatWindowOptionLabel(loadedDays)} briefing with ${nextDigest.allArticles.length} cached stories.`
              : `Offline mode: showing cached ${formatWindowOptionLabel(loadedDays)} briefing with ${nextDigest.allArticles.length} cached stories.`;
          if (options.force) {
            addToast(
              'Unable to refresh briefing — showing cached briefing.',
              'warning',
            );
          }
          return;
        }
      }

      selectedDays = query.days;
      errorMessage = formatError(err);
      statusAnnouncement = '';
    } finally {
      clearRequestTimeout();
      release();
      if (requestTracker.isCurrent(currentRequest)) {
        loading = false;
        refreshing = false;
        hasLoaded = true;
      }
    }
  }

  async function applyQueryTransition(
    nextQuery: DigestQueryParams,
  ): Promise<void> {
    resetIncludedPagination();
    selectedDays = nextQuery.days;
    selectedCategory = nextQuery.category;
    selectedFeedId = nextQuery.feedId;
    selectedSignature = nextQuery.signature;
    syncDigestUrl(nextQuery);
    await loadDigest({ query: nextQuery });
  }

  function isButtonClickEvent(
    value: unknown,
  ): value is MouseEvent & { currentTarget: HTMLButtonElement } {
    return (
      value !== null && typeof value === 'object' && 'preventDefault' in value
    );
  }

  async function handleRefresh(
    eventOrTrigger?:
      | (MouseEvent & { currentTarget: HTMLButtonElement })
      | HTMLButtonElement
      | null,
  ) {
    const isClickEvent = isButtonClickEvent(eventOrTrigger);
    const trigger = isClickEvent
      ? eventOrTrigger.currentTarget
      : (eventOrTrigger ?? null);

    if (isClickEvent && guardAriaDisabledClick(eventOrTrigger, refreshing)) {
      return;
    }
    if (!isClickEvent && refreshing) {
      return;
    }

    const focusGuard = createFocusGuard(
      trigger ?? refreshButtonEl ?? retryButtonEl,
    );
    const liveQuery: DigestQueryParams = {
      days: Number(selectedDays) || DEFAULT_WINDOW_DAYS,
      category: selectedCategory,
      feedId: selectedFeedId,
      signature: null,
    };
    selectedSignature = null;
    syncDigestUrl(liveQuery);

    const refreshPromise = loadDigest({ force: true, query: liveQuery });
    await tick();
    if (
      refreshButtonEl &&
      typeof document !== 'undefined' &&
      !refreshButtonEl.contains(document.activeElement)
    ) {
      focusGuard.focusInterim(() => refreshButtonEl);
    }
    await refreshPromise;
    await tick();
    focusGuard.restore(
      errorMessage
        ? [() => retryButtonEl, () => refreshButtonEl]
        : [() => refreshButtonEl, () => retryButtonEl],
    );
  }

  async function handleWindowChange(event: Event) {
    const selectEl = event.currentTarget as HTMLSelectElement;
    const focusGuard = createFocusGuard(selectEl);
    const nextDays = Number(selectEl.value) || DEFAULT_WINDOW_DAYS;
    await applyQueryTransition({
      days: nextDays,
      category: selectedCategory,
      feedId: selectedFeedId,
      signature: null,
    });
    await tick();
    focusGuard.restore([() => windowSelectEl, () => retryButtonEl]);
  }

  async function handleScopeChange(event: Event) {
    const selectEl = event.currentTarget as HTMLSelectElement;
    const focusGuard = createFocusGuard(selectEl);
    const value = selectEl.value;
    let category: string | null = null;
    let feedId: string | null = null;
    if (value.startsWith('category:')) {
      category = value.slice('category:'.length) || null;
    } else if (value.startsWith('feed:')) {
      feedId = value.slice('feed:'.length) || null;
    }
    await applyQueryTransition({
      days: selectedDays,
      category,
      feedId,
      signature: null,
    });
    await tick();
    focusGuard.restore([
      () => scopeSelectEl,
      () => windowSelectEl,
      () => refreshButtonEl,
    ]);
  }

  async function resetScopeToAllFeeds(trigger?: HTMLButtonElement | null) {
    const focusGuard = createFocusGuard(trigger ?? scopeSelectEl);
    await applyQueryTransition({
      days: selectedDays,
      category: null,
      feedId: null,
      signature: null,
    });
    await tick();
    focusGuard.restore([() => scopeSelectEl, () => windowSelectEl]);
  }

  async function openHistorySnapshot(
    entry: DigestHistoryEntry,
    trigger?: HTMLButtonElement | null,
  ) {
    const focusGuard = trigger ? createFocusGuard(trigger) : null;
    const isLegacySignature =
      !entry.signature || entry.signature.startsWith('legacy-');
    await applyQueryTransition({
      days: entry.windowDays || selectedDays,
      category: entry.category ?? null,
      feedId: entry.feedId ?? null,
      signature: isLegacySignature ? null : entry.signature,
    });
    await tick();
    focusGuard?.restore(
      errorMessage
        ? [
            () => returnToLiveButtonEl,
            () => retryButtonEl,
            () => refreshButtonEl,
          ]
        : [() => windowSelectEl, () => refreshButtonEl],
    );
  }

  async function returnToLiveBriefing(trigger?: HTMLButtonElement | null) {
    const focusGuard = createFocusGuard(trigger ?? refreshButtonEl);
    await applyQueryTransition({
      days: selectedDays,
      category: selectedCategory,
      feedId: selectedFeedId,
      signature: null,
    });
    await tick();
    focusGuard.restore(
      errorMessage
        ? [() => retryButtonEl, () => refreshButtonEl, () => windowSelectEl]
        : [() => refreshButtonEl, () => windowSelectEl],
    );
  }

  function isActiveHistoryItem(entry: DigestHistoryEntry): boolean {
    if (selectedSignature) {
      return entry.signature === selectedSignature;
    }
    return Boolean(digest.signature && entry.signature === digest.signature);
  }

  afterNavigate(({ type }) => {
    if (type === 'goto') return;
    const urlQuery = parseQueryFromUrl(activePageUrl);
    const urlKey = buildQueryKey(urlQuery);
    if (urlKey !== lastLoadedQueryKey) {
      resetIncludedPagination();
      selectedDays = urlQuery.days;
      selectedCategory = urlQuery.category;
      selectedFeedId = urlQuery.feedId;
      selectedSignature = urlQuery.signature;
      void loadDigest({ query: urlQuery });
    }
  });

  onMount(() => {
    const unregisterShortcuts = shortcutShell?.registerViewHandler({
      onShortcut: handleDigestShortcut,
    });

    const initialRefresh = ['1', 'true'].includes(
      (activePageUrl.searchParams.get('refresh') || '').trim().toLowerCase(),
    );

    if (!hasLoaded || initialRefresh) {
      const mountQuery: DigestQueryParams = {
        days: selectedDays,
        category: selectedCategory,
        feedId: selectedFeedId,
        signature: initialRefresh ? null : selectedSignature,
      };
      syncDigestUrl(mountQuery);
      void loadDigest({ force: initialRefresh, query: mountQuery });
    }

    const handleOfflineSynced = () => {
      if (!selectedSignature && !loading && !refreshing) {
        void loadDigest();
      }
    };
    const handleOnline = () => {
      if (
        usingCachedFallback &&
        !selectedSignature &&
        !loading &&
        !refreshing
      ) {
        void loadDigest();
      }
    };
    window.addEventListener(
      'fmm:offline-mutations-synced',
      handleOfflineSynced,
    );
    window.addEventListener('online', handleOnline);

    return () => {
      unregisterShortcuts?.();
      window.removeEventListener(
        'fmm:offline-mutations-synced',
        handleOfflineSynced,
      );
      window.removeEventListener('online', handleOnline);
      requestTracker.abortAll();
    };
  });
</script>

<svelte:head>
  <title>Calm Daily Briefing · Feed Me Maybe</title>
  <meta
    name="description"
    content="A calm, source-grounded briefing from your complete eligible reading set."
  />
</svelte:head>

{#snippet triageControls(article: DigestArticle, compact = false)}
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
      pressedClass="text-success-300"
      disabled={isPending}
      pressed={saved}
      label="Save"
      accessibleLabel={`Save ${article.title}`}
      labelClass={compact ? 'sr-only sm:not-sr-only' : undefined}
      contextKey={article.id}
      title={saved ? 'Remove from saved (s)' : 'Save story (s)'}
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
            onclick={(event) =>
              void openHistorySnapshot(item, event.currentTarget)}
          >
            <div class="min-w-0 flex-1">
              <div class="line-clamp-2 font-medium text-surface-100">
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
            class="rounded-full border border-primary-400/30 bg-primary-500/10 px-2.5 py-0.5 text-[10px] font-semibold normal-case tracking-normal text-primary-200"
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
      {#if availableCategories.length > 0 || availableFeeds.length > 0 || selectedScopeValue}
        <label class="sr-only" for="briefing-scope">Briefing scope</label>
        <select
          bind:this={scopeSelectEl}
          id="briefing-scope"
          class="input min-w-36 max-w-56"
          value={selectedScopeValue}
          onchange={handleScopeChange}
        >
          <option value="">All feeds</option>
          {#if availableCategories.length > 0}
            <optgroup label="Categories">
              {#each availableCategories as category (category)}
                <option value={`category:${category}`}>{category}</option>
              {/each}
            </optgroup>
          {/if}
          {#if availableFeeds.length > 0}
            <optgroup label="Feeds">
              {#each availableFeeds as feed (feed.id)}
                <option value={`feed:${feed.id}`}>{feed.title}</option>
              {/each}
            </optgroup>
          {/if}
        </select>
        {#if selectedCategory || selectedFeedId}
          <button
            type="button"
            class="btn preset-outlined-surface-300-700"
            aria-label="All feeds — reset briefing scope"
            onclick={(event) => void resetScopeToAllFeeds(event.currentTarget)}
          >
            All feeds
          </button>
        {/if}
      {/if}
      <label class="sr-only" for="briefing-window">Briefing window</label>
      <select
        bind:this={windowSelectEl}
        id="briefing-window"
        class="input min-w-32"
        bind:value={
          () => String(selectedDays),
          (nextValue) => {
            selectedDays = Number(nextValue) || DEFAULT_WINDOW_DAYS;
          }
        }
        onchange={handleWindowChange}
      >
        {#each windowOptions as days (days)}
          <option value={String(days)} selected={selectedDays === days}>
            {formatWindowOptionLabel(days)}
          </option>
        {/each}
      </select>
      <button
        bind:this={refreshButtonEl}
        type="button"
        class="btn preset-filled-surface-200-800 {refreshing
          ? 'cursor-not-allowed opacity-70'
          : ''}"
        onclick={(event) => void handleRefresh(event)}
        onkeydown={(event) => guardAriaDisabledKeydown(event, refreshing)}
        aria-disabled={refreshing}
        aria-busy={refreshing}
        aria-label="Refresh briefing"
      >
        {#if refreshing}
          <span
            class="inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent"
            aria-hidden="true"
          ></span>
          <span class="sr-only">Refresh briefing</span>
        {:else}
          Refresh
        {/if}
      </button>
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
        {#each [1, 2, 3] as item (item)}
          <div
            class="animate-pulse rounded-2xl border border-surface-200/10 bg-surface-900/25 p-5"
          >
            <div class="h-3 w-24 rounded bg-surface-200/10"></div>
            <div class="mt-5 h-6 w-full rounded bg-surface-200/10"></div>
            <div class="mt-3 h-4 w-5/6 rounded bg-surface-200/10"></div>
            <div class="mt-2 h-4 w-2/3 rounded bg-surface-200/10"></div>
          </div>
        {/each}
      </div>
    </LoadingState>
  {:else if errorMessage}
    <div class="glass-card mt-6 p-8 text-center">
      <p class="mb-2 text-lg font-medium text-surface-100">
        Briefing unavailable
      </p>
      <p class="section-subtitle" role="alert">{errorMessage}</p>
      <div class="mt-6 flex flex-wrap items-center justify-center gap-2">
        {#if selectedSignature}
          <button
            bind:this={returnToLiveButtonEl}
            type="button"
            class="btn preset-outlined-surface-300-700"
            onclick={(event) => void returnToLiveBriefing(event.currentTarget)}
          >
            Return to live briefing
          </button>
        {/if}
        <button
          bind:this={retryButtonEl}
          type="button"
          class="btn preset-filled-surface-200-800"
          onclick={(event) => void handleRefresh(event)}
          onkeydown={(event) => guardAriaDisabledKeydown(event, refreshing)}
          aria-disabled={refreshing}
          aria-busy={refreshing}
        >
          Retry
        </button>
      </div>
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

    {#if digest.isHistorical}
      <div
        class="mb-6 flex flex-col gap-3 rounded-2xl border border-primary-400/30 bg-primary-500/10 p-4 text-sm text-surface-100 sm:flex-row sm:items-center sm:justify-between"
        role="status"
      >
        <div class="flex items-start gap-3">
          <span
            class="mt-0.5 inline-flex flex-none items-center rounded-full bg-primary-500/20 px-2.5 py-0.5 text-xs font-bold uppercase tracking-wider text-primary-200"
          >
            Saved snapshot
          </span>
          <p class="leading-relaxed text-surface-200">
            Viewing the archived briefing generated {snapshotDateLabel(
              digest.generatedAt,
            )}.
          </p>
        </div>
        <button
          type="button"
          class="btn preset-outlined-surface-300-700 flex-none text-xs"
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
        </span>
        <span
          class="rounded-full bg-success-500/10 px-3 py-1.5 text-success-300"
          >Read + unread processed</span
        >
        <span
          class="rounded-full bg-primary-500/10 px-3 py-1.5 text-primary-300"
          >{digest.inclusionCounts.hiddenRead} hidden read included</span
        >
        {#if digest.inclusionCounts.duplicateArticles > 0}
          <span
            class="rounded-full bg-warning-500/10 px-3 py-1.5 text-warning-300"
            >{digest.inclusionCounts.duplicateArticles} related duplicates grouped</span
          >
        {/if}
        {#if digest.cacheHit}
          <span class="rounded-full bg-surface-200/10 px-3 py-1.5"
            >Cached · {timeAgo(digest.generatedAt)}</span
          >
        {:else}
          <span class="rounded-full bg-surface-200/10 px-3 py-1.5"
            >Updated {timeAgo(digest.generatedAt)}</span
          >
        {/if}
      </div>
      {#if digest.takeaways.length > 0}
        <div
          class="mt-6 grid gap-3 border-t border-surface-200/10 pt-5 md:grid-cols-3"
        >
          {#each digest.takeaways.slice(0, 3) as item, i (`${i}-${item}`)}
            <div class="flex gap-2 text-sm leading-relaxed text-surface-200">
              <span
                class="mt-2 h-1.5 w-1.5 flex-none rounded-full bg-primary-300"
              ></span>
              <div
                class="[&_a]:text-primary-300 [&_a]:underline [&_ul]:list-disc [&_ul]:pl-4"
              >
                <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                {@html renderDigestMarkdown(item)}
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </section>

    {#if digest.briefing?.uncertainty?.length > 0}
      <details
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
      </details>
    {/if}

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
          <aside class="space-y-8" aria-label="Briefing history">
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
          {#if rankedStories.length > 0}
            <div class="space-y-3">
              {#each rankedStories as story, index (story.article.id)}
                {@const cardKey = `recommended:${story.article.id}`}
                <article
                  data-digest-card={cardKey}
                  data-digest-section="recommended"
                  data-article-id={story.article.id}
                  onfocusin={() => {
                    focusedCardKey = cardKey;
                  }}
                  class="group rounded-2xl border p-4 transition duration-300 hover:-translate-y-0.5 hover:border-primary-300/35 hover:bg-surface-900/45 md:p-5 {focusedCardKey ===
                  cardKey
                    ? 'border-primary-300/50 bg-surface-900/45'
                    : 'border-surface-200/10 bg-surface-900/25'}"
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
                        >
                        <span>·</span>
                        <button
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
                        >
                          {formatFeedTitle(story.article.feed_title)}
                        </button>
                        <span>·</span>
                        <span>{timeAgo(articleDate(story.article))}</span>
                        <span class="rounded-full bg-surface-200/10 px-2 py-0.5"
                          >{story.status}</span
                        >
                        {#if storyClusterLabel(story)}
                          <button
                            type="button"
                            data-cluster-filter
                            class="inline-flex min-h-6 items-center rounded-full bg-primary-500/10 px-2.5 py-0.5 text-primary-300 transition hover:bg-primary-500/20"
                            aria-label="{storyClusterLabel(
                              story,
                            )}, show {Math.max(
                              story.relatedArticleIds.length,
                              story.sourceCount,
                            )} clustered stories for {story.article.title}"
                            onclick={(event) =>
                              void filterByCluster(story, event.currentTarget)}
                          >
                            {storyClusterLabel(story)}
                          </button>
                        {/if}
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
                        class="block min-h-7 py-0.5 text-base font-semibold leading-snug text-surface-50 underline decoration-transparent underline-offset-4 transition group-hover:decoration-primary-300/50 md:text-lg"
                      >
                        {story.article.title}
                      </a>
                      {#if story.reason}
                        <div
                          class="mt-2 text-sm leading-relaxed text-surface-300 [&_a]:text-primary-300 [&_a]:underline [&_ul]:list-disc [&_ul]:pl-4"
                        >
                          <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                          {@html renderDigestMarkdown(story.reason)}
                        </div>
                      {/if}
                      {#if story.uncertainty}
                        <div
                          class="mt-2 text-xs leading-relaxed text-warning-300 [&_a]:text-primary-300 [&_a]:underline"
                        >
                          <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                          Uncertainty: {@html renderDigestMarkdown(
                            story.uncertainty,
                          )}
                        </div>
                      {/if}
                      <div
                        class="mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 text-xs"
                      >
                        <div
                          class="flex flex-wrap items-center gap-x-3 gap-y-1.5"
                        >
                          <a
                            href={story.article.url}
                            target="_blank"
                            rel="noreferrer"
                            aria-label="Open source for {story.article.title}"
                            class="inline-flex min-h-6 items-center gap-1 py-1 text-primary-300 underline decoration-primary-400/30 underline-offset-2 hover:text-primary-200"
                          >
                            <span>Open source</span>
                            <span aria-hidden="true">↗</span>
                          </a>
                          {#if isTrue(story.article.saved)}
                            <span class="text-success-300">Saved</span>
                          {/if}
                          {#if isTrue(story.article.read)}
                            <span class="text-surface-300">Read</span>
                          {:else}
                            <span class="text-secondary-300">Unread</span>
                          {/if}
                        </div>
                        {@render triageControls(story.article)}
                      </div>
                    </div>
                  </div>
                </article>
              {/each}
            </div>
          {:else}
            <div
              class="rounded-2xl border border-dashed border-surface-200/15 p-5 text-sm text-surface-300"
            >
              No recommended stories for the selected window.
            </div>
          {/if}
        </section>

        <aside class="space-y-8" aria-label="Themes and source coverage">
          <details
            class="rounded-2xl border border-surface-200/10 bg-surface-900/20 p-5"
          >
            <summary
              class="flex min-h-7 cursor-pointer items-center text-lg font-semibold text-surface-50"
            >
              Related themes
              <span class="ml-1 text-xs font-normal text-surface-300"
                >({digest.themes.length})</span
              >
            </summary>
            <div class="mt-4 space-y-4">
              {#each digest.themes as theme, themeIdx (`${themeIdx}-${theme.name}`)}
                {@const themeArticleIds = theme.articles
                  .slice(0, 3)
                  .map((item) => item.id)}
                <div>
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
                      {@const themeCardKey = `theme:${themeIdx}:${article.id}`}
                      <div
                        data-digest-card={themeCardKey}
                        data-digest-section={`theme:${themeIdx}`}
                        data-article-id={article.id}
                        onfocusin={() => {
                          focusedCardKey = themeCardKey;
                        }}
                        class="rounded-xl border p-2.5 transition {focusedCardKey ===
                        themeCardKey
                          ? 'border-primary-300/45 bg-surface-950/40'
                          : 'border-surface-200/10 bg-surface-950/20'}"
                      >
                        <a
                          data-digest-primary-link
                          href={digestArticleHref(article.id)}
                          onauxclick={(e) => {
                            if (e.button === 1) {
                              writeDigestSectionQueue(themeArticleIds);
                            }
                          }}
                          onclick={(e) =>
                            void openDigestArticle(e, article, themeArticleIds)}
                          class="flex min-h-7 items-center line-clamp-2 py-0.5 text-xs font-medium text-primary-300 hover:text-primary-200"
                        >
                          {article.title}
                        </a>
                        <div class="mt-1.5 flex items-center justify-between">
                          <span class="truncate text-[11px] text-surface-400">
                            {formatFeedTitle(article.feed_title)}
                          </span>
                          {@render triageControls(article, true)}
                        </div>
                      </div>
                    {/each}
                  </div>
                </div>
              {/each}
              {#if digest.themes.length === 0}
                <p class="text-sm text-surface-300">
                  Themes will appear as coverage accumulates.
                </p>
              {/if}
            </div>
          </details>

          <details
            class="rounded-2xl border border-surface-200/10 bg-surface-900/20 p-5"
          >
            <summary
              class="flex min-h-7 cursor-pointer items-center text-lg font-semibold text-surface-50"
            >
              Sources
              <span class="ml-1 text-xs font-normal text-surface-300"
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
                      : 'text-surface-200'}"
                  >
                    {feed.title}
                  </span>
                  <span
                    aria-hidden="true"
                    class="flex-none rounded-full bg-surface-200/10 px-2 py-0.5 text-xs text-surface-300"
                  >
                    {feed.count}
                  </span>
                </button>
              {/each}
            </div>
          </details>

          {@render historyPanel()}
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
              bind:this={allIncludedHeadingEl}
              tabindex="-1"
              class="scroll-mt-6 text-2xl font-semibold tracking-tight text-surface-50 focus:outline-none"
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
            >
            <input
              bind:this={allIncludedSearchEl}
              id="all-included-search"
              class="input w-48"
              type="search"
              placeholder="Filter stories"
              bind:value={allQuery}
              oninput={() => {
                resetIncludedPagination();
                if (allQuery.trim().length > 0) showAll = true;
              }}
            />
            <button
              bind:this={toggleIncludedListButtonEl}
              type="button"
              class="btn preset-outlined-surface-300-700"
              aria-expanded={isAllListVisible}
              onclick={() => {
                resetIncludedPagination();
                showAll = !isAllListVisible;
              }}
            >
              {isAllListVisible
                ? 'Hide list'
                : `Browse ${retainedArticleCount}`}
            </button>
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

        {#if isAllListVisible}
          <div class="mt-5 grid gap-2 md:grid-cols-2">
            {#each visibleAllArticles as article (article.id)}
              {@const includedCardKey = `included:${article.id}`}
              <article
                data-digest-card={includedCardKey}
                data-digest-section="included"
                data-article-id={article.id}
                onfocusin={() => {
                  focusedCardKey = includedCardKey;
                }}
                class="flex flex-col gap-2 rounded-xl border p-3 transition {focusedCardKey ===
                includedCardKey
                  ? 'border-primary-300/45 bg-surface-900/40'
                  : 'border-surface-200/10 bg-surface-900/20'}"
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
                    >
                      {article.title}
                    </a>
                    <div
                      class="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-surface-500"
                    >
                      <span>{formatFeedTitle(article.feed_title)}</span>
                      <span>·</span>
                      <span>{timeAgo(articleDate(article))}</span>
                      {#if isTrue(article.read)}
                        <span class="text-surface-300">read</span>
                      {:else}
                        <span class="text-secondary-300">unread</span>
                      {/if}
                      {#if isTrue(article.saved)}
                        <span class="text-success-300">saved</span>
                      {/if}
                      {#if isTrue(article.hidden)}
                        <span class="text-warning-300">hidden read</span>
                      {/if}
                    </div>
                  </div>
                  <a
                    href={article.url}
                    target="_blank"
                    rel="noreferrer"
                    aria-label="Open source for {article.title}"
                    class="inline-flex min-h-6 min-w-6 flex-none items-center justify-center text-xs text-primary-300"
                  >
                    <span aria-hidden="true">↗</span>
                  </a>
                </div>
                <div class="flex justify-end">
                  {@render triageControls(article, true)}
                </div>
              </article>
            {/each}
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

          {#if filteredAllArticles.length === 0}
            <p
              class="mt-5 rounded-xl border border-dashed border-surface-200/15 p-5 text-sm text-surface-300"
            >
              No included stories match that filter.
            </p>
          {/if}
        {/if}
      </section>
    {/if}
  {/if}
</div>
