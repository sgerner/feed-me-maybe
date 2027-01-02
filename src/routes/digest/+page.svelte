<script lang="ts">
  import { getContext, onDestroy, onMount, tick, untrack } from 'svelte';
  import { SvelteURLSearchParams } from 'svelte/reactivity';
  import { beforeNavigate, goto, invalidate } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import {
    buildSignInHref,
    clearSessionExpired,
    isSessionExpired,
    markSessionExpired,
    subscribeSessionAuth,
  } from '#lib/client/auth.ts';
  import { normalizeCategoryKey } from '#lib/category.ts';
  import { syncFeeds } from '#lib/feeds.ts';
  import {
    openUrlInBackgroundTab,
    resolveCardLinkClickAction,
  } from '#lib/client/article-card.ts';
  import {
    resolveOpenCardTransition,
    shouldRecordArticleOpen,
    submitArticleOpenIntent,
  } from '#lib/client/open-article.ts';
  import {
    executeArticleTriage,
    OFFLINE_SYNC_RECONCILED_EVENT,
    resolveTriageErrorToastMessage,
    type TriageAction,
  } from '#lib/client/triage.ts';
  import {
    resolveArticleDiscussionUrl,
    resolveArticlePrimaryExternalUrl,
  } from '#lib/utils/article-links.ts';
  import {
    canTriggerSingleKeyShortcut,
    SHORTCUT_SHELL_CONTEXT_KEY,
    type ShortcutKeyEvent,
    type ShortcutShellContext,
  } from '#lib/utils/keyboard-shortcuts.ts';
  import {
    applyMutationToArticle,
    cacheArticles,
    cacheDigest,
    enqueueOfflineMutation,
    getCachedArticles,
    getCachedDigests,
    getCachedLayoutFeedSummary,
    getCachedOfflineGlobalSettings,
    getOfflineGlobalSettings,
    reconcileCachedDigestsInStore,
    reconcileCachedDigestsWithOfflineState,
    type CachedDigest,
    type CachedLayoutFeedSummary,
    type OfflineArticle,
    type OfflineJsonValue,
  } from '#lib/offline/index.ts';
  import {
    SHELL_FEED_STATE_CONTEXT_KEY,
    type ShellFeedStateContext,
  } from '#lib/utils/sidebar-state.ts';
  import { formatContent } from '#lib/utils/format.ts';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import LoadingState from '#lib/components/LoadingState.svelte';
  import PaginationControl from '#lib/components/PaginationControl.svelte';
  import SpinnerButton from '#lib/components/SpinnerButton.svelte';
  import ToggleButton from '#lib/components/ToggleButton.svelte';
  import {
    createFocusGuard,
    findElementById,
    focusElement,
    restorePaginationFocus,
    runWithFocusHandoff,
  } from '#lib/utils/focus.ts';
  import {
    buildReaderArticleHref,
    canSkipServerNeighbors,
    deduplicateArticleIds,
    normalizeReaderQueue,
    READER_QUEUE_STORAGE_KEY,
    serializeReaderQueue,
    validateStreamOrigin,
    type ReaderQueue,
  } from '#lib/reader-queue.ts';
  import {
    EMPTY_DIGEST,
    inferDigestSynthesisStatus,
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
    isAuthoritativeBriefingPayload,
    selectCachedBriefing,
  } from '#lib/client/digest.ts';
  import {
    applyDigestTriage,
    applyOfflineArticleUpdateToDigest,
    applyOptimisticDigestOpen,
    findDigestArticle,
    getDigestBriefingIdentity,
    matchesDigestBriefingIdentity,
    undoDigestTriage,
    type DigestTriageUndoRecord,
  } from '#lib/client/digest-triage.ts';
  import { buildTokensSettingsHref } from '#lib/syndication.ts';

  const DEFAULT_WINDOW_DAYS = 7;
  const MIN_WINDOW_DAYS = 1;
  const MAX_WINDOW_DAYS = 30;
  const PRESET_WINDOW_DAYS = [1, 3, 7, 14, 30] as const;
  const INCLUDED_PAGE_SIZE = 60;
  const DIGEST_SNAPSHOT_KEY_PREFIX = 'feed-me-maybe:digest-snapshot:';

  type DigestSessionSnapshot = {
    scope: string;
    queryKey: string;
    awaitingReaderReturn: boolean;
    digest: WeeklyDigest;
    scrollTop: number;
    showAll: boolean;
    allQuery: string;
    activeFeedId: string | null;
    activeFeedTitle: string;
    activeClusterFilter: {
      title: string;
      articleIds: string[];
    } | null;
    includedPagination: {
      key: string;
      pages: number;
    };
  };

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

  type DigestPageData = Partial<WeeklyDigest> & {
    snapshotUnavailable?: boolean;
    requestedSignature?: string;
    windowDays?: number;
    category?: string | null;
    feedId?: string | null;
  };

  let { data = {} }: { data?: DigestPageData } = $props();

  function parseUrlQueryParams(
    searchParams: Pick<URLSearchParams, 'get'>,
  ): DigestQueryParams {
    const rawDays =
      searchParams.get('days') ?? searchParams.get('windowDays') ?? '7';
    const trimmedDays = rawDays.trim();
    const parsedDays = /^\d+$/.test(trimmedDays) ? Number(trimmedDays) : NaN;
    const days =
      Number.isInteger(parsedDays) &&
      parsedDays >= MIN_WINDOW_DAYS &&
      parsedDays <= MAX_WINDOW_DAYS
        ? parsedDays
        : DEFAULT_WINDOW_DAYS;
    const category = searchParams.get('category')?.trim() || null;
    const rawFeed =
      searchParams.get('feedId') ?? searchParams.get('feed') ?? '';
    const feedId = !category ? rawFeed.trim() || null : null;
    const signature = searchParams.get('signature')?.trim() || null;
    return { days, category, feedId, signature };
  }

  function buildQueryKey(params: DigestQueryParams): string {
    return `${params.days}|${params.category ?? ''}|${params.feedId ?? ''}|${params.signature ?? ''}`;
  }

  function getActivePageUrl() {
    return pageStore.shallow?.url ?? pageStore.url;
  }

  const initialState = untrack(() => {
    const query = parseUrlQueryParams(getActivePageUrl().searchParams);
    const isUnavailable = Boolean(
      data?.snapshotUnavailable &&
      query.signature &&
      (!data.requestedSignature || data.requestedSignature === query.signature),
    );
    const hasSnapshot = Boolean(
      !isUnavailable &&
      data?.isHistorical &&
      data?.signature &&
      data.signature === query.signature &&
      data?.headline !== undefined,
    );
    const days = data?.windowDays || query.days;
    const category = data?.category ?? query.category;
    const feedId = !category ? (data?.feedId ?? query.feedId) : null;
    const signature =
      hasSnapshot && data?.signature ? data.signature : query.signature;
    const hydratedFromSsr = hasSnapshot || isUnavailable;
    return {
      digest: hasSnapshot
        ? briefingFromLegacy(data as WeeklyDigest)
        : {
            ...EMPTY_DIGEST,
            windowDays: days,
            category,
            feedId,
            signature: signature ?? '',
          },
      hasSnapshot,
      hasResolvedDigest: hasSnapshot,
      snapshotUnavailable: isUnavailable,
      hydratedFromSsr,
      days,
      category,
      feedId,
      signature,
      loadedKey: hydratedFromSsr
        ? buildQueryKey({ days, category, feedId, signature })
        : '',
    };
  });

  let digest = $state<WeeklyDigest>(initialState.digest);
  let loading = $state(!initialState.hydratedFromSsr);
  let hasResolvedDigest = $state(initialState.hasResolvedDigest);
  let refreshing = $state(false);
  let errorMessage = $state('');
  let sessionExpired = $state(false);
  let snapshotUnavailable = $state(initialState.snapshotUnavailable);
  let statusAnnouncement = $state('');
  let selectedDays = $state(initialState.days);
  let selectedCategory = $state<string | null>(initialState.category);
  let selectedFeedId = $state<string | null>(initialState.feedId);
  let selectedSignature = $state<string | null>(initialState.signature);
  let lastLoadedQueryKey = $state(initialState.loadedKey);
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
  let usingCachedFallback = $state(false);
  let usingScopedOfflineFallback = $state(false);
  let cachedLayoutSummary = $state<CachedLayoutFeedSummary | null>(null);
  let fallbackWindowNotice = $state<{
    requestedDays: number;
    loadedDays: number;
  } | null>(null);

  let digestHeadingEl = $state<HTMLHeadingElement | null>(null);
  let offlineBannerEl = $state<HTMLDivElement | null>(null);
  let offlineRefreshButtonEl = $state<HTMLButtonElement | null>(null);
  let refreshButtonEl = $state<HTMLButtonElement | null>(null);
  let refreshingLive = $state(false);
  let refreshLiveSequence = 0;
  let retryButtonEl = $state<HTMLButtonElement | null>(null);
  let returnToLiveButtonEl = $state<HTMLButtonElement | null>(null);
  let windowSelectEl = $state<HTMLSelectElement | null>(null);
  let scopeSelectEl = $state<HTMLSelectElement | null>(null);
  let allIncludedHeadingEl = $state<HTMLHeadingElement | null>(null);
  let allIncludedSearchEl = $state<HTMLInputElement | null>(null);
  let clearIncludedFiltersButtonEl = $state<HTMLButtonElement | null>(null);
  let includedPaginationButtonEl = $state<HTMLButtonElement | null>(null);

  let scrollContainerEl: HTMLElement | null = null;
  let lastKnownScrollTop = 0;
  let restoringDigestScroll = false;
  let scrollSnapshotTimer: ReturnType<typeof setTimeout> | null = null;
  let digestRestoreSequence = 0;

  const requestTracker = createBriefingRequestTracker();
  const openCachedArticle = getContext<
    | ((
        article: OfflineArticle,
        options?: { origin?: string | null },
      ) => Promise<void>)
    | undefined
  >('openCachedArticle');
  const shortcutShell = getContext<ShortcutShellContext | undefined>(
    SHORTCUT_SHELL_CONTEXT_KEY,
  );
  const shellFeedState = getContext<ShellFeedStateContext | undefined>(
    SHELL_FEED_STATE_CONTEXT_KEY,
  );

  function offlineScope(): string {
    return (
      shellFeedState?.getUserId() || String(pageStore.data.userId || 'admin')
    );
  }

  const signInHref = $derived.by(() => {
    const activeUrl = getActivePageUrl();
    return buildSignInHref(
      activeUrl.pathname,
      activeUrl.search,
      activeUrl.hash,
    );
  });

  onMount(() => {
    return subscribeSessionAuth((expired) => {
      if (!expired && sessionExpired) {
        sessionExpired = false;
      }
    });
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    const hasPageFeeds =
      Array.isArray(pageStore.data.feeds) && pageStore.data.feeds.length > 0;
    const hasShellFeeds = (shellFeedState?.getFeeds().length ?? 0) > 0;
    if (hasPageFeeds || hasShellFeeds) return;
    let cancelled = false;
    void getCachedLayoutFeedSummary(offlineScope())
      .then((summary) => {
        if (!cancelled && summary) {
          cachedLayoutSummary = summary;
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  });

  function formatWindowOptionLabel(days: number): string {
    return days === 1 ? 'Past day' : `Past ${days} days`;
  }

  const isSynthesizing = $derived(loading || refreshing);

  const windowOptions = $derived.by<number[]>(() => {
    const values: number[] = [...PRESET_WINDOW_DAYS];
    for (const candidate of [
      selectedDays,
      hasResolvedDigest ? digest.windowDays : 0,
    ]) {
      if (
        Number.isInteger(candidate) &&
        candidate >= MIN_WINDOW_DAYS &&
        !values.includes(candidate)
      ) {
        values.push(candidate);
      }
    }
    values.sort((a, b) => a - b);
    return values;
  });

  const availableCategories = $derived.by<string[]>(() => {
    const pageCats = Array.isArray(pageStore.data.feedCategories)
      ? pageStore.data.feedCategories
      : [];
    const shellCats = shellFeedState?.getFeedCategories() ?? [];
    const raw =
      pageCats.length > 0
        ? pageCats
        : shellCats.length > 0
          ? shellCats
          : (cachedLayoutSummary?.feedCategories ?? []);
    return raw
      .filter(
        (item): item is string =>
          typeof item === 'string' && item.trim().length > 0,
      )
      .map((item) => item.trim());
  });

  const availableFeeds = $derived.by<ScopeFeedOption[]>(() => {
    const pageFeeds = Array.isArray(pageStore.data.feeds)
      ? pageStore.data.feeds
      : [];
    const shellFeeds = shellFeedState?.getFeeds() ?? [];
    const raw =
      pageFeeds.length > 0
        ? pageFeeds
        : shellFeeds.length > 0
          ? shellFeeds
          : (cachedLayoutSummary?.feeds ?? []);
    return (
      raw as Array<{
        id?: unknown;
        title?: unknown;
        url?: unknown;
        category?: unknown;
        enabled?: unknown;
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
          enabled?: unknown;
        } =>
          typeof feed?.id === 'string' &&
          feed.id.trim().length > 0 &&
          feed.enabled !== false &&
          feed.enabled !== 0,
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
    const shellMatch = shellFeedState
      ?.getFeeds()
      .find((feed) => feed.id === selectedFeedId);
    if (shellMatch?.title?.trim()) return shellMatch.title.trim();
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

  const briefingFeedTokensHref = $derived(
    buildTokensSettingsHref({
      stream: 'briefing',
      days: selectedDays,
      category: selectedCategory,
      feedId: selectedCategory ? null : selectedFeedId,
    }),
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

  let desiredUrlHref: string | null = null;
  let urlSyncChain: Promise<void> = Promise.resolve();
  let pendingUrlSyncCount = 0;

  function syncDigestUrl(params: DigestQueryParams): void {
    if (typeof window === 'undefined') return;
    const target = buildDigestHref(params);
    const activeUrl = getActivePageUrl();
    const current =
      desiredUrlHref ?? `${activeUrl.pathname}${activeUrl.search}`;
    desiredUrlHref = target;
    if (target === current && pendingUrlSyncCount === 0) {
      return;
    }
    pendingUrlSyncCount += 1;
    urlSyncChain = urlSyncChain
      .then(async () => {
        if (desiredUrlHref !== target) return;
        const latestUrl = getActivePageUrl();
        const live = `${latestUrl.pathname}${latestUrl.search}`;
        if (target !== live) {
          await goto(target, {
            replace: true,
            shallow: true,
            reset: false,
          }).catch(() => undefined);
        }
      })
      .finally(() => {
        pendingUrlSyncCount = Math.max(0, pendingUrlSyncCount - 1);
      });
  }

  const digestSource = $derived.by(() => {
    const candidate = buildDigestHref({
      days: selectedDays,
      category: selectedCategory,
      feedId: selectedFeedId,
      signature: selectedSignature,
    });
    return validateStreamOrigin(candidate) ?? '/digest';
  });

  const currentDigestQueryKey = $derived(
    buildQueryKey({
      days: selectedDays,
      category: selectedCategory,
      feedId: selectedFeedId,
      signature: selectedSignature,
    }),
  );

  function digestSnapshotKey(queryKey: string): string {
    return `${DIGEST_SNAPSHOT_KEY_PREFIX}${queryKey}`;
  }

  function writeDigestSnapshot(
    explicitScrollTop?: number,
    awaitingReaderReturn = false,
  ): void {
    if (
      typeof window === 'undefined' ||
      loading ||
      !hasResolvedDigest ||
      usingCachedFallback ||
      errorMessage ||
      snapshotUnavailable
    ) {
      return;
    }
    const queryKey = currentDigestQueryKey;
    const scrollTop =
      explicitScrollTop !== undefined
        ? Math.max(0, Math.round(explicitScrollTop))
        : lastKnownScrollTop;
    const snapshot: DigestSessionSnapshot = {
      scope: offlineScope(),
      queryKey,
      awaitingReaderReturn,
      digest,
      scrollTop,
      showAll,
      allQuery,
      activeFeedId,
      activeFeedTitle,
      activeClusterFilter: activeClusterFilter
        ? {
            title: activeClusterFilter.title,
            articleIds: [...activeClusterFilter.articleIds],
          }
        : null,
      includedPagination: {
        key: includedPagination.key,
        pages: includedPagination.pages,
      },
    };
    try {
      sessionStorage.setItem(
        digestSnapshotKey(queryKey),
        JSON.stringify(snapshot),
      );
    } catch {
      // Session snapshot is an enhancement; ignore quota failures.
    }
  }

  function readDigestSnapshot(queryKey: string): DigestSessionSnapshot | null {
    if (typeof window === 'undefined') return null;
    try {
      const raw = sessionStorage.getItem(digestSnapshotKey(queryKey));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<DigestSessionSnapshot> | null;
      if (!parsed || typeof parsed !== 'object') return null;
      if (parsed.scope !== offlineScope()) return null;
      if (parsed.queryKey !== queryKey) return null;
      if (!parsed.digest || typeof parsed.digest !== 'object') return null;
      const normalizedDigest = briefingFromLegacy(parsed.digest);
      const rawCluster = parsed.activeClusterFilter;
      const activeClusterFilterValue =
        rawCluster &&
        typeof rawCluster === 'object' &&
        typeof rawCluster.title === 'string' &&
        Array.isArray(rawCluster.articleIds)
          ? {
              title: rawCluster.title,
              articleIds: rawCluster.articleIds.filter(
                (id): id is string => typeof id === 'string',
              ),
            }
          : null;
      const rawPagination = parsed.includedPagination;
      const includedPaginationValue =
        rawPagination &&
        typeof rawPagination === 'object' &&
        typeof rawPagination.key === 'string' &&
        typeof rawPagination.pages === 'number' &&
        Number.isFinite(rawPagination.pages) &&
        rawPagination.pages >= 1
          ? {
              key: rawPagination.key,
              pages: Math.max(1, Math.floor(rawPagination.pages)),
            }
          : { key: '', pages: 1 };
      return {
        scope: parsed.scope,
        queryKey: parsed.queryKey,
        awaitingReaderReturn: parsed.awaitingReaderReturn === true,
        digest: normalizedDigest,
        scrollTop: Math.max(0, Math.round(Number(parsed.scrollTop ?? 0) || 0)),
        showAll: parsed.showAll === true,
        allQuery: typeof parsed.allQuery === 'string' ? parsed.allQuery : '',
        activeFeedId:
          typeof parsed.activeFeedId === 'string' ? parsed.activeFeedId : null,
        activeFeedTitle:
          typeof parsed.activeFeedTitle === 'string'
            ? parsed.activeFeedTitle
            : '',
        activeClusterFilter: activeClusterFilterValue,
        includedPagination: includedPaginationValue,
      };
    } catch {
      return null;
    }
  }

  function clearDigestSnapshot(queryKey: string): void {
    if (typeof window === 'undefined') return;
    try {
      sessionStorage.removeItem(digestSnapshotKey(queryKey));
    } catch {
      // Ignore storage errors.
    }
  }

  function flushDigestSnapshot(awaitingReaderReturn = false): void {
    if (scrollSnapshotTimer) {
      clearTimeout(scrollSnapshotTimer);
      scrollSnapshotTimer = null;
    }
    if (loading || !hasResolvedDigest || usingCachedFallback) return;
    const domScroll =
      !restoringDigestScroll && scrollContainerEl
        ? Math.max(0, Math.round(scrollContainerEl.scrollTop))
        : lastKnownScrollTop;
    lastKnownScrollTop = domScroll;
    writeDigestSnapshot(domScroll, awaitingReaderReturn);
  }

  async function restoreDigestScrollPosition(targetTop: number): Promise<void> {
    restoringDigestScroll = true;
    lastKnownScrollTop = Math.max(0, Math.round(targetTop));
    await tick();
    const container =
      scrollContainerEl ??
      document.querySelector<HTMLElement>('#main-content, main');
    scrollContainerEl = container;
    if (container) {
      container.scrollTop = lastKnownScrollTop;
    }
    restoringDigestScroll = false;
  }

  function tryRestoreDigestFromSnapshot(
    query: DigestQueryParams,
    queryKey: string,
  ): boolean {
    const snapshot = readDigestSnapshot(queryKey);
    if (!snapshot || !snapshot.awaitingReaderReturn) return false;
    const restoreSequence = ++digestRestoreSequence;
    digest = snapshot.digest;
    selectedDays = query.days;
    selectedCategory = query.category;
    selectedFeedId = query.feedId;
    selectedSignature = query.signature;
    lastLoadedQueryKey = queryKey;
    hasResolvedDigest = true;
    loading = false;
    refreshing = false;
    errorMessage = '';
    sessionExpired = false;
    snapshotUnavailable = false;
    usingCachedFallback = false;
    usingScopedOfflineFallback = false;
    fallbackWindowNotice = null;
    showAll = snapshot.showAll;
    allQuery = snapshot.allQuery;
    activeFeedId = snapshot.activeFeedId;
    activeFeedTitle = snapshot.activeFeedTitle;
    activeClusterFilter = snapshot.activeClusterFilter
      ? {
          title: snapshot.activeClusterFilter.title,
          articleIds: [...snapshot.activeClusterFilter.articleIds],
        }
      : null;
    includedPagination = {
      key: snapshot.includedPagination.key,
      pages: snapshot.includedPagination.pages,
    };
    writeDigestSnapshot(snapshot.scrollTop, false);
    void restoreDigestScrollPosition(snapshot.scrollTop);
    const scope = offlineScope();
    const baseRecord = buildCacheDigestRecord(
      snapshot.digest,
      snapshot.digest.windowDays || query.days,
    );
    const now = Date.now();
    const record: CachedDigest = {
      ...baseRecord,
      cacheVersion: 'v1',
      scope,
      key: `${scope}\u0000${baseRecord.id}`,
      cachedAt: now,
      updatedAt: now,
    };
    void (async () => {
      try {
        const reconciled = await reconcileCachedDigestsWithOfflineState(scope, [
          record,
        ]);
        if (
          restoreSequence !== digestRestoreSequence ||
          lastLoadedQueryKey !== queryKey
        ) {
          return;
        }
        const reconciledPayload = reconciled[0]?.payload;
        if (!reconciledPayload || reconciledPayload === record.payload) return;
        const nextDigest = briefingFromLegacy(
          reconciledPayload as unknown as WeeklyDigest,
        );
        revalidateIncludedFilters(nextDigest);
        digest = nextDigest;
        writeDigestSnapshot(lastKnownScrollTop, false);
      } catch {
        // Keep snapshot digest when IndexedDB is unavailable.
      }
    })();
    return true;
  }

  function effectiveArticleOpenMode(): string {
    return (
      pageStore.data.globalSettings?.articleOpenMode ||
      getCachedOfflineGlobalSettings(offlineScope())?.articleOpenMode ||
      'app'
    );
  }

  function effectiveHideOnOpen(): boolean {
    if (typeof pageStore.data.globalSettings?.hideOnOpen === 'boolean') {
      return pageStore.data.globalSettings.hideOnOpen;
    }
    return Boolean(getCachedOfflineGlobalSettings(offlineScope())?.hideOnOpen);
  }

  function digestArticleOpenMode(article: {
    feed_open_mode?: string | null;
  }): string {
    return article.feed_open_mode || effectiveArticleOpenMode();
  }

  function digestArticleExternalHref(article: {
    url: string;
    external_url?: string | null;
    comments_url?: string | null;
  }): string {
    return resolveArticlePrimaryExternalUrl(article) || article.url;
  }

  function digestArticleHref(
    articleId: string,
    options: { queued?: boolean } = {},
  ): string {
    return buildReaderArticleHref(articleId, {
      from: digestSource,
      queued: options.queued,
    });
  }

  function digestPrimaryLinkHref(article: DigestArticle): string {
    return digestArticleOpenMode(article) === 'tab'
      ? digestArticleExternalHref(article)
      : digestArticleHref(article.id);
  }

  function writeDigestSectionQueue(
    sectionIds: readonly string[],
  ): ReaderQueue | null {
    try {
      const queue = normalizeReaderQueue({
        ids: deduplicateArticleIds(sectionIds),
        source: digestSource,
        scope: offlineScope(),
        pagination: null,
      });
      if (!queue) return null;
      const serialized = serializeReaderQueue(queue);
      if (!serialized) return null;
      sessionStorage.setItem(READER_QUEUE_STORAGE_KEY, serialized);
      return queue;
    } catch {
      // Direct reader navigation still works without session storage.
      return null;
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

  async function openOfflineArticleModal(article: {
    id: string;
    feed_id?: string | null;
    url: string;
    external_url?: string | null;
    comments_url?: string | null;
    title: string;
    author?: string | null;
    summary?: string | null;
    feed_title?: string | null;
    feed_open_mode?: string | null;
    published_at?: number | null;
    fetched_at?: number | null;
    read?: boolean | number;
    saved?: boolean | number;
    hidden?: boolean | number;
  }): Promise<void> {
    if (!openCachedArticle) return;
    const scope = offlineScope();
    const cached = await getCachedArticles(scope).catch(() => []);
    const found = cached.find((item) => item.id === article.id);
    const needsDigestMeta =
      !(found?.summary || article.summary) ||
      !(found?.author || article.author);
    const digestMeta = needsDigestMeta
      ? findCachedDigestArticleMeta(
          await getCachedDigests(scope, 12).catch(() => []),
          article.id,
        )
      : null;
    const resolvedAuthor =
      found?.author || article.author || digestMeta?.author || null;
    const resolvedSummary =
      found?.summary ||
      (article.summary ?? null) ||
      digestMeta?.summary ||
      null;
    const resolvedFeedId =
      found?.feed_id || article.feed_id || digestMeta?.feed_id || null;
    const resolvedFeedTitle =
      found?.feed_title || article.feed_title || digestMeta?.feed_title || null;
    const baseResolved: OfflineArticle = found
      ? {
          ...found,
          ...(article.external_url
            ? { external_url: article.external_url }
            : {}),
          ...(article.comments_url
            ? { comments_url: article.comments_url }
            : {}),
          author: resolvedAuthor,
          summary: resolvedSummary,
          feed_id: resolvedFeedId,
          feed_title: resolvedFeedTitle,
        }
      : {
          id: article.id,
          ...(resolvedFeedId ? { feed_id: resolvedFeedId } : {}),
          url: article.url,
          external_url: article.external_url ?? null,
          comments_url: article.comments_url ?? null,
          title: article.title,
          author: resolvedAuthor,
          summary: resolvedSummary,
          feed_title: resolvedFeedTitle,
          feed_open_mode: article.feed_open_mode ?? null,
          published_at: article.published_at ?? null,
          fetched_at: article.fetched_at ?? null,
          read: isTrue(article.read),
          saved: isTrue(article.saved),
          hidden: isTrue(article.hidden),
        };
    const hideOnOpen =
      pageStore.data.globalSettings?.hideOnOpen !== undefined
        ? Boolean(pageStore.data.globalSettings.hideOnOpen)
        : (
            await getOfflineGlobalSettings(scope).catch(() => ({
              articleOpenMode: 'app',
              hideOnOpen: false,
            }))
          ).hideOnOpen;
    const shouldRecordOpen = shouldRecordArticleOpen(baseResolved);
    const nextRead = shouldRecordOpen
      ? applyMutationToArticle(baseResolved, 'open', { hideOnOpen })
      : baseResolved;
    if (shouldRecordOpen) {
      try {
        await enqueueOfflineMutation(scope, {
          articleId: baseResolved.id,
          type: 'open',
          hideOnOpen,
          articleSnapshot: baseResolved,
        });
        digest = applyOfflineArticleUpdateToDigest(digest, nextRead);
        revalidateIncludedFilters(digest);
        void reconcileCachedDigestsInStore(scope).catch(() => undefined);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('feed-me-maybe:offline-article-updated', {
              detail: nextRead,
            }),
          );
        }
      } catch {
        // Ignore read queue errors while browsing offline.
      }
    }
    await openCachedArticle(nextRead, { origin: digestSource });
  }

  function currentWindowSelection() {
    return typeof window !== 'undefined' &&
      typeof window.getSelection === 'function'
      ? window.getSelection()
      : null;
  }

  function handlePrimaryLinkAuxClick(
    event: MouseEvent,
    article: DigestArticle,
    sectionIds: readonly string[],
  ): void {
    const resolution = resolveCardLinkClickAction(event, {
      selection: currentWindowSelection(),
      articleOpenMode: digestArticleOpenMode(article),
    });
    if (resolution.action === 'ignore') return;
    if (resolution.action === 'prevent-default') {
      event.preventDefault();
      return;
    }
    if (resolution.action === 'allow-new-tab') {
      if (resolution.writeQueue) {
        writeDigestSectionQueue(sectionIds);
      }
      if (resolution.recordExternalOpen) {
        void recordDigestExternalOpen(article);
      }
    }
  }

  function handleExternalSourceActivation(
    event: MouseEvent,
    article: DigestArticle,
  ): void {
    const resolution = resolveCardLinkClickAction(event, {
      selection: currentWindowSelection(),
      articleOpenMode: 'tab',
    });
    if (resolution.action === 'ignore') return;
    if (resolution.action === 'prevent-default') {
      event.preventDefault();
      return;
    }
    if (resolution.action === 'allow-new-tab') {
      void recordDigestExternalOpen(article);
      return;
    }
    event.preventDefault();
    window.open(
      digestArticleExternalHref(article),
      '_blank',
      'noopener,noreferrer',
    );
    void recordDigestExternalOpen(article);
  }

  async function navigateToDigestReader(
    article: DigestArticle,
    sectionIds: readonly string[],
  ): Promise<void> {
    const container =
      scrollContainerEl ??
      document.querySelector<HTMLElement>('#main-content, main');
    scrollContainerEl = container;
    flushDigestSnapshot(true);
    const writtenQueue = writeDigestSectionQueue(sectionIds);
    const previousScrollTop = container?.scrollTop ?? 0;
    const previousScrollLeft = container?.scrollLeft ?? 0;
    restoringDigestScroll = true;
    if (container) {
      container.scrollTop = 0;
      container.scrollLeft = 0;
    }
    await tick();
    try {
      await goto(
        digestArticleHref(article.id, {
          queued: canSkipServerNeighbors(writtenQueue, article.id),
        }),
      );
    } catch (err) {
      console.error('Failed to navigate to digest article', err);
      if (container) {
        container.scrollTop = previousScrollTop;
        container.scrollLeft = previousScrollLeft;
      }
      lastKnownScrollTop = Math.max(0, Math.round(previousScrollTop));
      restoringDigestScroll = false;
      writeDigestSnapshot(previousScrollTop, false);
      if (openCachedArticle) {
        await openOfflineArticleModal(article);
      } else {
        addToast('Could not open article offline', 'error');
      }
    } finally {
      restoringDigestScroll = false;
    }
  }

  async function openDigestArticle(
    event: MouseEvent,
    article: DigestArticle,
    sectionIds: readonly string[],
  ) {
    const mode = digestArticleOpenMode(article);
    const resolution = resolveCardLinkClickAction(event, {
      selection: currentWindowSelection(),
      articleOpenMode: mode,
    });
    if (resolution.action === 'ignore') return;
    if (resolution.action === 'prevent-default') {
      event.preventDefault();
      return;
    }
    if (resolution.action === 'allow-new-tab') {
      if (resolution.writeQueue) {
        writeDigestSectionQueue(sectionIds);
      }
      if (resolution.recordExternalOpen) {
        void recordDigestExternalOpen(article);
      }
      return;
    }

    const isOffline =
      usingCachedFallback ||
      (typeof navigator !== 'undefined' && navigator.onLine === false);
    if (isOffline && openCachedArticle) {
      writeDigestSectionQueue(sectionIds);
      event.preventDefault();
      await openOfflineArticleModal(article);
      return;
    }

    if (mode === 'tab') {
      event.preventDefault();
      window.open(
        digestArticleExternalHref(article),
        '_blank',
        'noopener,noreferrer',
      );
      await recordDigestExternalOpen(article);
      return;
    }

    event.preventDefault();
    await navigateToDigestReader(article, sectionIds);
  }

  async function openArticleViaKeyboard(
    article: DigestArticle,
    sectionIds: readonly string[],
    options: { forceTab?: boolean; backgroundTab?: boolean } = {},
  ): Promise<void> {
    const isBackgroundTab = Boolean(options.backgroundTab);
    const backgroundHref = isBackgroundTab
      ? resolveArticlePrimaryExternalUrl(article)
      : '';
    if (isBackgroundTab && !backgroundHref) return;

    const forceTab = Boolean(options.forceTab || isBackgroundTab);
    const mode = forceTab ? 'tab' : digestArticleOpenMode(article);
    const isOffline =
      usingCachedFallback ||
      (typeof navigator !== 'undefined' && navigator.onLine === false);

    if (isOffline && !forceTab && openCachedArticle) {
      writeDigestSectionQueue(sectionIds);
      await openOfflineArticleModal(article);
      return;
    }

    if (mode === 'tab') {
      if (isBackgroundTab) {
        openUrlInBackgroundTab(backgroundHref);
      } else {
        window.open(
          digestArticleExternalHref(article),
          '_blank',
          'noopener,noreferrer',
        );
      }
      await recordDigestExternalOpen(article);
      return;
    }

    await navigateToDigestReader(article, sectionIds);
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
      return `${story.relatedArticleIds.length} related`;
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
      external_url: article.external_url ?? null,
      comments_url: article.comments_url ?? null,
      title: article.title,
      author: article.author ?? null,
      summary: article.summary ?? null,
      published_at: article.published_at ?? null,
      fetched_at: article.fetched_at ?? null,
      feed_id: article.feed_id ?? null,
      feed_title: article.feed_title ?? null,
      feed_open_mode: article.feed_open_mode ?? null,
      feed_category: article.feed_category ?? null,
      read: isTrue(article.read),
      saved: isTrue(article.saved),
      hidden: isTrue(article.hidden),
      thumbs_up: isTrue(article.thumbs_up),
      thumbs_down: isTrue(article.thumbs_down),
      ...overrides,
    };
  }

  function rollbackOptimisticDigestOpen(
    current: WeeklyDigest,
    previousArticle: DigestArticle,
    willAutoHide: boolean,
  ): WeeklyDigest {
    const targetCurrent = findDigestArticle(current, previousArticle.id);
    if (!targetCurrent) return current;

    const patchRevertArticle = (item: DigestArticle): DigestArticle =>
      item.id === previousArticle.id
        ? {
            ...item,
            read: previousArticle.read,
            ...(willAutoHide ? { hidden: previousArticle.hidden } : {}),
          }
        : item;

    const patchRevertStories = (
      stories: DigestStory[] | undefined,
    ): DigestStory[] =>
      (stories || []).map((story) =>
        story.article.id === previousArticle.id
          ? { ...story, article: patchRevertArticle(story.article) }
          : story,
      );

    const hasInAll = current.allArticles.some(
      (item) => item.id === previousArticle.id,
    );
    const nextAllArticles = current.allArticles.map(patchRevertArticle);
    const nextThemes = (current.themes || []).map((theme) => ({
      ...theme,
      articles: theme.articles.map(patchRevertArticle),
    }));

    let readCount: number;
    let unreadCount: number;
    let savedCount: number;
    let hiddenReadCount: number;

    if (
      hasInAll &&
      nextAllArticles.length >=
        (current.inclusionCounts?.eligibleArticles ?? current.totalArticles)
    ) {
      readCount = 0;
      unreadCount = 0;
      savedCount = 0;
      hiddenReadCount = 0;
      for (const item of nextAllArticles) {
        if (isTrue(item.read)) {
          readCount += 1;
          if (isTrue(item.hidden)) hiddenReadCount += 1;
        } else {
          unreadCount += 1;
        }
        if (isTrue(item.saved)) savedCount += 1;
      }
    } else {
      const revertedArticle = patchRevertArticle(targetCurrent);
      const wasRead = isTrue(targetCurrent.read);
      const nowRead = isTrue(revertedArticle.read);
      const wasHiddenRead = wasRead && isTrue(targetCurrent.hidden);
      const nowHiddenRead = nowRead && isTrue(revertedArticle.hidden);

      readCount = Math.max(
        0,
        (current.inclusionCounts?.read ?? 0) +
          (nowRead ? 1 : 0) -
          (wasRead ? 1 : 0),
      );
      unreadCount = Math.max(
        0,
        (current.inclusionCounts?.unread ?? current.unreadArticles) +
          (nowRead ? 0 : 1) -
          (wasRead ? 0 : 1),
      );
      savedCount = current.inclusionCounts?.saved ?? current.savedArticles;
      hiddenReadCount = Math.max(
        0,
        (current.inclusionCounts?.hiddenRead ?? 0) +
          (nowHiddenRead ? 1 : 0) -
          (wasHiddenRead ? 1 : 0),
      );
    }

    return {
      ...current,
      unreadArticles: unreadCount,
      savedArticles: savedCount,
      allArticles: nextAllArticles,
      topStories: patchRevertStories(current.topStories),
      missedStories: patchRevertStories(current.missedStories),
      themes: nextThemes,
      briefing: current.briefing
        ? {
            ...current.briefing,
            topSignal: patchRevertStories(current.briefing.topSignal),
            worthYourTime: patchRevertStories(current.briefing.worthYourTime),
            whatChanged: patchRevertStories(current.briefing.whatChanged),
          }
        : current.briefing,
      inclusionCounts: {
        ...current.inclusionCounts,
        read: readCount,
        unread: unreadCount,
        visibleUnread: unreadCount,
        saved: savedCount,
        hiddenRead: hiddenReadCount,
      },
    };
  }

  async function recordDigestExternalOpen(
    article: DigestArticle,
  ): Promise<void> {
    const previousArticle = findDigestArticle(digest, article.id) ?? article;
    if (
      !shouldRecordArticleOpen({
        thumbs_down: isTrue(previousArticle.thumbs_down),
      })
    ) {
      return;
    }

    const hideOnOpen = effectiveHideOnOpen();
    const isOffline =
      typeof navigator !== 'undefined' && navigator.onLine === false;
    const transition = resolveOpenCardTransition({
      article: {
        id: previousArticle.id,
        url: previousArticle.url,
        read: isTrue(previousArticle.read),
        saved: isTrue(previousArticle.saved),
        hidden: isTrue(previousArticle.hidden),
        thumbs_down: isTrue(previousArticle.thumbs_down),
      },
      hideOnOpen,
      allowHidden: false,
    });

    const originQueryKey = currentDigestQueryKey;
    const originBriefing = getDigestBriefingIdentity(digest);
    digest = applyOptimisticDigestOpen(
      digest,
      previousArticle.id,
      transition.willAutoHide,
    );

    try {
      await submitArticleOpenIntent({
        scope: offlineScope(),
        article: toOfflineSnapshot(previousArticle),
        hideOnOpen,
        isOnline: !isOffline,
        onSynced: () => {
          void invalidate('app:reader-counts');
        },
      });
    } catch (err) {
      if (
        currentDigestQueryKey === originQueryKey &&
        matchesDigestBriefingIdentity(digest, originBriefing)
      ) {
        digest = rollbackOptimisticDigestOpen(
          digest,
          previousArticle,
          transition.willAutoHide,
        );
      }
      addToast(
        resolveTriageErrorToastMessage(err, 'Could not mark article as opened'),
        'error',
      );
    }
  }

  function getVisibleDigestCardElements(): HTMLElement[] {
    if (typeof document === 'undefined') return [];
    return Array.from(
      document.querySelectorAll<HTMLElement>('[data-digest-card]'),
    ).filter((element) => element.getClientRects().length > 0);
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

  function findFocusedDigestCardIndex(
    visibleCards: readonly HTMLElement[],
  ): number {
    const activeEl =
      typeof document !== 'undefined' ? document.activeElement : null;
    if (activeEl instanceof Node) {
      const domIndex = visibleCards.findIndex((el) => el.contains(activeEl));
      if (domIndex >= 0) return domIndex;
    }
    if (!focusedCardKey) return -1;
    return visibleCards.findIndex(
      (el) => el.dataset.digestCard === focusedCardKey,
    );
  }

  async function interactDigestArticle(
    articleId: string,
    requested: 'save' | 'read' | 'hide' | 'thumbs_up' | 'thumbs_down',
  ): Promise<void> {
    if (pendingArticleIds[articleId]) return;
    const targetArticle = findDigestArticle(digest, articleId);
    if (!targetArticle) return;

    const originQueryKey = currentDigestQueryKey;
    const sourceIdentity = getDigestBriefingIdentity(digest);
    const isSameOriginBriefing = () =>
      currentDigestQueryKey === originQueryKey &&
      matchesDigestBriefingIdentity(digest, sourceIdentity);
    const action = resolveEffectiveTriageAction(targetArticle, requested);
    const shouldRemove = action === 'hide' || action === 'thumbs_down';
    let triageUndo: DigestTriageUndoRecord | null = null;
    const previousOfflineSnapshot = toOfflineSnapshot(targetArticle);
    const visibleCardsBefore = getVisibleDigestCardElements();
    const focusedCardIndex = findFocusedDigestCardIndex(visibleCardsBefore);
    const removedCardKey =
      focusedCardIndex >= 0
        ? (visibleCardsBefore[focusedCardIndex]?.dataset.digestCard ?? null)
        : null;
    const wasFocusedOnRemovedArticle =
      shouldRemove &&
      focusedCardIndex >= 0 &&
      visibleCardsBefore[focusedCardIndex]?.dataset.articleId === articleId;
    const removedCards = shouldRemove
      ? visibleCardsBefore.filter((el) => el.dataset.articleId === articleId)
      : [];
    let handoffTargetEl: HTMLElement | null = null;
    const focusGuard = shouldRemove
      ? createFocusGuard([...removedCards, () => handoffTargetEl])
      : null;

    const visibleArticleIds =
      action === 'thumbs_up' ||
      action === 'unthumbs_up' ||
      action === 'thumbs_down' ||
      action === 'save' ||
      action === 'hide'
        ? collectVisibleDigestArticleIds(articleId)
        : undefined;

    pendingArticleIds = { ...pendingArticleIds, [articleId]: true };

    const applyOptimisticTransition = () => {
      const result = applyDigestTriage(digest, articleId, action);
      triageUndo = result.undo;
      digest = result.digest;
      if (shouldRemove) {
        revalidateIncludedFilters(digest);
      }
    };

    if (wasFocusedOnRemovedArticle) {
      let nextCard: HTMLElement | null = null;
      await runWithFocusHandoff(
        () => {
          applyOptimisticTransition();
        },
        [
          () => {
            const remainingCards = getVisibleDigestCardElements();
            nextCard =
              remainingCards[
                Math.min(focusedCardIndex, remainingCards.length - 1)
              ] ?? null;
            focusedCardKey = nextCard?.dataset.digestCard ?? null;
            const nextLink =
              nextCard?.querySelector<HTMLElement>(
                '[data-digest-primary-link]',
              ) ?? null;
            handoffTargetEl = nextLink;
            return nextLink;
          },
        ],
        {
          flush: tick,
          guard: focusGuard?.hadFocus ? focusGuard : undefined,
          preserveWithin: removedCards,
          preventScroll: true,
        },
      );

      if (!nextCard && (!focusGuard?.hadFocus || focusGuard.shouldRestore())) {
        const activeAfter =
          typeof document !== 'undefined' ? document.activeElement : null;
        const canFocusFallback =
          Boolean(focusGuard?.hadFocus) ||
          activeAfter === null ||
          activeAfter === document.body ||
          activeAfter === document.documentElement;
        if (canFocusFallback) {
          const allIncludedHeading =
            digest.totalArticles > 0
              ? ((allIncludedHeadingEl?.isConnected
                  ? allIncludedHeadingEl
                  : null) ??
                (typeof document !== 'undefined'
                  ? (document.getElementById(
                      'all-included',
                    ) as HTMLElement | null)
                  : null))
              : null;
          if (allIncludedHeading) {
            allIncludedHeading.scrollIntoView({
              behavior: getBriefingScrollBehavior(),
              block: 'start',
            });
          } else {
            scrollBriefingToTop();
          }

          const fallbackCandidates = [
            () =>
              digest.totalArticles > 0
                ? ((allIncludedHeadingEl?.isConnected
                    ? allIncludedHeadingEl
                    : null) ?? findElementById('all-included'))
                : null,
            () =>
              (digestHeadingEl?.isConnected ? digestHeadingEl : null) ??
              findElementById('digest-heading'),
            () => refreshButtonEl,
          ];
          for (const resolveCandidate of fallbackCandidates) {
            const candidate = resolveCandidate() as HTMLElement | null;
            if (focusElement(candidate, { preventScroll: true })) {
              handoffTargetEl = candidate;
              break;
            }
          }
        }
      }
    } else {
      applyOptimisticTransition();
    }

    try {
      const scope = offlineScope();
      const cacheSnapshot =
        action === 'save'
          ? toOfflineSnapshot(targetArticle, { saved: true })
          : action === 'unsave'
            ? toOfflineSnapshot(targetArticle, { saved: false })
            : action === 'read'
              ? toOfflineSnapshot(targetArticle, { read: true })
              : action === 'unread'
                ? toOfflineSnapshot(targetArticle, { read: false })
                : action === 'thumbs_up'
                  ? toOfflineSnapshot(targetArticle, {
                      thumbs_up: true,
                      thumbs_down: false,
                      rejected: false,
                    })
                  : action === 'unthumbs_up'
                    ? toOfflineSnapshot(targetArticle, { thumbs_up: false })
                    : action === 'thumbs_down'
                      ? toOfflineSnapshot(targetArticle, {
                          thumbs_down: true,
                          rejected: true,
                          thumbs_up: false,
                          hidden: true,
                          hide_reason: 'rejected',
                        })
                      : action === 'hide'
                        ? toOfflineSnapshot(targetArticle, {
                            hidden: true,
                            hide_reason: 'manual_hide',
                          })
                        : toOfflineSnapshot(targetArticle);

      await executeArticleTriage({
        articleId,
        action,
        scope,
        visibleArticleIds,
        cacheSnapshot,
        previousSnapshot: previousOfflineSnapshot,
        onUndo: () => {
          void cacheArticles(scope, [previousOfflineSnapshot]).catch(
            () => undefined,
          );
          if (isSameOriginBriefing()) {
            if (triageUndo) {
              digest = undoDigestTriage(digest, triageUndo);
            }
            if (!usingScopedOfflineFallback) {
              const mergedDigest = $state.snapshot(digest);
              if (
                mergedDigest.totalArticles > 0 &&
                mergedDigest.synthesisStatus !== 'empty' &&
                mergedDigest.synthesisStatus !== 'fallback'
              ) {
                void cacheDigest(
                  scope,
                  buildCacheDigestRecord(
                    mergedDigest,
                    mergedDigest.windowDays || selectedDays,
                  ),
                  {},
                  { preserveArticleOrder: true },
                ).catch(() => undefined);
              }
            }
          }
          void reconcileCachedDigestsInStore(scope).catch(() => undefined);
        },
      });
      if (
        hasResolvedDigest &&
        isSameOriginBriefing() &&
        !usingScopedOfflineFallback
      ) {
        const snapshotDigest = $state.snapshot(digest);
        if (
          snapshotDigest.totalArticles > 0 &&
          snapshotDigest.synthesisStatus !== 'empty' &&
          snapshotDigest.synthesisStatus !== 'fallback'
        ) {
          void cacheDigest(
            scope,
            buildCacheDigestRecord(
              snapshotDigest,
              snapshotDigest.windowDays || selectedDays,
            ),
            {},
            { preserveArticleOrder: true },
          ).catch(() => undefined);
        }
      }
      void reconcileCachedDigestsInStore(scope).catch(() => undefined);
    } catch (err) {
      if (isSameOriginBriefing()) {
        if (triageUndo) {
          digest = undoDigestTriage(digest, triageUndo);
        }
        if (wasFocusedOnRemovedArticle) {
          await tick();
          if (isSameOriginBriefing()) {
            const visibleAfterRestore = getVisibleDigestCardElements();
            const restoredCard =
              (removedCardKey
                ? visibleAfterRestore.find(
                    (el) => el.dataset.digestCard === removedCardKey,
                  )
                : undefined) ??
              visibleAfterRestore.find(
                (el) => el.dataset.articleId === articleId,
              ) ??
              null;
            const restoredLink =
              restoredCard?.querySelector<HTMLElement>(
                '[data-digest-primary-link]',
              ) ?? null;
            if (focusGuard?.hadFocus) {
              if (
                focusGuard.restore(
                  [
                    () => restoredLink,
                    () =>
                      (digestHeadingEl?.isConnected ? digestHeadingEl : null) ??
                      findElementById('digest-heading'),
                    () => refreshButtonEl,
                  ],
                  { preventScroll: true },
                )
              ) {
                focusedCardKey =
                  restoredCard?.dataset.digestCard ?? removedCardKey;
              }
            } else if (
              handoffTargetEl &&
              typeof document !== 'undefined' &&
              document.activeElement === handoffTargetEl &&
              focusElement(restoredLink, { preventScroll: true })
            ) {
              focusedCardKey =
                restoredCard?.dataset.digestCard ?? removedCardKey;
            }
          }
        }
      }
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
      const currentIndex = findFocusedDigestCardIndex(visibleCards);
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
      key !== 'b' &&
      key !== 'c' &&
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

    if (key === 'c') {
      const targetDiscussionHref = resolveArticleDiscussionUrl(context.article);
      if (!targetDiscussionHref) return false;
      event.preventDefault();
      focusedCardKey = context.element.dataset.digestCard ?? focusedCardKey;
      window.open(targetDiscussionHref, '_blank', 'noopener,noreferrer');
      return true;
    }

    if (key === 'b') {
      const targetExternalHref = resolveArticlePrimaryExternalUrl(
        context.article,
      );
      if (!targetExternalHref) return false;
      event.preventDefault();
      focusedCardKey = context.element.dataset.digestCard ?? focusedCardKey;
      void openArticleViaKeyboard(context.article, context.sectionIds, {
        forceTab: true,
        backgroundTab: true,
      });
      return true;
    }

    event.preventDefault();
    focusedCardKey = context.element.dataset.digestCard ?? focusedCardKey;

    if (key === 'o') {
      void openArticleViaKeyboard(context.article, context.sectionIds);
      return true;
    }
    if (key === 'v') {
      void openArticleViaKeyboard(context.article, context.sectionIds, {
        forceTab: true,
      });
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

  function buildCacheDigestRecord(
    loaded: WeeklyDigest,
    nextDays: number,
  ): {
    id: string;
    generatedAt: number;
    payload: OfflineJsonValue;
  } {
    const payload = loaded as unknown as OfflineJsonValue;
    if (loaded.isHistorical && loaded.signature) {
      return {
        id: `briefing-snap-${encodeURIComponent(loaded.signature)}`,
        generatedAt: loaded.generatedAt,
        payload,
      };
    }
    if (loaded.category) {
      return {
        id: `briefing-cat-${encodeURIComponent(loaded.category)}-${nextDays}`,
        generatedAt: loaded.generatedAt,
        payload,
      };
    }
    if (loaded.feedId) {
      return {
        id: `briefing-feed-${encodeURIComponent(loaded.feedId)}-${nextDays}`,
        generatedAt: loaded.generatedAt,
        payload,
      };
    }
    return {
      id: `briefing-${nextDays}`,
      generatedAt: loaded.generatedAt,
      payload,
    };
  }

  const SCOPED_OFFLINE_CACHE_ID_PREFIX = 'scoped-offline:';

  function buildFeedCategoryById(
    extraFeedCategoryById: Readonly<Record<string, string>> = {},
  ): Record<string, string> {
    const byId: Record<string, string> = Object.create(null);
    for (const [feedId, category] of Object.entries(extraFeedCategoryById)) {
      if (feedId && category) byId[feedId] = category;
    }
    for (const feed of availableFeeds) {
      if (feed.id && feed.category) {
        byId[feed.id] = feed.category;
      }
    }
    return byId;
  }

  function filterBriefingPayloadToScope(
    rawPayload: WeeklyDigest,
    query: DigestQueryParams,
    feedCategoryById: Readonly<Record<string, string>>,
  ): WeeklyDigest {
    const base = briefingFromLegacy(rawPayload);
    const targetCategoryKey = query.category
      ? normalizeCategoryKey(query.category)
      : '';
    const targetFeedId = !targetCategoryKey && query.feedId ? query.feedId : '';

    const matchesArticle = (article: DigestArticle): boolean => {
      if (targetFeedId) {
        return article.feed_id === targetFeedId;
      }
      if (targetCategoryKey) {
        const articleCatKey =
          normalizeCategoryKey(article.feed_category) ||
          (article.feed_id
            ? normalizeCategoryKey(feedCategoryById[article.feed_id])
            : '');
        return articleCatKey === targetCategoryKey;
      }
      return true;
    };

    const seenIds: Record<string, true> = Object.create(null);
    const articleById: Record<string, DigestArticle> = Object.create(null);
    const filteredAllArticles: DigestArticle[] = [];
    const pushMatching = (article: DigestArticle | undefined) => {
      if (!article?.id || seenIds[article.id] || !matchesArticle(article)) {
        return;
      }
      seenIds[article.id] = true;
      articleById[article.id] = article;
      filteredAllArticles.push(article);
    };

    for (const article of base.allArticles) pushMatching(article);
    for (const story of [
      ...(base.briefing?.topSignal ?? []),
      ...(base.briefing?.worthYourTime ?? []),
      ...(base.briefing?.whatChanged ?? []),
      ...(base.topStories ?? []),
      ...(base.missedStories ?? []),
    ]) {
      pushMatching(story?.article);
    }
    for (const theme of base.themes ?? []) {
      for (const article of theme?.articles ?? []) {
        pushMatching(article);
      }
    }

    const filterStories = (
      stories: readonly DigestStory[] | undefined,
    ): DigestStory[] => {
      if (!Array.isArray(stories)) return [];
      const result: DigestStory[] = [];
      for (const story of stories) {
        if (!story?.article || !matchesArticle(story.article)) continue;
        const relatedArticleIds = (story.relatedArticleIds ?? []).filter(
          (id: string) => Boolean(seenIds[id]),
        );
        const normalizedRelatedIds =
          relatedArticleIds.length > 0 ? relatedArticleIds : [story.article.id];
        const seenFeeds: Record<string, true> = Object.create(null);
        let feedCount = 0;
        if (story.article.feed_id) {
          seenFeeds[story.article.feed_id] = true;
          feedCount += 1;
        }
        for (const id of normalizedRelatedIds) {
          const matched = articleById[id];
          if (matched?.feed_id && !seenFeeds[matched.feed_id]) {
            seenFeeds[matched.feed_id] = true;
            feedCount += 1;
          }
        }
        result.push({
          ...story,
          relatedArticleIds: normalizedRelatedIds,
          sourceCount: Math.max(1, feedCount),
        });
      }
      return result;
    };

    const topStories = filterStories(base.topStories);
    const missedStories = filterStories(base.missedStories);
    const topSignal = filterStories(
      base.briefing?.topSignal ?? base.topStories,
    );
    const worthYourTime = filterStories(
      base.briefing?.worthYourTime ?? base.missedStories,
    );
    const whatChanged = filterStories(base.briefing?.whatChanged);
    const themes = (base.themes ?? [])
      .map((theme) => ({
        ...theme,
        articles: (theme.articles ?? []).filter(matchesArticle),
      }))
      .filter((theme) => theme.articles.length > 0);

    const countsByFeed: Record<string, number> = Object.create(null);
    const titlesByFeed: Record<string, string> = Object.create(null);
    for (const feed of base.activeFeeds ?? []) {
      if (feed.feedId && feed.title) titlesByFeed[feed.feedId] = feed.title;
    }
    for (const feed of availableFeeds) {
      if (feed.id && feed.title && !titlesByFeed[feed.id]) {
        titlesByFeed[feed.id] = feed.title;
      }
    }
    for (const article of filteredAllArticles) {
      if (!article.feed_id) continue;
      countsByFeed[article.feed_id] = (countsByFeed[article.feed_id] || 0) + 1;
      if (!titlesByFeed[article.feed_id] && article.feed_title?.trim()) {
        titlesByFeed[article.feed_id] = article.feed_title.trim();
      }
    }
    const activeFeeds = Object.keys(countsByFeed)
      .map((feedId) => ({
        feedId,
        title: formatFeedTitle(titlesByFeed[feedId], 'Unknown Feed'),
        count: countsByFeed[feedId],
      }))
      .sort(
        (a, b) =>
          b.count - a.count ||
          a.title.localeCompare(b.title) ||
          a.feedId.localeCompare(b.feedId),
      );

    const totalArticles = filteredAllArticles.length;
    const readCount = filteredAllArticles.filter((a) => isTrue(a.read)).length;
    const unreadCount = totalArticles - readCount;
    const savedCount = filteredAllArticles.filter((a) =>
      isTrue(a.saved),
    ).length;
    const visibleUnread = filteredAllArticles.filter(
      (a) => !isTrue(a.read) && !isTrue(a.hidden),
    ).length;
    const hiddenRead = filteredAllArticles.filter(
      (a) => isTrue(a.read) && isTrue(a.hidden),
    ).length;

    return {
      ...base,
      category: query.category ?? null,
      feedId: !query.category ? (query.feedId ?? null) : null,
      totalArticles,
      deduplicatedArticles: totalArticles,
      totalFeeds: activeFeeds.length,
      unreadArticles: unreadCount,
      savedArticles: savedCount,
      synthesisStatus: totalArticles === 0 ? 'empty' : base.synthesisStatus,
      topStories,
      missedStories,
      themes,
      activeFeeds,
      allArticles: filteredAllArticles,
      totalPages: Math.max(1, Math.ceil(totalArticles / INCLUDED_PAGE_SIZE)),
      briefing: {
        headline: base.briefing?.headline || base.headline,
        summary: base.briefing?.summary || base.summary,
        topSignal,
        worthYourTime,
        whatChanged,
        uncertainty: base.briefing?.uncertainty ?? [],
      },
      inclusionCounts: {
        ...base.inclusionCounts,
        windowArticles: totalArticles,
        eligibleArticles: totalArticles,
        visibleUnread,
        hiddenRead,
        read: readCount,
        unread: unreadCount,
        saved: savedCount,
        duplicateArticles: 0,
        deduplicatedArticles: totalArticles,
      },
    };
  }

  function pickOfflineCachedBriefing(
    cached: readonly CachedDigest[],
    query: DigestQueryParams,
    extraFeedCategoryById: Readonly<Record<string, string>> = {},
  ): CachedDigest | undefined {
    const selected = selectCachedBriefing(cached, query);
    if (selected) return selected;
    if (query.signature) return undefined;
    if (query.category || query.feedId) {
      const globalBriefing =
        selectCachedBriefing(cached, {
          days: query.days,
          category: null,
          feedId: null,
        }) ??
        cached.find((item) => {
          const payload = item.payload as Partial<WeeklyDigest> | null;
          return Boolean(
            payload &&
            !payload.isHistorical &&
            !payload.category &&
            !payload.feedId &&
            payload.windowDays === query.days &&
            inferDigestSynthesisStatus(payload) !== 'fallback',
          );
        });
      if (!globalBriefing) return undefined;
      const mergedCategoryById = buildFeedCategoryById(extraFeedCategoryById);
      const filteredPayload = filterBriefingPayloadToScope(
        globalBriefing.payload as unknown as WeeklyDigest,
        query,
        mergedCategoryById,
      );
      return {
        ...globalBriefing,
        id: `${SCOPED_OFFLINE_CACHE_ID_PREFIX}${globalBriefing.id}`,
        payload: filteredPayload as unknown as OfflineJsonValue,
      };
    }
    return cached.find((item) => {
      const payload = item.payload as Partial<WeeklyDigest> | null;
      return Boolean(
        payload &&
        !payload.isHistorical &&
        payload.windowDays === query.days &&
        inferDigestSynthesisStatus(payload) !== 'fallback',
      );
    });
  }

  type LoadDigestOutcome = 'resolved' | 'unavailable' | 'error' | 'aborted';

  async function loadDigest(
    options: {
      sync?: boolean;
      force?: boolean;
      query?: DigestQueryParams;
    } = {},
  ): Promise<LoadDigestOutcome> {
    const query = options.query ?? {
      days: Number(selectedDays) || DEFAULT_WINDOW_DAYS,
      category: selectedCategory,
      feedId: selectedFeedId,
      signature: selectedSignature,
    };
    const queryKey = buildQueryKey(query);
    let activeQueryKey = queryKey;
    digestRestoreSequence += 1;
    lastLoadedQueryKey = queryKey;

    const {
      requestId: currentRequest,
      controller: requestController,
      release,
    } = requestTracker.begin(queryKey);
    const { signal, cleanup: clearRequestTimeout } =
      createBriefingRequestSignal(requestController.signal);

    if (!hasResolvedDigest) loading = true;
    else refreshing = true;
    statusAnnouncement = query.signature
      ? 'Opening saved briefing snapshot.'
      : hasResolvedDigest
        ? 'Refreshing briefing.'
        : 'Loading briefing.';
    errorMessage = '';
    sessionExpired = false;
    snapshotUnavailable = false;

    const isStillActiveQuery = () =>
      !requestController.signal.aborted &&
      requestTracker.isCurrent(currentRequest) &&
      lastLoadedQueryKey === activeQueryKey;

    try {
      if (options.sync && !query.signature) {
        await syncFeeds({ silent: true });
      }
      if (!isStillActiveQuery()) return 'aborted';

      const params = new SvelteURLSearchParams({ days: String(query.days) });
      if (query.category) params.set('category', query.category);
      else if (query.feedId) params.set('feedId', query.feedId);
      if (query.signature) params.set('signature', query.signature);
      if (options.force && !query.signature) params.set('refresh', '1');

      const res = await fetch(`/api/digest?${params.toString()}`, {
        headers: { Accept: 'application/json' },
        signal,
      });

      if (res.status === 404 && query.signature) {
        let errorPayload: { code?: string; error?: string } | null = null;
        try {
          errorPayload = (await res.json()) as {
            code?: string;
            error?: string;
          };
        } catch {
          errorPayload = null;
        }
        if (
          !errorPayload?.code ||
          errorPayload.code === 'SNAPSHOT_UNAVAILABLE'
        ) {
          if (!isStillActiveQuery()) return 'aborted';
          const scope = offlineScope();
          const rawCached = await getCachedDigests(scope, 12).catch(() => []);
          const cached = await reconcileCachedDigestsWithOfflineState(
            scope,
            rawCached,
          ).catch(() => rawCached);
          if (!isStillActiveQuery()) return 'aborted';
          const exactSnapshot = pickOfflineCachedBriefing(cached, query);
          if (exactSnapshot) {
            const rawNextDigest = briefingFromLegacy(
              exactSnapshot.payload as unknown as WeeklyDigest,
            );
            const nextDigest: WeeklyDigest = rawNextDigest.isHistorical
              ? rawNextDigest
              : { ...rawNextDigest, isHistorical: true };
            resetIncludedPagination();
            revalidateIncludedFilters(nextDigest);
            digest = nextDigest;
            selectedDays = nextDigest.windowDays || query.days;
            selectedCategory = nextDigest.category ?? query.category;
            selectedFeedId = nextDigest.feedId ?? query.feedId;
            selectedSignature = query.signature;
            usingCachedFallback = true;
            usingScopedOfflineFallback = false;
            fallbackWindowNotice = null;
            snapshotUnavailable = false;
            hasResolvedDigest = true;
            statusAnnouncement = `Loaded cached snapshot from ${snapshotDateLabel(nextDigest.generatedAt)}.`;
            return isStillActiveQuery() ? 'resolved' : 'aborted';
          }
          snapshotUnavailable = true;
          usingCachedFallback = false;
          usingScopedOfflineFallback = false;
          fallbackWindowNotice = null;
          errorMessage = '';
          statusAnnouncement =
            errorPayload?.error ||
            'Saved briefing snapshot is no longer available.';
          return isStillActiveQuery() ? 'unavailable' : 'aborted';
        }
      }

      if (res.status === 401) {
        if (!isStillActiveQuery()) return 'aborted';
        markSessionExpired();
        sessionExpired = true;
        usingCachedFallback = false;
        fallbackWindowNotice = null;
        snapshotUnavailable = false;
        selectedDays = query.days;
        errorMessage = 'Session expired — sign in to load your briefing.';
        statusAnnouncement = errorMessage;
        return 'error';
      }

      if (!res.ok) {
        throw new Error('Failed to load the briefing.');
      }

      clearSessionExpired();
      sessionExpired = false;

      const rawLoaded = briefingFromLegacy((await res.json()) as WeeklyDigest);
      if (!isStillActiveQuery()) return 'aborted';

      if (
        !query.signature &&
        typeof rawLoaded.windowDays === 'number' &&
        rawLoaded.windowDays > 0 &&
        rawLoaded.windowDays !== query.days
      ) {
        throw new Error('Failed to load the briefing for the selected window.');
      }

      const nextDays = query.signature
        ? rawLoaded.windowDays || query.days
        : query.days;
      const loaded: WeeklyDigest =
        rawLoaded.windowDays === nextDays
          ? rawLoaded
          : { ...rawLoaded, windowDays: nextDays };

      if (
        loaded.synthesisStatus !== 'empty' &&
        loaded.synthesisStatus !== 'fallback' &&
        loaded.totalArticles > 0
      ) {
        void cacheDigest(
          offlineScope(),
          buildCacheDigestRecord(loaded, nextDays),
          {},
          { preserveArticleOrder: true },
        ).catch(() => undefined);
      }

      const nextCategory = loaded.category ?? query.category;
      const nextFeedId = !nextCategory ? (loaded.feedId ?? query.feedId) : null;
      const currentCategory = digest.category ?? null;
      const currentFeedId = !currentCategory ? (digest.feedId ?? null) : null;
      const retainActiveBriefing = Boolean(
        options.force &&
        loaded.synthesisStatus === 'fallback' &&
        hasResolvedDigest &&
        !digest.isHistorical &&
        isAuthoritativeBriefingPayload(digest) &&
        (digest.windowDays || DEFAULT_WINDOW_DAYS) === nextDays &&
        currentCategory === nextCategory &&
        currentFeedId === nextFeedId,
      );

      snapshotUnavailable = false;
      if (!retainActiveBriefing) {
        usingCachedFallback = false;
        usingScopedOfflineFallback = false;
        fallbackWindowNotice = null;
        resetIncludedPagination();
        revalidateIncludedFilters(loaded);
        digest = loaded;
      }
      selectedDays = nextDays;
      selectedCategory = nextCategory;
      selectedFeedId = nextFeedId;
      selectedSignature =
        !retainActiveBriefing && loaded.isHistorical ? loaded.signature : null;
      syncDigestUrl({
        days: nextDays,
        category: selectedCategory,
        feedId: selectedFeedId,
        signature: selectedSignature,
      });
      hasResolvedDigest = true;

      if (!retainActiveBriefing && loaded.isHistorical) {
        statusAnnouncement = `Viewing saved briefing snapshot from ${snapshotDateLabel(loaded.generatedAt)}.`;
      } else if (
        loaded.synthesisStatus === 'empty' ||
        loaded.totalArticles === 0
      ) {
        statusAnnouncement =
          'No eligible stories arrived in the selected window.';
      } else if (loaded.synthesisStatus === 'fallback') {
        statusAnnouncement = retainActiveBriefing
          ? 'AI synthesis unavailable; keeping current briefing.'
          : `AI synthesis unavailable; showing heuristic fallback briefing for ${loaded.totalArticles} eligible stories from ${loaded.totalFeeds} feeds.`;
        if (options.force) {
          addToast(
            retainActiveBriefing
              ? 'AI synthesis unavailable — keeping current briefing.'
              : 'AI synthesis unavailable — showing heuristic fallback briefing.',
            'warning',
          );
        }
      } else if (loaded.synthesisStatus === 'ai' && loaded.aiGenerated) {
        statusAnnouncement = `AI briefing ready. ${loaded.totalArticles} eligible stories from ${loaded.totalFeeds} feeds.`;
      } else {
        statusAnnouncement = `Heuristic briefing ready (AI disabled). ${loaded.totalArticles} eligible stories from ${loaded.totalFeeds} feeds.`;
      }
      return isStillActiveQuery() ? 'resolved' : 'aborted';
    } catch (err) {
      if (!isStillActiveQuery()) return 'aborted';
      const scope = offlineScope();
      const [rawCached, cachedArticlesForCategories] = await Promise.all([
        getCachedDigests(scope, 12).catch(() => []),
        query.category ? getCachedArticles(scope).catch(() => []) : [],
      ]);
      const cached = await reconcileCachedDigestsWithOfflineState(
        scope,
        rawCached,
      ).catch(() => rawCached);
      if (!isStillActiveQuery()) return 'aborted';

      const extraCategoryById: Record<string, string> = Object.create(null);
      for (const item of cachedArticlesForCategories) {
        if (item.feed_id && item.feed_category) {
          extraCategoryById[item.feed_id] = item.feed_category;
        }
      }

      const cachedBriefing = pickOfflineCachedBriefing(
        cached,
        query,
        extraCategoryById,
      );
      if (cachedBriefing) {
        const isScopedFromGlobal = cachedBriefing.id.startsWith(
          SCOPED_OFFLINE_CACHE_ID_PREFIX,
        );
        const rawNextDigest = briefingFromLegacy(
          cachedBriefing.payload as unknown as WeeklyDigest,
        );
        const nextDigest: WeeklyDigest =
          query.signature && !rawNextDigest.isHistorical
            ? { ...rawNextDigest, isHistorical: true }
            : rawNextDigest;
        const loadedDays = nextDigest.windowDays || query.days;
        resetIncludedPagination();
        revalidateIncludedFilters(nextDigest);
        digest = nextDigest;
        selectedDays = loadedDays;
        selectedCategory = nextDigest.category ?? query.category;
        selectedFeedId = !selectedCategory
          ? (nextDigest.feedId ?? query.feedId)
          : null;
        selectedSignature = query.signature;
        syncDigestUrl({
          days: loadedDays,
          category: selectedCategory,
          feedId: selectedFeedId,
          signature: selectedSignature,
        });
        const resolvedQueryKey = buildQueryKey({
          days: loadedDays,
          category: selectedCategory,
          feedId: selectedFeedId,
          signature: selectedSignature,
        });
        activeQueryKey = resolvedQueryKey;
        lastLoadedQueryKey = resolvedQueryKey;
        usingCachedFallback = true;
        usingScopedOfflineFallback = isScopedFromGlobal;
        fallbackWindowNotice = query.signature
          ? null
          : { requestedDays: query.days, loadedDays };
        snapshotUnavailable = false;
        hasResolvedDigest = true;
        errorMessage = '';
        statusAnnouncement = isScopedFromGlobal
          ? `Offline mode: showing ${nextDigest.allArticles.length} ${selectedCategory || selectedFeedTitle || 'scoped'} ${nextDigest.allArticles.length === 1 ? 'story' : 'stories'} filtered from your cached ${formatWindowOptionLabel(loadedDays)} briefing.`
          : !query.signature && query.days !== loadedDays
            ? `Offline fallback: ${formatWindowOptionLabel(query.days)} is not cached; showing cached ${formatWindowOptionLabel(loadedDays)} briefing with ${nextDigest.allArticles.length} cached stories.`
            : `Offline mode: showing cached ${formatWindowOptionLabel(loadedDays)} briefing with ${nextDigest.allArticles.length} cached stories.`;
        if (options.force) {
          addToast(
            'Unable to refresh briefing — showing cached briefing.',
            'warning',
          );
        }
        return isStillActiveQuery() ? 'resolved' : 'aborted';
      }

      usingScopedOfflineFallback = false;
      selectedDays = query.days;
      errorMessage = formatError(err);
      statusAnnouncement = '';
      return isStillActiveQuery() ? 'error' : 'aborted';
    } finally {
      clearRequestTimeout();
      release();
      if (requestTracker.isCurrent(currentRequest)) {
        loading = false;
        refreshing = false;
      }
    }
  }

  let browserOffline = $state(
    typeof navigator !== 'undefined' && navigator.onLine === false,
  );

  beforeNavigate((navigation) => {
    const targetPath = navigation.to?.url.pathname ?? '';
    if (targetPath.startsWith('/articles/')) {
      flushDigestSnapshot(true);
    } else if (targetPath && targetPath !== '/digest') {
      clearDigestSnapshot(currentDigestQueryKey);
    }
  });

  onMount(() => {
    scrollContainerEl = document.querySelector<HTMLElement>(
      '#main-content, main',
    );
    const onScroll = () => {
      if (
        restoringDigestScroll ||
        !scrollContainerEl ||
        loading ||
        !hasResolvedDigest ||
        usingCachedFallback
      ) {
        return;
      }
      lastKnownScrollTop = Math.max(0, Math.round(scrollContainerEl.scrollTop));
      if (scrollSnapshotTimer) clearTimeout(scrollSnapshotTimer);
      scrollSnapshotTimer = setTimeout(() => {
        scrollSnapshotTimer = null;
        writeDigestSnapshot(lastKnownScrollTop);
      }, 150);
    };
    const onPageHide = () => {
      flushDigestSnapshot();
    };
    scrollContainerEl?.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pagehide', onPageHide);

    const syncBrowserOffline = () => {
      browserOffline =
        typeof navigator !== 'undefined' && navigator.onLine === false;
    };
    syncBrowserOffline();
    const handleOnline = () => {
      syncBrowserOffline();
      if (
        (usingCachedFallback || Boolean(errorMessage)) &&
        !browserOffline &&
        !sessionExpired &&
        !isSessionExpired()
      ) {
        void refreshLiveDigest({ silent: true });
      }
    };
    const handleOffline = () => {
      syncBrowserOffline();
    };
    const handleOfflineSyncReconciled = (event: Event) => {
      syncBrowserOffline();
      const detailScope = (event as CustomEvent<{ scope?: string } | undefined>)
        .detail?.scope;
      if (detailScope && detailScope !== offlineScope()) return;
      if (
        (usingCachedFallback || Boolean(errorMessage)) &&
        !browserOffline &&
        !sessionExpired &&
        !isSessionExpired()
      ) {
        void refreshLiveDigest({ silent: true });
      }
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener(
      OFFLINE_SYNC_RECONCILED_EVENT,
      handleOfflineSyncReconciled,
    );

    const unregisterShortcuts = shortcutShell?.registerViewHandler({
      onShortcut: handleDigestShortcut,
    });

    if (
      initialState.hasSnapshot &&
      initialState.digest.synthesisStatus !== 'empty' &&
      initialState.digest.synthesisStatus !== 'fallback' &&
      initialState.digest.totalArticles > 0
    ) {
      void cacheDigest(
        offlineScope(),
        buildCacheDigestRecord(
          initialState.digest,
          initialState.digest.windowDays || selectedDays,
        ),
        {},
        { preserveArticleOrder: true },
      ).catch(() => undefined);
    }

    const mountedUrl = getActivePageUrl();
    const initialRefresh = ['1', 'true'].includes(
      (mountedUrl.searchParams.get('refresh') || '').trim().toLowerCase(),
    );
    const currentQuery = parseUrlQueryParams(mountedUrl.searchParams);
    const effectiveInitialRefresh = initialRefresh && !currentQuery.signature;
    syncDigestUrl(currentQuery);
    const currentQueryKey = buildQueryKey(currentQuery);
    const restoredFromSnapshot =
      !effectiveInitialRefresh &&
      tryRestoreDigestFromSnapshot(currentQuery, currentQueryKey);
    if (
      !restoredFromSnapshot &&
      (effectiveInitialRefresh || currentQueryKey !== lastLoadedQueryKey)
    ) {
      void loadDigest({ force: effectiveInitialRefresh, query: currentQuery });
    }

    const handleOfflineArticleUpdated = (event: Event) => {
      const detail = (event as CustomEvent<OfflineArticle | undefined>).detail;
      if (!detail?.id) return;
      digest = applyOfflineArticleUpdateToDigest(digest, detail);
      revalidateIncludedFilters(digest);
      void reconcileCachedDigestsInStore(offlineScope()).catch(() => undefined);
    };
    window.addEventListener(
      'feed-me-maybe:offline-article-updated',
      handleOfflineArticleUpdated,
    );

    return () => {
      if (scrollSnapshotTimer) {
        clearTimeout(scrollSnapshotTimer);
        scrollSnapshotTimer = null;
      }
      scrollContainerEl?.removeEventListener('scroll', onScroll);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener(
        'feed-me-maybe:offline-article-updated',
        handleOfflineArticleUpdated,
      );
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener(
        OFFLINE_SYNC_RECONCILED_EVENT,
        handleOfflineSyncReconciled,
      );
      unregisterShortcuts?.();
      requestTracker.abortAll();
    };
  });

  onDestroy(() => {
    if (scrollSnapshotTimer) {
      clearTimeout(scrollSnapshotTimer);
      scrollSnapshotTimer = null;
    }
  });

  $effect(() => {
    const activeUrl = getActivePageUrl();
    const urlHref = `${activeUrl.pathname}${activeUrl.search}`;
    const urlQuery = parseUrlQueryParams(activeUrl.searchParams);
    if (pendingUrlSyncCount > 0) return;
    desiredUrlHref = urlHref;
    const nextKey = buildQueryKey(urlQuery);
    if (!lastLoadedQueryKey || nextKey === lastLoadedQueryKey) return;
    resetIncludedPagination();
    selectedDays = urlQuery.days;
    selectedCategory = urlQuery.category;
    selectedFeedId = urlQuery.feedId;
    selectedSignature = urlQuery.signature;
    focusedCardKey = null;
    void loadDigest({ query: urlQuery });
  });

  async function handleCancel(trigger?: HTMLElement | null) {
    if (!loading && !refreshing) return;
    const focusGuard = createFocusGuard(trigger ?? refreshButtonEl);
    requestTracker.abortAll();
    loading = false;
    refreshing = false;

    if (hasResolvedDigest) {
      const preservedDays = digest.windowDays || DEFAULT_WINDOW_DAYS;
      const preservedCategory = digest.category ?? null;
      const preservedFeedId = !preservedCategory
        ? (digest.feedId ?? null)
        : null;
      const preservedSignature = digest.isHistorical ? digest.signature : null;
      const preservedQuery: DigestQueryParams = {
        days: preservedDays,
        category: preservedCategory,
        feedId: preservedFeedId,
        signature: preservedSignature,
      };
      selectedDays = preservedDays;
      selectedCategory = preservedCategory;
      selectedFeedId = preservedFeedId;
      selectedSignature = preservedSignature;
      lastLoadedQueryKey = buildQueryKey(preservedQuery);
      syncDigestUrl(preservedQuery);
      errorMessage = '';
      snapshotUnavailable = false;
      statusAnnouncement = 'Briefing request canceled.';
      await tick();
      focusGuard.restore([() => refreshButtonEl]);
      return;
    }

    lastLoadedQueryKey = '';
    snapshotUnavailable = false;
    errorMessage = 'Briefing request canceled.';
    statusAnnouncement = 'Briefing request canceled.';
    await tick();
    focusGuard.restore([() => retryButtonEl, () => refreshButtonEl]);
  }

  async function refreshLiveDigest(
    options: { silent?: boolean; trigger?: HTMLElement | null } = {},
  ): Promise<void> {
    const { silent = false, trigger } = options;
    if (silent && (refreshingLive || loading || refreshing)) return;
    if (
      !silent &&
      (refreshingLive || trigger?.getAttribute('aria-disabled') === 'true')
    ) {
      return;
    }
    const focusGuard = createFocusGuard([
      offlineBannerEl,
      trigger,
      () =>
        offlineRefreshButtonEl ??
        findElementById('digest-offline-refresh-button'),
    ]);
    const targetDays =
      (!selectedSignature && fallbackWindowNotice?.requestedDays) ||
      Number(selectedDays) ||
      DEFAULT_WINDOW_DAYS;
    const nextQuery: DigestQueryParams = {
      days: targetDays,
      category: selectedCategory,
      feedId: selectedFeedId,
      signature: selectedSignature,
    };
    const refreshSeq = ++refreshLiveSequence;
    refreshingLive = true;
    try {
      const outcome = await loadDigest({ force: false, query: nextQuery });
      if (outcome === 'aborted') return;
      await tick();
      if (usingCachedFallback) {
        focusGuard.restore([
          () =>
            offlineRefreshButtonEl ??
            findElementById('digest-offline-refresh-button'),
          () => refreshButtonEl,
          () => digestHeadingEl,
        ]);
      } else if (errorMessage) {
        focusGuard.restore([
          () => retryButtonEl,
          () => refreshButtonEl,
          () => digestHeadingEl,
        ]);
      } else if (snapshotUnavailable) {
        focusGuard.restore([
          () => returnToLiveButtonEl,
          () => refreshButtonEl,
          () => digestHeadingEl,
        ]);
      } else {
        focusGuard.restore([() => refreshButtonEl, () => digestHeadingEl]);
      }
    } finally {
      if (refreshSeq === refreshLiveSequence) {
        refreshingLive = false;
      }
    }
  }

  async function handleRefresh(trigger?: HTMLElement | null) {
    if (
      refreshing ||
      loading ||
      trigger?.getAttribute('aria-disabled') === 'true'
    ) {
      return;
    }
    const focusGuard = createFocusGuard(
      trigger ?? refreshButtonEl ?? retryButtonEl ?? returnToLiveButtonEl,
    );
    selectedSignature = null;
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
    const outcome = await refreshPromise;
    if (outcome === 'aborted') return;
    await tick();
    if (errorMessage) {
      focusGuard.restore([() => retryButtonEl, () => refreshButtonEl]);
    } else if (snapshotUnavailable) {
      focusGuard.restore([() => returnToLiveButtonEl, () => refreshButtonEl]);
    } else {
      focusGuard.restore([() => refreshButtonEl, () => retryButtonEl]);
    }
  }

  async function handleWindowChange(event: Event) {
    const selectEl = event.currentTarget as HTMLSelectElement;
    const focusGuard = createFocusGuard(selectEl);
    resetIncludedPagination();
    const nextDays = Number(selectEl.value) || DEFAULT_WINDOW_DAYS;
    selectedDays = nextDays;
    selectedSignature = null;
    focusedCardKey = null;
    const nextQuery: DigestQueryParams = {
      days: nextDays,
      category: selectedCategory,
      feedId: selectedFeedId,
      signature: null,
    };
    syncDigestUrl(nextQuery);
    const outcome = await loadDigest({ query: nextQuery });
    if (outcome === 'aborted') return;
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
    const outcome = await loadDigest({ query: nextQuery });
    if (outcome === 'aborted') return;
    await tick();
    focusGuard.restore([() => scopeSelectEl, () => retryButtonEl]);
  }

  async function clearScope(trigger?: HTMLElement | null) {
    const focusGuard = createFocusGuard(trigger ?? scopeSelectEl);
    resetIncludedPagination();
    selectedCategory = null;
    selectedFeedId = null;
    selectedSignature = null;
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
    const outcome = await loadDigest({ query: nextQuery });
    if (outcome === 'aborted') return;
    await tick();
    focusGuard.restore([() => scopeSelectEl, () => refreshButtonEl]);
  }

  function getBriefingScrollBehavior(): ScrollBehavior {
    if (
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ) {
      return 'auto';
    }
    return 'smooth';
  }

  function scrollBriefingToTop(): void {
    if (typeof window === 'undefined') return;
    const behavior = getBriefingScrollBehavior();
    document.getElementById('main-content')?.scrollTo?.({ top: 0, behavior });
    window.scrollTo?.({ top: 0, behavior });
  }

  async function openHistorySnapshot(
    item: DigestHistoryEntry,
    trigger?: HTMLElement | null,
  ) {
    const focusGuard = trigger ? createFocusGuard(trigger) : null;
    resetIncludedPagination();
    const nextDays = item.windowDays || selectedDays;
    selectedDays = nextDays;
    selectedCategory = item.category ?? null;
    selectedFeedId = !item.category ? (item.feedId ?? null) : null;
    selectedSignature = item.signature;
    activeClusterFilter = null;
    activeFeedId = null;
    activeFeedTitle = '';
    focusedCardKey = null;
    const nextQuery: DigestQueryParams = {
      days: nextDays,
      category: selectedCategory,
      feedId: selectedFeedId,
      signature: item.signature,
    };
    syncDigestUrl(nextQuery);
    const outcome = await loadDigest({ query: nextQuery });
    if (outcome === 'aborted') return;
    await tick();
    scrollBriefingToTop();
    if (focusGuard) {
      if (snapshotUnavailable) {
        focusGuard.restore(
          [() => returnToLiveButtonEl, () => refreshButtonEl],
          { preventScroll: true },
        );
      } else if (errorMessage) {
        focusGuard.restore([() => retryButtonEl, () => refreshButtonEl], {
          preventScroll: true,
        });
      } else {
        focusGuard.restore(
          [
            () => returnToLiveButtonEl,
            () =>
              (digestHeadingEl?.isConnected ? digestHeadingEl : null) ??
              findElementById('digest-heading'),
            () => refreshButtonEl,
          ],
          { preventScroll: true },
        );
      }
    }
  }

  async function returnToLiveBriefing(trigger?: HTMLElement | null) {
    const focusGuard = createFocusGuard(trigger ?? returnToLiveButtonEl);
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
    const livePromise = loadDigest({ query: nextQuery });
    await tick();
    if (refreshButtonEl && !refreshButtonEl.contains(document.activeElement)) {
      focusGuard.focusInterim(() => refreshButtonEl);
    }
    const outcome = await livePromise;
    if (outcome === 'aborted') return;
    await tick();
    if (errorMessage) {
      focusGuard.restore([() => retryButtonEl, () => refreshButtonEl]);
    } else {
      focusGuard.restore([() => refreshButtonEl, () => windowSelectEl]);
    }
  }

  function isActiveHistoryItem(item: DigestHistoryEntry): boolean {
    if (!digest.signature) return false;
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
  {const isPending = $derived(Boolean(pendingArticleIds[article.id]))}
  {const saved = $derived(isTrue(article.saved))}
  {const read = $derived(isTrue(article.read))}
  {const liked = $derived(isTrue(article.thumbs_up))}
  {const disliked = $derived(isTrue(article.thumbs_down))}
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
        >
          <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" />
        </svg>
      {/snippet}
    </ToggleButton>

    <ToggleButton
      class="card-action-btn"
      pressedClass="text-[var(--fmm-accent-fg)]"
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
        >
          {#if read}<path d="M20 6 9 17l-5-5" />{:else}<circle
              cx="12"
              cy="12"
              r="9"
            />{/if}
        </svg>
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
      >
        <path d="M3 6h18" /><path
          d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"
        /><path d="M8 6V4a2 2 0 0 1 2-2h4c1 0 2 1 2 2v2" />
      </svg>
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
        >
          <path d="M7 10v12" /><path
            d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2h0a3.13 3.13 0 0 1 3 3.88Z"
          />
        </svg>
      {/snippet}
    </ToggleButton>

    <button
      type="button"
      class={['card-action-btn', { 'card-action-btn-disliked': disliked }]}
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
      >
        <path d="M17 14V2" /><path
          d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22h0a3.13 3.13 0 0 1-3-3.88Z"
        />
      </svg>
      <span class={compact ? 'sr-only' : 'hidden xl:inline'}>Dislike</span>
    </button>
  </div>
{/snippet}

{#snippet historyPanel()}
  {#if visibleHistory.length > 0}
    <details
      open
      class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-5"
    >
      <summary
        class="flex min-h-7 cursor-pointer items-center text-lg font-semibold text-[var(--fmm-ink)]"
      >
        Briefing history
        <span class="ml-1 text-xs font-normal text-[var(--fmm-ink-muted)]">
          ({Math.min(visibleHistory.length, 12)})
        </span>
      </summary>
      <div class="mt-4 space-y-2">
        {#each visibleHistory.slice(0, 12) as item (item.signature)}
          {const active = $derived(isActiveHistoryItem(item))}
          <button
            type="button"
            data-history-window={item.windowDays}
            data-history-signature={item.signature}
            aria-current={active ? 'true' : undefined}
            class="flex w-full items-start justify-between gap-3 rounded-none border px-3 py-2.5 text-left text-xs transition {active
              ? 'border-primary-400/45 bg-[var(--fmm-surface-active)] text-[var(--fmm-ink)]'
              : 'border-[var(--fmm-rule)] bg-[var(--fmm-surface)] text-[var(--fmm-ink-secondary)] hover:border-primary-300/35 hover:bg-[var(--fmm-surface)]'}"
            onclick={(event) =>
              void openHistorySnapshot(item, event.currentTarget)}
          >
            <div class="min-w-0 flex-1">
              <div class="line-clamp-2 font-medium text-[var(--fmm-ink)]">
                {item.headline}
              </div>
              <div
                class="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--fmm-ink-muted)]"
              >
                <span>
                  {item.windowDays}d · {item.totalArticles}
                  {item.totalArticles === 1 ? 'story' : 'stories'}
                </span>
                {#if item.category}
                  <span>·</span>
                  <span class="text-[var(--fmm-accent-fg)]">
                    {item.category}
                  </span>
                {:else if item.feedTitle || item.feedId}
                  <span>·</span>
                  <span class="truncate text-[var(--fmm-accent-fg)]">
                    {item.feedTitle || item.feedId}
                  </span>
                {/if}
                {#if active}
                  <span>·</span>
                  <span class="font-semibold text-[var(--fmm-accent-fg)]">
                    {digest.isHistorical ? 'Viewing' : 'Latest'}
                  </span>
                {/if}
              </div>
            </div>
            <time class="flex-none text-[11px] text-[var(--fmm-ink-muted)]">
              {new Date(item.generatedAt).toLocaleDateString(undefined, {
                month: 'short',
                day: 'numeric',
              })}
            </time>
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
    class="mb-8 flex flex-col gap-6 border-b border-[var(--fmm-rule)] pb-7 md:flex-row md:items-end md:justify-between"
  >
    <div class="min-w-0">
      <div
        class="mb-3 flex flex-wrap items-center gap-2 text-xs font-bold uppercase tracking-[0.2em] text-[var(--fmm-accent-fg)]"
      >
        <span
          class="inline-block h-2 w-2 rounded-full bg-primary-300 shadow-[0_0_18px_var(--color-primary-300)]"
        ></span>Calm Daily Briefing
        {#if activeScopeLabel}
          <span
            class="rounded-none bg-[var(--fmm-surface-active)] px-2.5 py-0.5 text-[11px] tracking-normal normal-case text-[var(--fmm-accent-fg)]"
          >
            {activeScopeLabel}
          </span>
        {/if}
      </div>
      <h1
        id="digest-heading"
        bind:this={digestHeadingEl}
        tabindex="-1"
        class="max-w-3xl scroll-mt-6 text-3xl font-semibold tracking-tight text-[var(--fmm-ink)] md:text-5xl"
      >
        {snapshotUnavailable
          ? 'Saved briefing unavailable'
          : hasResolvedDigest
            ? digest.briefing?.headline || digest.headline
            : 'Calm Daily Briefing'}
      </h1>
      {#if hasResolvedDigest && !errorMessage && !snapshotUnavailable}
        <p
          class="mt-3 max-w-2xl text-sm leading-relaxed text-[var(--fmm-ink-muted)] md:text-base"
        >
          {#if usingScopedOfflineFallback && activeScopeLabel}
            {activeScopeLabel} · {windowLabel(digest.windowStart)} – {windowLabel(
              digest.windowEnd,
            )} · {retainedArticleCount}
            {retainedArticleCount === 1 ? 'story' : 'stories'} cached offline
          {:else}
            {windowLabel(digest.windowStart)} – {windowLabel(digest.windowEnd)} ·
            {digest.totalFeeds}
            {digest.totalFeeds === 1 ? 'feed' : 'feeds'} · {digest.totalArticles}
            eligible {digest.totalArticles === 1
              ? 'story'
              : 'stories'}{hasBoundedArticleSet
              ? ` · ${retainedArticleCount} cached offline`
              : ''}
          {/if}
        </p>
      {:else}
        <p
          class="mt-3 max-w-2xl text-sm leading-relaxed text-[var(--fmm-ink-muted)] md:text-base"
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
        <option value="" selected={selectedScopeValue === ''}>All feeds</option>
        {#if availableCategories.length > 0 || selectedCategory}
          <optgroup label="Categories">
            {#if selectedCategory && !availableCategories.includes(selectedCategory)}
              <option
                value="category:{selectedCategory}"
                selected={selectedScopeValue === `category:${selectedCategory}`}
              >
                {selectedCategory}
              </option>
            {/if}
            {#each availableCategories as category (category)}
              <option
                value="category:{category}"
                selected={selectedScopeValue === `category:${category}`}
              >
                {category}
              </option>
            {/each}
          </optgroup>
        {/if}
        {#if availableFeeds.length > 0 || selectedFeedId}
          <optgroup label="Feeds">
            {#if selectedFeedId && !availableFeeds.some((feed) => feed.id === selectedFeedId)}
              <option
                value="feed:{selectedFeedId}"
                selected={selectedScopeValue === `feed:${selectedFeedId}`}
              >
                {selectedFeedTitle}
              </option>
            {/if}
            {#each availableFeeds as feed (feed.id)}
              <option
                value="feed:{feed.id}"
                selected={selectedScopeValue === `feed:${feed.id}`}
              >
                {feed.title}
              </option>
            {/each}
          </optgroup>
        {/if}
      </select>

      {#if activeScopeLabel}
        <button
          type="button"
          class="btn preset-outlined-surface-300-700"
          onclick={(event) => void clearScope(event.currentTarget)}
          aria-label="All feeds — reset briefing scope"
        >
          All feeds
        </button>
      {/if}

      <label class="sr-only" for="briefing-window">
        Briefing window
      </label><select
        id="briefing-window"
        bind:this={windowSelectEl}
        class="input min-w-32"
        bind:value={
          () => String(selectedDays),
          (nextValue) => {
            selectedDays = Number(nextValue) || DEFAULT_WINDOW_DAYS;
          }
        }
        onchange={(event) => void handleWindowChange(event)}
      >
        {#each windowOptions as days (days)}<option
            value={String(days)}
            selected={selectedDays === days}
          >
            {formatWindowOptionLabel(days)}
          </option>{/each}
      </select><button
        bind:this={refreshButtonEl}
        type="button"
        class="btn {isSynthesizing
          ? 'preset-outlined-warning-400-600 text-[var(--fmm-warning-fg)] hover:bg-[var(--fmm-warning-bg)]'
          : `preset-filled-surface-200-800${browserOffline ? ' cursor-not-allowed opacity-60' : ''}`}"
        onclick={(event) =>
          void (isSynthesizing
            ? handleCancel(event.currentTarget)
            : handleRefresh(event.currentTarget))}
        aria-disabled={!isSynthesizing && browserOffline ? 'true' : undefined}
        aria-label={isSynthesizing ? 'Cancel briefing' : 'Refresh briefing'}
      >
        {#if isSynthesizing}<span
            aria-hidden="true"
            class="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent"
          ></span><span>Cancel</span>{:else}Refresh{/if}
      </button>
      <a
        href={briefingFeedTokensHref}
        data-get-briefing-feed-url
        class="btn preset-outlined-surface-300-700 no-underline"
      >
        Get feed URL
      </a>
    </div>
  </header>

  {#if isSynthesizing && !hasResolvedDigest}
    <LoadingState
      label="Loading briefing"
      announce={false}
      contentClass="space-y-6"
    >
      <div class="animate-pulse space-y-3 pt-2">
        <div class="h-3 w-32 rounded-none bg-[var(--fmm-surface-hover)]"></div>
        <div
          class="h-10 w-3/4 rounded-none bg-[var(--fmm-surface-hover)]"
        ></div>
        <div
          class="h-5 w-full max-w-2xl rounded-none bg-[var(--fmm-surface-hover)]"
        ></div>
      </div>
      <div class="grid gap-4 lg:grid-cols-3">
        {#each [1, 2, 3] as item (item)}<div
            class="animate-pulse rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-5"
          >
            <div
              class="h-3 w-24 rounded-none bg-[var(--fmm-surface-hover)]"
            ></div>
            <div
              class="mt-5 h-6 w-full rounded-none bg-[var(--fmm-surface-hover)]"
            ></div>
            <div
              class="mt-3 h-4 w-5/6 rounded-none bg-[var(--fmm-surface-hover)]"
            ></div>
            <div
              class="mt-2 h-4 w-2/3 rounded-none bg-[var(--fmm-surface-hover)]"
            ></div>
          </div>{/each}
      </div>
    </LoadingState>
  {:else if snapshotUnavailable}
    <div data-snapshot-unavailable class="glass-card mt-6 p-8 text-center">
      <p class="mb-2 text-lg font-medium text-[var(--fmm-ink)]">
        Saved briefing snapshot unavailable
      </p>
      <p class="section-subtitle" role="alert">
        That historical briefing snapshot is unknown or has expired from your
        12-issue history.
      </p>
      <button
        bind:this={returnToLiveButtonEl}
        type="button"
        class="btn preset-filled-primary-500 mt-6"
        onclick={(event) => void returnToLiveBriefing(event.currentTarget)}
      >
        Return to live briefing
      </button>
    </div>
  {:else if errorMessage || !hasResolvedDigest}
    <div
      class="glass-card mt-6 p-8 text-center"
      data-digest-signin-notice={sessionExpired ? '' : undefined}
    >
      <p class="mb-2 text-lg font-medium text-[var(--fmm-ink)]">
        {sessionExpired ? 'Session expired' : 'Briefing unavailable'}
      </p>
      <p class="section-subtitle" role="alert">
        {errorMessage || 'Briefing request canceled.'}
      </p>
      <div class="mt-6 flex flex-wrap items-center justify-center gap-3">
        {#if sessionExpired}
          <a href={signInHref} class="btn preset-filled-primary-500">Sign in</a>
        {/if}
        <button
          bind:this={retryButtonEl}
          type="button"
          class="btn preset-filled-surface-200-800"
          onclick={(event) => void handleRefresh(event.currentTarget)}
        >
          Retry
        </button>
      </div>
    </div>
  {:else}
    {#if usingCachedFallback}
      <div
        bind:this={offlineBannerEl}
        data-offline-banner
        class="mb-6 flex flex-col gap-3 rounded-none border border-secondary-400/30 bg-secondary-500/10 p-4 text-sm text-[var(--fmm-ink)] sm:flex-row sm:items-center sm:justify-between"
        role="status"
      >
        <div class="flex items-start gap-3">
          <span
            class="mt-0.5 inline-flex flex-none items-center rounded-none bg-secondary-500/20 px-2.5 py-0.5 text-xs font-bold uppercase tracking-wider text-[var(--fmm-accent-fg)]"
          >
            {usingScopedOfflineFallback
              ? 'Scoped offline cache'
              : fallbackWindowNotice &&
                  fallbackWindowNotice.requestedDays !==
                    fallbackWindowNotice.loadedDays
                ? 'Cross-window fallback'
                : 'Offline cache'}
          </span>
          <p class="leading-relaxed text-[var(--fmm-ink-secondary)]">
            {#if usingScopedOfflineFallback}
              Offline mode: showing {retainedArticleCount}
              <strong>
                {selectedCategory || selectedFeedTitle || 'scoped'}
              </strong>
              {retainedArticleCount === 1 ? 'story' : 'stories'} filtered from your
              cached <strong>{formatWindowOptionLabel(selectedDays)}</strong> briefing.
            {:else if fallbackWindowNotice && fallbackWindowNotice.requestedDays !== fallbackWindowNotice.loadedDays}
              Offline fallback: <strong>
                {formatWindowOptionLabel(fallbackWindowNotice.requestedDays)}
              </strong>
              is not cached on this device. Showing cached
              <strong>
                {formatWindowOptionLabel(fallbackWindowNotice.loadedDays)}
              </strong>
              briefing instead ({retainedArticleCount}{hasBoundedArticleSet
                ? ` of ${digest.totalArticles} full-window`
                : ''}
              {retainedArticleCount === 1 ? 'story' : 'stories'} retained offline).
            {:else}
              Offline mode: showing cached <strong>
                {formatWindowOptionLabel(selectedDays)}
              </strong>
              briefing saved {timeAgo(digest.generatedAt)} ({retainedArticleCount}{hasBoundedArticleSet
                ? ` of ${digest.totalArticles} full-window`
                : ''}
              {retainedArticleCount === 1 ? 'story' : 'stories'} retained offline).
            {/if}
            {#if !browserOffline}
              Refresh to load the live briefing.
            {/if}
          </p>
        </div>
        <div
          class="flex flex-none flex-wrap items-center gap-2 self-start sm:self-center"
        >
          {#if usingScopedOfflineFallback}
            <button
              type="button"
              class="btn preset-outlined-surface-300-700 flex-none"
              onclick={(event) => void clearScope(event.currentTarget)}
              aria-label="All feeds — reset offline briefing scope"
            >
              All feeds
            </button>
          {/if}
          <SpinnerButton
            id="digest-offline-refresh-button"
            data-offline-refresh
            bind:buttonEl={offlineRefreshButtonEl}
            baseClass="btn preset-tonal inline-flex min-h-11 flex-none items-center justify-center gap-2"
            busy={refreshingLive}
            label="Refresh live briefing"
            busyLabel="Refreshing…"
            onclick={(event) =>
              void refreshLiveDigest({ trigger: event.currentTarget })}
          >
            {#snippet icon()}
              <svg
                aria-hidden="true"
                xmlns="http://www.w3.org/2000/svg"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                <path d="M3 3v5h5" />
                <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                <path d="M16 16h5v5" />
              </svg>
            {/snippet}
          </SpinnerButton>
        </div>
      </div>
    {/if}

    {#if digest.isHistorical}
      <div
        data-snapshot-banner
        class="mb-6 flex flex-col gap-3 rounded-none border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] p-4 text-sm text-[var(--fmm-ink)] sm:flex-row sm:items-center sm:justify-between"
        role="status"
      >
        <div class="flex flex-wrap items-center gap-2.5">
          <span
            class="inline-flex flex-none items-center rounded-none bg-[var(--fmm-surface-active)] px-2.5 py-0.5 text-xs font-bold uppercase tracking-wider text-[var(--fmm-accent-fg)]"
          >
            Saved snapshot
          </span>
          <p class="leading-relaxed text-[var(--fmm-ink-secondary)]">
            Viewing past briefing generated {snapshotDateLabel(
              digest.generatedAt,
            )}. Triage actions still update your live reading state.
          </p>
        </div>
        <button
          bind:this={returnToLiveButtonEl}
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
        class="mb-6 flex flex-col gap-2 rounded-none border border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] p-4 text-sm text-[var(--fmm-ink)] sm:flex-row sm:items-center sm:justify-between"
        role="status"
      >
        <div class="flex items-start gap-3">
          <span
            class="mt-0.5 inline-flex flex-none items-center rounded-none bg-[var(--fmm-warning-bg)] px-2.5 py-0.5 text-xs font-bold uppercase tracking-wider text-[var(--fmm-warning-fg)]"
          >
            {digest.synthesisStatus === 'fallback'
              ? 'Heuristic fallback'
              : 'Heuristic mode'}
          </span>
          <p class="leading-relaxed text-[var(--fmm-ink-secondary)]">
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
            class="inline-flex min-h-7 flex-none items-center text-xs font-semibold text-[var(--fmm-accent-fg)] underline underline-offset-4 hover:text-[var(--fmm-accent-fg)]"
          >
            Configure AI →
          </a>
        {/if}
      </div>
    {/if}

    <section
      class="mb-8 border border-t-2 border-[var(--fmm-rule)] border-t-[var(--fmm-accent-rule)] bg-[var(--fmm-surface)] p-6 md:p-8"
    >
      <div
        class="flex flex-col gap-6 lg:flex-row lg:items-start lg:justify-between"
      >
        <div class="max-w-3xl">
          <div
            class="mb-3 text-xs font-bold uppercase tracking-[0.18em] text-[var(--fmm-accent-fg)]"
          >
            The short version
          </div>
          <div
            class="text-lg leading-relaxed text-[var(--fmm-ink)] md:text-2xl md:leading-snug [&_a]:text-[var(--fmm-accent)] [&_a]:underline [&_ul]:mt-2 [&_ul]:list-disc [&_ul]:pl-5"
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
          class="grid grid-cols-2 border-t border-l border-[var(--fmm-rule)] text-xs sm:grid-cols-4 lg:min-w-[24rem]"
        >
          <div
            class="border-r border-b border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] p-3"
          >
            <div class="text-[var(--fmm-ink-muted)]">Eligible</div>
            <div
              class="mt-1 text-xl font-semibold tabular-nums text-[var(--fmm-ink)]"
            >
              {digest.inclusionCounts.eligibleArticles}
            </div>
          </div>
          <div
            class="border-r border-b border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] p-3"
          >
            <div class="text-[var(--fmm-ink-muted)]">Read</div>
            <div
              class="mt-1 text-xl font-semibold tabular-nums text-[var(--fmm-ink)]"
            >
              {digest.inclusionCounts.read}
            </div>
          </div>
          <div
            class="border-r border-b border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] p-3"
          >
            <div class="text-[var(--fmm-ink-muted)]">Unread</div>
            <div
              class="mt-1 text-xl font-semibold tabular-nums text-[var(--fmm-accent-fg)]"
            >
              {digest.inclusionCounts.unread}
            </div>
          </div>
          <div
            class="border-r border-b border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] p-3"
          >
            <div class="text-[var(--fmm-ink-muted)]">Grouped</div>
            <div
              class="mt-1 text-xl font-semibold tabular-nums text-[var(--fmm-warning-fg)]"
            >
              {digest.inclusionCounts.deduplicatedArticles}
            </div>
          </div>
        </div>
      </div>
      <div
        class="mt-6 flex flex-wrap gap-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--fmm-ink-muted)]"
      >
        <span
          class="rounded-none px-3 py-1.5 {digest.aiGenerated
            ? 'bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]'
            : digest.synthesisStatus === 'fallback' && digest.totalArticles > 0
              ? 'bg-[var(--fmm-warning-bg)] text-[var(--fmm-warning-fg)]'
              : 'bg-[var(--fmm-surface-hover)] text-[var(--fmm-ink-muted)]'}"
        >
          {digest.aiGenerated
            ? 'AI synthesized'
            : digest.synthesisStatus === 'empty' || digest.totalArticles === 0
              ? 'Quiet window'
              : digest.synthesisStatus === 'fallback'
                ? 'Heuristic fallback'
                : 'Heuristic briefing'}
        </span><span
          class="rounded-none bg-[var(--fmm-success-bg)] px-3 py-1.5 text-[var(--fmm-success-fg)]"
        >
          Read + unread processed
        </span><span
          class="rounded-none bg-[var(--fmm-surface-active)] px-3 py-1.5 text-[var(--fmm-accent-fg)]"
        >
          {digest.inclusionCounts.hiddenRead} hidden read included
        </span>{#if digest.inclusionCounts.duplicateArticles > 0}<span
            class="rounded-none bg-[var(--fmm-warning-bg)] px-3 py-1.5 text-[var(--fmm-warning-fg)]"
          >
            {digest.inclusionCounts.duplicateArticles} related duplicates grouped
          </span>{/if}{#if digest.isHistorical}<span
            class="rounded-none bg-[var(--fmm-surface-active)] px-3 py-1.5 text-[var(--fmm-accent-fg)]"
          >
            Snapshot · {snapshotDateLabel(digest.generatedAt)}
          </span>{:else if digest.cacheHit}<span
            class="rounded-none bg-[var(--fmm-surface-hover)] px-3 py-1.5"
          >
            Cached · {timeAgo(digest.generatedAt)}
          </span>{:else}<span
            class="rounded-none bg-[var(--fmm-surface-hover)] px-3 py-1.5"
          >
            Updated {timeAgo(digest.generatedAt)}
          </span>{/if}
      </div>
      {#if digest.takeaways.length > 0}<div
          class="mt-6 grid gap-3 border-t border-[var(--fmm-rule)] pt-5 md:grid-cols-3"
        >
          {#each digest.takeaways.slice(0, 3) as item, i (`${i}-${item}`)}<div
              class="flex gap-2 text-sm leading-relaxed text-[var(--fmm-ink-secondary)]"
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
        class="mb-8 rounded-none border border-[var(--fmm-warning-border)] bg-warning-500/5 p-4"
      >
        <summary
          class="flex min-h-7 cursor-pointer items-center text-sm font-semibold text-[var(--fmm-warning-fg)]"
        >
          Notes about uncertainty ({digest.briefing.uncertainty.length})
        </summary>
        <div
          class="mt-3 space-y-1.5 text-sm leading-relaxed text-[var(--fmm-ink-secondary)]"
        >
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
          <p class="mb-2 text-lg font-medium text-[var(--fmm-ink)]">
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
                class="mb-1 text-[11px] font-bold uppercase tracking-[0.18em] text-[var(--fmm-accent-fg)]"
              >
                Start here
              </div>
              <h2
                id="start-here"
                class="text-2xl font-semibold tracking-tight text-[var(--fmm-ink)]"
              >
                Recommended reading
              </h2>
            </div>
            <span class="text-xs text-[var(--fmm-ink-muted)]">
              {rankedStories.length}
              {rankedStories.length === 1 ? 'story' : 'stories'}
            </span>
          </div>
          {#if rankedStories.length > 0}<div class="space-y-3">
              {#each rankedStories as story, index (`${index}:${story.article.id}`)}
                {const cardKey = $derived(`recommended:${story.article.id}`)}
                {const clusterLabel = $derived(storyClusterLabel(story))}
                {const primaryOpenMode = $derived(
                  digestArticleOpenMode(story.article),
                )}
                {const discussionHref = $derived(
                  resolveArticleDiscussionUrl(story.article),
                )}
                <article
                  data-digest-card={cardKey}
                  data-digest-section="recommended"
                  data-article-id={story.article.id}
                  onfocusin={() => {
                    focusedCardKey = cardKey;
                  }}
                  class="group rounded-none border bg-[var(--fmm-surface)] p-4 transition duration-300 hover:-translate-y-0.5 hover:border-primary-300/35 hover:bg-[var(--fmm-surface)] md:p-5 {focusedCardKey ===
                  cardKey
                    ? 'border-primary-300/50 ring-1 ring-primary-300/45'
                    : 'border-[var(--fmm-rule)]'}"
                >
                  <div class="flex gap-4">
                    <div
                      class="flex h-8 w-8 flex-none items-center justify-center rounded-none bg-[var(--fmm-surface-hover)] text-xs font-bold"
                      style="color: {story.accent};"
                    >
                      {String(index + 1).padStart(2, '0')}
                    </div>
                    <div class="min-w-0 flex-1">
                      <div
                        class="mb-1 flex flex-wrap items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--fmm-ink-muted)]"
                      >
                        <span style="color: {story.accent};">
                          {story.section}
                        </span><span>·</span><button
                          type="button"
                          class="inline-flex min-h-6 items-center rounded-none px-1.5 py-0.5 text-left transition hover:bg-[var(--fmm-surface-hover)] hover:text-[var(--fmm-accent-fg)]"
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
                        </button><span>·</span><span>
                          {timeAgo(articleDate(story.article))}
                        </span><span
                          class="rounded-none bg-[var(--fmm-surface-hover)] px-2 py-0.5"
                        >
                          {story.status}
                        </span>{#if clusterLabel}<button
                            type="button"
                            data-cluster-filter
                            class="inline-flex min-h-6 items-center rounded-none bg-[var(--fmm-surface-active)] px-2.5 py-0.5 text-[var(--fmm-accent-fg)] transition hover:bg-[var(--fmm-surface-active)]"
                            aria-label="{clusterLabel}, show {Math.max(
                              story.relatedArticleIds.length,
                              story.sourceCount,
                            )} clustered stories for {story.article.title}"
                            onclick={(event) =>
                              void filterByCluster(story, event.currentTarget)}
                          >
                            {clusterLabel}
                          </button>{/if}
                      </div>
                      <a
                        data-digest-primary-link
                        href={digestPrimaryLinkHref(story.article)}
                        target={primaryOpenMode === 'tab'
                          ? '_blank'
                          : undefined}
                        rel={primaryOpenMode === 'tab'
                          ? 'noopener noreferrer'
                          : undefined}
                        onauxclick={(e) =>
                          handlePrimaryLinkAuxClick(
                            e,
                            story.article,
                            rankedStoryIds,
                          )}
                        onclick={(e) =>
                          void openDigestArticle(
                            e,
                            story.article,
                            rankedStoryIds,
                          )}
                        class="block min-h-7 py-0.5 text-base font-semibold leading-snug text-[var(--fmm-ink)] underline decoration-transparent underline-offset-4 transition group-hover:decoration-primary-300/50 md:text-lg"
                      >
                        {story.article.title}
                      </a>{#if story.reason}<div
                          class="mt-2 text-sm leading-relaxed text-[var(--fmm-ink-muted)] [&_a]:text-primary-300 [&_a]:underline [&_ul]:list-disc [&_ul]:pl-4"
                        >
                          <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                          {@html renderDigestMarkdown(story.reason)}
                        </div>{/if}{#if story.uncertainty}<div
                          class="mt-2 text-xs leading-relaxed text-[var(--fmm-warning-fg)] [&_a]:text-primary-300 [&_a]:underline"
                        >
                          <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                          Uncertainty: {@html renderDigestMarkdown(
                            story.uncertainty,
                          )}
                        </div>{/if}
                      <div
                        class="mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-[var(--fmm-rule)] pt-2.5 text-xs"
                      >
                        <div
                          class="flex flex-wrap items-center gap-x-3 gap-y-1"
                        >
                          <a
                            data-digest-source-link
                            href={digestArticleExternalHref(story.article)}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label="Open source for {story.article.title}"
                            onclick={(event) =>
                              handleExternalSourceActivation(
                                event,
                                story.article,
                              )}
                            onauxclick={(event) =>
                              handleExternalSourceActivation(
                                event,
                                story.article,
                              )}
                            class="inline-flex min-h-6 items-center gap-1 py-1 text-[var(--fmm-accent-fg)] underline decoration-primary-400/30 underline-offset-2 hover:text-[var(--fmm-accent-fg)]"
                          >
                            <span>Open source</span><span aria-hidden="true">
                              ↗
                            </span>
                          </a>{#if discussionHref}<a
                              data-digest-discussion-link
                              href={discussionHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label="Discuss {story.article.title}"
                              title="Open discussion (c)"
                              class="inline-flex min-h-6 items-center gap-1 py-1 text-[var(--fmm-ink-muted)] underline decoration-surface-400/30 underline-offset-2 hover:text-[var(--fmm-accent-fg)]"
                            >
                              <span>Discuss</span><span aria-hidden="true">
                                ↗
                              </span>
                            </a>{/if}{#if isTrue(story.article.saved)}<span
                              class="text-[var(--fmm-success-fg)]"
                            >
                              Saved
                            </span>{/if}{#if isTrue(story.article.read)}<span
                              class="text-[var(--fmm-ink-muted)]"
                            >
                              Read
                            </span>{#if isTrue(story.article.hidden)}<span
                                class="text-[var(--fmm-warning-fg)]"
                              >
                                Hidden read
                              </span>{/if}{:else}<span
                              class="text-[var(--fmm-accent-fg)]"
                            >
                              Unread
                            </span>{/if}
                        </div>
                        {@render triageButtons(story.article, false)}
                      </div>
                    </div>
                  </div>
                </article>{/each}
            </div>{:else}<div
              class="rounded-none border border-dashed border-[var(--fmm-rule)] p-5 text-sm text-[var(--fmm-ink-muted)]"
            >
              No recommended stories for the selected window.
            </div>{/if}
        </section>

        <aside class="space-y-8" aria-label="Themes and source coverage">
          <details
            open={digest.themes.length > 0}
            class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-5"
          >
            <summary
              class="flex min-h-7 cursor-pointer items-center text-lg font-semibold text-[var(--fmm-ink)]"
            >
              Related themes <span
                class="ml-1 text-xs font-normal text-[var(--fmm-ink-muted)]"
              >
                ({digest.themes.length})
              </span>
            </summary>
            <div class="mt-4 space-y-4">
              {#each digest.themes as theme, themeIndex (`${themeIndex}:${theme.name.toLowerCase()}`)}<div>
                  <div class="text-sm font-semibold text-[var(--fmm-ink)]">
                    {theme.name}
                  </div>
                  <div
                    class="mt-1 text-xs leading-relaxed text-[var(--fmm-ink-muted)] [&_a]:text-primary-300 [&_a]:underline"
                  >
                    <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                    {@html renderDigestMarkdown(theme.summary)}
                  </div>
                  <div class="mt-2 space-y-2">
                    {#each theme.articles.slice(0, 3) as article, articleIndex (`${articleIndex}:${article.id}`)}
                      {const cardKey = $derived(
                        `theme:${themeIndex}:${article.id}`,
                      )}
                      {const themeArticleIds = $derived(
                        theme.articles.slice(0, 3).map((item) => item.id),
                      )}
                      {const themeOpenMode = $derived(
                        digestArticleOpenMode(article),
                      )}
                      {const themeDiscussionHref = $derived(
                        resolveArticleDiscussionUrl(article),
                      )}
                      <article
                        data-digest-card={cardKey}
                        data-digest-section="theme:{themeIndex}"
                        data-article-id={article.id}
                        onfocusin={() => {
                          focusedCardKey = cardKey;
                        }}
                        class="rounded-none border bg-[var(--fmm-surface)] p-2.5 transition {focusedCardKey ===
                        cardKey
                          ? 'border-primary-300/50 ring-1 ring-primary-300/45'
                          : 'border-[var(--fmm-rule)] hover:border-primary-300/30'}"
                      >
                        <div class="flex items-start justify-between gap-2">
                          <a
                            data-digest-primary-link
                            href={digestPrimaryLinkHref(article)}
                            target={themeOpenMode === 'tab'
                              ? '_blank'
                              : undefined}
                            rel={themeOpenMode === 'tab'
                              ? 'noopener noreferrer'
                              : undefined}
                            onauxclick={(e) =>
                              handlePrimaryLinkAuxClick(
                                e,
                                article,
                                themeArticleIds,
                              )}
                            onclick={(e) =>
                              void openDigestArticle(
                                e,
                                article,
                                themeArticleIds,
                              )}
                            class="line-clamp-2 min-h-6 flex-1 py-0.5 text-xs font-medium text-[var(--fmm-accent-fg)] hover:text-[var(--fmm-accent-fg)]"
                          >
                            {article.title}
                          </a>
                          <div class="flex flex-none items-center gap-1">
                            {#if themeDiscussionHref}
                              <a
                                data-digest-discussion-link
                                href={themeDiscussionHref}
                                target="_blank"
                                rel="noopener noreferrer"
                                aria-label="Discuss {article.title}"
                                title="Open discussion (c)"
                                class="inline-flex min-h-6 items-center gap-0.5 px-1 text-[11px] text-[var(--fmm-ink-muted)] underline decoration-surface-400/30 underline-offset-2 hover:text-[var(--fmm-accent-fg)]"
                              >
                                <span>Discuss</span><span aria-hidden="true">
                                  ↗
                                </span>
                              </a>
                            {/if}
                            <a
                              data-digest-source-link
                              href={digestArticleExternalHref(article)}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label="Open source for {article.title}"
                              onclick={(event) =>
                                handleExternalSourceActivation(event, article)}
                              onauxclick={(event) =>
                                handleExternalSourceActivation(event, article)}
                              class="inline-flex min-h-6 min-w-6 flex-none items-center justify-center text-xs text-[var(--fmm-ink-muted)] hover:text-[var(--fmm-accent-fg)]"
                            >
                              <span aria-hidden="true">↗</span>
                            </a>
                          </div>
                        </div>
                        <div
                          class="mt-1.5 border-t border-[var(--fmm-rule)] pt-1"
                        >
                          {@render triageButtons(article, true)}
                        </div>
                      </article>{/each}
                  </div>
                </div>{/each}{#if digest.themes.length === 0}<p
                  class="text-sm text-[var(--fmm-ink-muted)]"
                >
                  Themes will appear as coverage accumulates.
                </p>{/if}
            </div>
          </details>
          <details
            class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-5"
          >
            <summary
              class="flex min-h-7 cursor-pointer items-center text-lg font-semibold text-[var(--fmm-ink)]"
            >
              Sources <span
                class="ml-1 text-xs font-normal text-[var(--fmm-ink-muted)]"
              >
                ({displayedActiveFeeds.length})
              </span>
            </summary>
            {#if hasBoundedArticleSet || (usingCachedFallback && displayedActiveFeeds.length < digest.totalFeeds)}
              <p class="mt-2 text-xs text-[var(--fmm-ink-muted)]">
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
                {const feedTitle = $derived(
                  formatFeedTitle(feed.title, 'Unknown Feed').replace(
                    /\s+/g,
                    ' ',
                  ),
                )}
                <button
                  type="button"
                  class="flex min-h-7 w-full items-center justify-between gap-3 rounded-none px-2 py-1.5 text-left text-sm transition hover:bg-[var(--fmm-surface-hover)] {activeFeedId ===
                  feed.feedId
                    ? 'bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]'
                    : ''}"
                  aria-pressed={activeFeedId === feed.feedId}
                  aria-label="{feedTitle} {feed.count} {feed.count === 1
                    ? 'story'
                    : 'stories'}, filter included stories by source"
                  onclick={(event) =>
                    void filterBySource(
                      feed.feedId,
                      feedTitle,
                      event.currentTarget,
                    )}
                >
                  <span
                    class="truncate {activeFeedId === feed.feedId
                      ? 'font-medium text-[var(--fmm-accent-fg)]'
                      : 'text-[var(--fmm-ink-secondary)]'}"
                  >
                    {feedTitle}
                  </span>
                  <span
                    aria-hidden="true"
                    class="flex-none rounded-none bg-[var(--fmm-surface-hover)] px-2 py-0.5 text-xs text-[var(--fmm-ink-muted)]"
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
        class="mt-12 border-t border-[var(--fmm-rule)] pt-8"
        aria-labelledby="all-included"
      >
        <div
          class="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between"
        >
          <div>
            <div
              class="mb-1 text-[11px] font-bold uppercase tracking-[0.18em] text-[var(--fmm-accent-fg)]"
            >
              Full included list
            </div>
            <h2
              id="all-included"
              bind:this={allIncludedHeadingEl}
              tabindex="-1"
              class="scroll-mt-6 text-2xl font-semibold tracking-tight text-[var(--fmm-ink)]"
            >
              All included
            </h2>
            <p class="mt-1 text-sm text-[var(--fmm-ink-muted)]">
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
            <label class="sr-only" for="all-included-search">
              Filter included articles
            </label><input
              id="all-included-search"
              bind:this={allIncludedSearchEl}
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
            >
              {isAllListVisible
                ? 'Hide list'
                : `Browse ${retainedArticleCount}`}
            </button>
          </div>
        </div>
        {#if activeClusterFilter || activeFeedId || allQuery.trim()}
          <div
            class="mt-4 flex flex-wrap items-center gap-2 text-xs text-[var(--fmm-ink-muted)]"
          >
            {#if activeClusterFilter}
              <button
                type="button"
                data-filter-chip="cluster"
                class="inline-flex min-h-6 items-center gap-1.5 rounded-none bg-[var(--fmm-surface-active)] px-3 py-1 text-[var(--fmm-accent-fg)] transition hover:bg-primary-500/25"
                aria-label="Cluster: {activeClusterFilter.title} ({activeClusterFilter
                  .articleIds.length}), remove cluster filter"
                onclick={(event) =>
                  void clearClusterFilter(event.currentTarget)}
              >
                <span>
                  Cluster: {activeClusterFilter.title} ({activeClusterFilter
                    .articleIds.length})
                </span>
                <span aria-hidden="true">×</span>
              </button>
            {/if}
            {#if activeFeedId}
              <button
                type="button"
                data-filter-chip="source"
                class="inline-flex min-h-6 items-center gap-1.5 rounded-none bg-secondary-500/15 px-3 py-1 text-[var(--fmm-accent-fg)] transition hover:bg-secondary-500/25"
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
                class="inline-flex min-h-6 items-center gap-1.5 rounded-none bg-[var(--fmm-surface-hover)] px-3 py-1 text-[var(--fmm-ink-secondary)] transition hover:bg-[var(--fmm-surface-hover)]"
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
              class="inline-flex min-h-6 items-center rounded-none px-2 py-0.5 text-[var(--fmm-accent-fg)] underline hover:text-[var(--fmm-accent-fg)]"
              onclick={(event) =>
                void clearIncludedFilters(event.currentTarget)}
            >
              Clear all
            </button>
          </div>
        {/if}
        {#if isAllListVisible}<div class="mt-5 grid gap-2 md:grid-cols-2">
            {#each visibleAllArticles as article, articleIndex (`${articleIndex}:${article.id}`)}
              {const cardKey = $derived(`included:${article.id}`)}
              {const includedOpenMode = $derived(
                digestArticleOpenMode(article),
              )}
              {const includedDiscussionHref = $derived(
                resolveArticleDiscussionUrl(article),
              )}
              <article
                data-digest-card={cardKey}
                data-digest-section="included"
                data-article-id={article.id}
                onfocusin={() => {
                  focusedCardKey = cardKey;
                }}
                class="flex flex-col gap-2 rounded-none border bg-[var(--fmm-surface)] p-3 transition {focusedCardKey ===
                cardKey
                  ? 'border-primary-300/50 ring-1 ring-primary-300/45'
                  : 'border-[var(--fmm-rule)] hover:border-primary-300/30'}"
              >
                <div class="flex items-start gap-3">
                  <div class="min-w-0 flex-1">
                    <a
                      id="digest-included-title-{article.id}"
                      data-digest-primary-link
                      href={digestPrimaryLinkHref(article)}
                      target={includedOpenMode === 'tab' ? '_blank' : undefined}
                      rel={includedOpenMode === 'tab'
                        ? 'noopener noreferrer'
                        : undefined}
                      onauxclick={(e) =>
                        handlePrimaryLinkAuxClick(
                          e,
                          article,
                          filteredAllArticleIds,
                        )}
                      onclick={(e) =>
                        void openDigestArticle(
                          e,
                          article,
                          filteredAllArticleIds,
                        )}
                      class="line-clamp-2 min-h-6 py-0.5 text-sm font-medium text-[var(--fmm-ink)] hover:text-[var(--fmm-accent-fg)]"
                    >
                      {article.title}
                    </a>
                    <div
                      class="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-surface-500"
                    >
                      <span>{formatFeedTitle(article.feed_title)}</span><span>
                        ·
                      </span><span>
                        {timeAgo(articleDate(article))}
                      </span>{#if isTrue(article.read)}<span
                          class="text-[var(--fmm-ink-muted)]"
                        >
                          read
                        </span>{:else}<span class="text-[var(--fmm-accent-fg)]">
                          unread
                        </span>{/if}{#if isTrue(article.hidden)}<span
                          class="text-[var(--fmm-warning-fg)]"
                        >
                          hidden read
                        </span>{/if}
                    </div>
                  </div>
                  <div class="flex flex-none items-center gap-1.5">
                    {#if includedDiscussionHref}
                      <a
                        data-digest-discussion-link
                        href={includedDiscussionHref}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label="Discuss {article.title}"
                        title="Open discussion (c)"
                        class="inline-flex min-h-6 items-center gap-0.5 px-1 text-xs text-[var(--fmm-ink-muted)] underline decoration-surface-400/30 underline-offset-2 hover:text-[var(--fmm-accent-fg)]"
                      >
                        <span>Discuss</span><span aria-hidden="true">↗</span>
                      </a>
                    {/if}
                    <a
                      data-digest-source-link
                      href={digestArticleExternalHref(article)}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label="Open source for {article.title}"
                      onclick={(event) =>
                        handleExternalSourceActivation(event, article)}
                      onauxclick={(event) =>
                        handleExternalSourceActivation(event, article)}
                      class="inline-flex min-h-6 min-w-6 flex-none items-center justify-center text-xs text-[var(--fmm-accent-fg)] hover:text-[var(--fmm-accent-fg)]"
                    >
                      <span aria-hidden="true">↗</span>
                    </a>
                  </div>
                </div>
                <div class="border-t border-[var(--fmm-rule)] pt-1.5">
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
              class="mt-5 rounded-none border border-dashed border-[var(--fmm-rule)] p-5 text-sm text-[var(--fmm-ink-muted)]"
            >
              No included stories match that filter.
            </p>{/if}{/if}
      </section>
    {/if}
  {/if}
</div>
