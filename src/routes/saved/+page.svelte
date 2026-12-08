<script lang="ts">
  import { getContext, untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { SvelteSet } from 'svelte/reactivity';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import { readSessionFeedToken } from '#lib/client/feed-token-session.ts';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import ArticleSortPills from '#lib/components/ArticleSortPills.svelte';
  import FeedToolbar from '#lib/components/FeedToolbar.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import {
    parseSavedArticleSort,
    type ArticleSort,
  } from '#lib/constants/article-sort.ts';
  import {
    advanceServerStateWatermark,
    cacheArticles,
    cacheSavedArticles,
    getServerStateAnchor,
    getServerStateWatermark,
    hasInFlightOnlineSaves,
    hasSyntheticOfflineFallback,
    OFFLINE_ARTICLES_CHANGED_EVENT,
    OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
    reconcileArticlesWithOfflineState,
    refreshOfflineArticleBodies,
    shouldIgnoreStaleOfflineFallback,
    type OfflineArticle,
    waitForInFlightOnlineSaves,
  } from '#lib/offline/index.ts';
  import {
    DEFAULT_OFFLINE_LIMITS,
    OFFLINE_CACHE_VERSION,
  } from '#lib/offline/types.ts';
  import {
    buildSyndicationUrl,
    buildTokensSettingsHref,
  } from '#lib/syndication.ts';
  import {
    SHELL_FEED_STATE_CONTEXT_KEY,
    type ShellFeedStateContext,
  } from '#lib/utils/sidebar-state.ts';

  let {
    data,
  }: {
    data: {
      articles: OfflineArticle[];
      savedArticleIds?: string[];
      page: number;
      totalPages: number;
      totalArticles: number;
      initialHasMore: boolean;
      nextCursor?: string | null;
      unreadOnly?: boolean;
      sort?: ArticleSort;
      snapshotAt: number;
      snapshotRevision?: number;
      serverStateAt?: number | null;
      stateLineageId?: string | null;
      stateHistoryAnchor?: string | null;
      stateAnchorPresent?: boolean;
      offlineFallback?: boolean;
    };
  } = $props();
  const shellFeedState = getContext<ShellFeedStateContext | undefined>(
    SHELL_FEED_STATE_CONTEXT_KEY,
  );
  let articles = $state<OfflineArticle[]>([]);
  let snapshotCountDelta = $state(0);
  let baseSavedCount = $state(0);
  let savedSnapshotAt = $state<number | null>(null);
  let savedSnapshotRevision = $state<number | undefined>(undefined);
  let liveServerSnapshot = $state<OfflineArticle[]>([]);
  let activeSavedArticleIds = $state<string[] | undefined>(undefined);
  let activePage = $state(1);
  let activeTotalPages = $state(1);
  let activeInitialHasMore = $state(false);
  let activeNextCursor = $state<string | null | undefined>(undefined);
  let activeServerStateAt = $state<number | null | undefined>(undefined);
  let activeStateLineageId = $state<string | null | undefined>(undefined);
  let activeStateHistoryAnchor = $state<string | null | undefined>(undefined);
  let activeStateAnchorPresent = $state<boolean | undefined>(undefined);
  let privateDataCleared = $state(false);
  let initialReconcileDone = $state(false);
  const reconciledRemovedIds = new SvelteSet<string>();

  let activeUnreadOnly = $state(
    untrack(() =>
      data.unreadOnly !== undefined
        ? Boolean(data.unreadOnly)
        : page.url.searchParams.get('unread') === '1',
    ),
  );
  let activeSort = $state<ArticleSort>(
    untrack(() =>
      data.sort
        ? parseSavedArticleSort(data.sort)
        : parseSavedArticleSort(page.url.searchParams.get('sort')),
    ),
  );

  const currentUnreadOnly = $derived(activeUnreadOnly);
  const currentSort = $derived<ArticleSort>(activeSort);

  function setUnreadFilter(nextUnread: boolean): void {
    const next = new URL(page.url.href);
    if (nextUnread) {
      next.searchParams.set('unread', '1');
    } else {
      next.searchParams.delete('unread');
    }
    next.searchParams.delete('page');
    const target = `${next.pathname}${next.search}`;
    const current = `${page.url.pathname}${page.url.search}`;
    if (target !== current) {
      void goto(target, { replace: true, reset: false });
    }
  }

  const isFallbackPageData = $derived(hasSyntheticOfflineFallback(data));
  const isFallbackData = $derived(hasSyntheticOfflineFallback(data, page.data));
  const sessionId = $derived(page.data.sessionId);
  const userId = $derived(String(page.data.userId || 'admin'));
  const hasLiveSavedSnapshot = $derived(
    savedSnapshotAt !== null && savedSnapshotAt > 0,
  );

  const localOnlySavedCount = $derived(
    articles.filter(
      (item) => item.local_only && (!currentUnreadOnly || !item.read),
    ).length,
  );

  const savedCount = $derived(
    isFallbackPageData && !hasLiveSavedSnapshot
      ? articles.length
      : Math.max(
          0,
          (savedSnapshotAt === null
            ? (data.totalArticles ?? data.articles.length)
            : baseSavedCount) +
            snapshotCountDelta +
            localOnlySavedCount,
        ),
  );

  const effectiveSnapshotAt = $derived(
    !isFallbackPageData && data.snapshotAt > 0
      ? data.snapshotAt
      : (savedSnapshotAt ?? 0),
  );
  const effectiveSnapshotRevision = $derived(
    !isFallbackPageData && data.snapshotRevision !== undefined
      ? data.snapshotRevision
      : savedSnapshotRevision,
  );

  const loadMoreSearchParams = $derived.by(() => {
    const params: Record<string, string> = {
      saved: '1',
    };
    if (currentUnreadOnly) {
      params.unread = '1';
    }
    if (currentSort !== 'newest') {
      params.sort = currentSort;
    }
    if (effectiveSnapshotAt > 0) {
      params.snapshotAt = String(effectiveSnapshotAt);
      if (effectiveSnapshotRevision !== undefined) {
        params.snapshotRevision = String(effectiveSnapshotRevision);
      }
    }
    return params;
  });

  // Count refreshes can replace page data while reusing the loaded articles.
  const loadedArticles = $derived<OfflineArticle[]>(data.articles);
  let lastLoadedArticles: OfflineArticle[] | null = null;
  let lastViewKey = '';

  $effect(() => {
    const urlUnread = page.url.searchParams.get('unread') === '1';
    const urlSort = parseSavedArticleSort(page.url.searchParams.get('sort'));
    const incomingUnread = isFallbackPageData
      ? urlUnread
      : data.unreadOnly !== undefined
        ? Boolean(data.unreadOnly)
        : urlUnread;
    const incomingSort = isFallbackPageData
      ? urlSort
      : data.sort
        ? parseSavedArticleSort(data.sort)
        : urlSort;
    if (isFallbackPageData && (hasLiveSavedSnapshot || articles.length > 0)) {
      const fallbackSort = data.sort
        ? parseSavedArticleSort(data.sort)
        : urlSort;
      if (fallbackSort !== urlSort) {
        return;
      }
    }
    const viewKey = `${incomingUnread}:${incomingSort}`;
    const viewChanged = lastViewKey !== '' && viewKey !== lastViewKey;
    if (
      isFallbackPageData &&
      shouldIgnoreStaleOfflineFallback({
        isFallback: true,
        viewChanged,
        hasLiveSnapshot: hasLiveSavedSnapshot,
        recoveredCount: articles.length,
      })
    ) {
      return;
    }
    lastViewKey = viewKey;
    activeUnreadOnly = incomingUnread;
    activeSort = incomingSort;
    if (loadedArticles === lastLoadedArticles && !viewChanged) return;
    lastLoadedArticles = loadedArticles;
    if (!isFallbackPageData) {
      privateDataCleared = false;
      if (
        viewChanged ||
        data.snapshotAt !== savedSnapshotAt ||
        data.snapshotRevision !== savedSnapshotRevision
      ) {
        savedSnapshotAt = data.snapshotAt;
        savedSnapshotRevision = data.snapshotRevision;
        snapshotCountDelta = 0;
        reconciledRemovedIds.clear();
        initialReconcileDone = false;
      }
      activePage = data.page;
      activeTotalPages = data.totalPages;
      activeInitialHasMore = data.initialHasMore;
      activeNextCursor = data.nextCursor;
      activeServerStateAt = data.serverStateAt;
      activeSavedArticleIds = Array.isArray(data.savedArticleIds)
        ? data.savedArticleIds
        : undefined;
      activeStateLineageId = data.stateLineageId;
      activeStateHistoryAnchor = data.stateHistoryAnchor;
      activeStateAnchorPresent = data.stateAnchorPresent;
      liveServerSnapshot = loadedArticles;
      baseSavedCount = data.totalArticles ?? loadedArticles.length;
      const serverIds = new Set(
        loadedArticles.map((item: OfflineArticle) => item.id),
      );
      const allServerSavedIds = Array.isArray(data.savedArticleIds)
        ? new Set([...serverIds, ...data.savedArticleIds])
        : serverIds;
      const current = untrack(() => articles);
      const existingLocal =
        data.page === 1
          ? current.filter(
              (item) =>
                item.local_only &&
                !allServerSavedIds.has(item.id) &&
                (!incomingUnread || !item.read),
            )
          : [];
      articles = [...loadedArticles, ...existingLocal];
      return;
    }
    savedSnapshotAt = null;
    savedSnapshotRevision = undefined;
    liveServerSnapshot = [];
    activeSavedArticleIds = undefined;
    activePage = 1;
    activeTotalPages = 1;
    activeInitialHasMore = false;
    activeNextCursor = null;
    activeServerStateAt = undefined;
    activeStateLineageId = undefined;
    activeStateHistoryAnchor = undefined;
    activeStateAnchorPresent = undefined;
    snapshotCountDelta = 0;
    reconciledRemovedIds.clear();
    initialReconcileDone = false;
    baseSavedCount = 0;
    articles = [];
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    const handlePrivateDataCleared = () => {
      privateDataCleared = true;
      savedSnapshotAt = null;
      savedSnapshotRevision = undefined;
      liveServerSnapshot = [];
      activeSavedArticleIds = undefined;
      activePage = 1;
      activeTotalPages = 1;
      activeInitialHasMore = false;
      activeNextCursor = null;
      activeServerStateAt = undefined;
      activeStateLineageId = undefined;
      activeStateHistoryAnchor = undefined;
      activeStateAnchorPresent = undefined;
      snapshotCountDelta = 0;
      reconciledRemovedIds.clear();
      initialReconcileDone = false;
      baseSavedCount = 0;
      lastLoadedArticles = null;
      articles = [];
      cachedFeedToken = '';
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

  function applySnapshotCountDelta(delta: number): void {
    snapshotCountDelta += delta;
  }

  let cachedFeedToken = $state(readSessionFeedToken());
  let copiedSavedFeed = $state(false);
  let feedTokenCalloutDismissed = $state(false);

  $effect(() => {
    if (typeof window === 'undefined') return;
    cachedFeedToken = readSessionFeedToken();
  });

  const savedFeedTokensHref = $derived(
    buildTokensSettingsHref({
      stream: 'saved',
      format: 'rss',
      unread: currentUnreadOnly,
      sort: currentSort !== 'newest' ? currentSort : null,
    }),
  );

  const savedFeedUrl = $derived(
    cachedFeedToken
      ? buildSyndicationUrl(page.url.origin, {
          stream: 'saved',
          format: 'rss',
          unread: currentUnreadOnly,
          sort: currentSort !== 'newest' ? currentSort : null,
          token: cachedFeedToken,
        })
      : null,
  );

  const savedFeedCalloutText = $derived.by(() => {
    const sortLabel =
      currentSort === 'oldest'
        ? 'Oldest'
        : currentSort === 'ranked'
          ? 'Ranked'
          : null;
    if (currentUnreadOnly && sortLabel) {
      return `External RSS readers need a feed token. Open the builder with Unread and ${sortLabel} filters pre-filled.`;
    }
    if (currentUnreadOnly) {
      return 'External RSS readers need a feed token. Open the builder with Unread filter pre-filled.';
    }
    if (sortLabel) {
      return `External RSS readers need a feed token. Open the builder with ${sortLabel} sort pre-filled.`;
    }
    return 'External RSS readers need a feed token. Open the builder with your Saved stream pre-filled.';
  });

  async function copySavedFeedUrl(): Promise<void> {
    if (!savedFeedUrl) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(savedFeedUrl);
        copiedSavedFeed = true;
        setTimeout(() => {
          copiedSavedFeed = false;
        }, 2500);
        return;
      } catch {
        // Fall through to document copy fallback.
      }
    }
    if (typeof document === 'undefined') return;
    try {
      const textarea = document.createElement('textarea');
      textarea.value = savedFeedUrl;
      textarea.setAttribute('readonly', 'true');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(textarea);
      if (copied) {
        copiedSavedFeed = true;
        setTimeout(() => {
          copiedSavedFeed = false;
        }, 2500);
      }
    } catch {
      // Ignore clipboard errors in restricted environments.
    }
  }

  $effect(() => {
    if (
      typeof window === 'undefined' ||
      privateDataCleared ||
      !sessionId ||
      isFallbackData ||
      navigator.onLine === false ||
      !hasLiveSavedSnapshot ||
      !initialReconcileDone
    ) {
      return;
    }
    const isFullSinglePage =
      !currentUnreadOnly &&
      currentSort === 'newest' &&
      activePage === 1 &&
      !activeInitialHasMore &&
      activeTotalPages <= 1;
    if (isFullSinglePage) return;

    const scope = shellFeedState?.getUserId() || userId;
    const batch = articles
      .filter((item) => !item.local_only)
      .slice(0, DEFAULT_OFFLINE_LIMITS.savedArticles);
    if (batch.length > 0) {
      void cacheArticles(scope, batch).catch(() => undefined);
    }
  });

  $effect(() => {
    if (
      typeof window === 'undefined' ||
      privateDataCleared ||
      !sessionId ||
      isFallbackData ||
      !hasLiveSavedSnapshot ||
      savedSnapshotAt === null
    ) {
      return;
    }
    const scope = shellFeedState?.getUserId() || userId;
    const serverArticles = liveServerSnapshot;
    const snapshotAt = savedSnapshotAt;
    const snapshotRevision = savedSnapshotRevision;
    const serverStateAt = activeServerStateAt;
    const currentSavedArticleIds = activeSavedArticleIds;
    const currentStateLineageId = activeStateLineageId;
    const currentStateHistoryAnchor = activeStateHistoryAnchor;
    const currentStateAnchorPresent = activeStateAnchorPresent;
    const currentPage = activePage;
    const currentTotalPages = activeTotalPages;
    const currentHasMore = activeInitialHasMore;
    const currentTotalArticles = baseSavedCount;
    const unreadFiltered = currentUnreadOnly;
    const sortMode = currentSort;
    const isCanonicalAllNewest = !unreadFiltered && sortMode === 'newest';
    const isFullSinglePage =
      isCanonicalAllNewest &&
      currentPage === 1 &&
      !currentHasMore &&
      currentTotalPages <= 1;
    const serverArticleIds = new Set(serverArticles.map((item) => item.id));
    const hasFullSavedIdList =
      !unreadFiltered &&
      currentPage === 1 &&
      Array.isArray(currentSavedArticleIds);
    let cancelled = false;
    let reconcileRunId = 0;

    async function reconcileSavedView() {
      const runId = ++reconcileRunId;
      const current = untrack(() => articles);
      const currentNonLocal = current.filter((item) => !item.local_only);
      const currentNonLocalIds = new Set(
        currentNonLocal.map((item) => item.id),
      );
      const candidateServerArticles = [...currentNonLocal];
      for (const serverItem of serverArticles) {
        if (
          reconciledRemovedIds.has(serverItem.id) &&
          !currentNonLocalIds.has(serverItem.id)
        ) {
          candidateServerArticles.push(serverItem);
        }
      }

      const rawReconciled = await reconcileArticlesWithOfflineState(
        scope,
        candidateServerArticles,
        {
          savedOnly: true,
          unreadOnly: unreadFiltered,
          includeRetainedSaved: currentPage === 1 && !unreadFiltered,
          isFullSavedSnapshot: isFullSinglePage || hasFullSavedIdList,
          ...(hasFullSavedIdList
            ? { savedArticleIds: currentSavedArticleIds }
            : {}),
          snapshotAt,
          snapshotRevision,
        },
      );
      if (cancelled || privateDataCleared || runId !== reconcileRunId) return;
      if (untrack(() => articles) !== current) {
        return reconcileSavedView();
      }
      const reconciled = rawReconciled.filter(
        (item) => !(item.local_only && serverArticleIds.has(item.id)),
      );

      const keptNonLocalIds = new Set(
        reconciled.filter((item) => !item.local_only).map((item) => item.id),
      );
      let deltaAdjustment = 0;
      for (const candidate of candidateServerArticles) {
        if (!keptNonLocalIds.has(candidate.id)) {
          if (!reconciledRemovedIds.has(candidate.id)) {
            reconciledRemovedIds.add(candidate.id);
            deltaAdjustment -= 1;
          }
        } else if (reconciledRemovedIds.has(candidate.id)) {
          reconciledRemovedIds.delete(candidate.id);
          deltaAdjustment += 1;
        }
      }
      if (deltaAdjustment !== 0) {
        snapshotCountDelta += deltaAdjustment;
      }

      const unchanged =
        reconciled.length === current.length &&
        reconciled.every(
          (item, index) =>
            current[index]?.id === item.id &&
            Boolean(current[index]?.local_only) === Boolean(item.local_only) &&
            Boolean(current[index]?.read) === Boolean(item.read) &&
            Boolean(current[index]?.saved) === Boolean(item.saved) &&
            Boolean(current[index]?.hidden) === Boolean(item.hidden) &&
            Boolean(current[index]?.thumbs_up) === Boolean(item.thumbs_up) &&
            Boolean(current[index]?.thumbs_down) ===
              Boolean(item.thumbs_down) &&
            Boolean(current[index]?.boosted) === Boolean(item.boosted),
        );
      if (!unchanged) {
        articles = reconciled;
      }
    }

    const onOfflineArticlesChanged = () => {
      void reconcileSavedView().catch(() => {
        // Ignore IndexedDB errors when offline storage is unavailable.
      });
    };

    window.addEventListener(
      OFFLINE_ARTICLES_CHANGED_EVENT,
      onOfflineArticlesChanged,
    );

    void (async () => {
      try {
        if (navigator.onLine !== false) {
          let resolvedAnchorPresent = currentStateAnchorPresent;
          if (resolvedAnchorPresent === undefined) {
            const storedAnchor = await getServerStateAnchor(scope);
            if (cancelled || privateDataCleared) return;
            if (
              storedAnchor &&
              currentStateHistoryAnchor !== undefined &&
              storedAnchor !== currentStateHistoryAnchor
            ) {
              if (currentStateHistoryAnchor === null) {
                resolvedAnchorPresent = false;
              } else {
                const probeRes = await fetchWithCsrf('/api/offline/articles', {
                  method: 'POST',
                  cache: 'no-store',
                  headers: {
                    'Content-Type': 'application/json',
                    'X-Offline-Protocol': OFFLINE_CACHE_VERSION,
                    'X-Offline-State-Anchor': storedAnchor,
                  },
                  body: JSON.stringify({
                    ids: [],
                    stateHistoryAnchor: storedAnchor,
                  }),
                }).catch(() => null);
                if (probeRes?.ok) {
                  const probePayload = (await probeRes
                    .json()
                    .catch(() => null)) as {
                    stateAnchorPresent?: unknown;
                  } | null;
                  if (typeof probePayload?.stateAnchorPresent === 'boolean') {
                    resolvedAnchorPresent = probePayload.stateAnchorPresent;
                  }
                }
              }
            }
          }
          if (cancelled || privateDataCleared) return;
          if (currentPage === 1 && isCanonicalAllNewest) {
            if (hasInFlightOnlineSaves(scope)) {
              await reconcileSavedView();
              await waitForInFlightOnlineSaves(scope);
              if (cancelled || privateDataCleared) return;
            }
            await cacheSavedArticles(scope, serverArticles, {
              snapshotAt,
              snapshotRevision,
              serverStateAt,
              ...(Array.isArray(currentSavedArticleIds)
                ? { savedArticleIds: currentSavedArticleIds }
                : {}),
              ...(currentStateLineageId !== undefined
                ? { stateLineageId: currentStateLineageId }
                : {}),
              ...(currentStateHistoryAnchor !== undefined
                ? { stateHistoryAnchor: currentStateHistoryAnchor }
                : {}),
              ...(resolvedAnchorPresent !== undefined
                ? { stateAnchorPresent: resolvedAnchorPresent }
                : {}),
              offlineFallback: isFallbackData,
              page: currentPage,
              totalPages: currentTotalPages,
              totalArticles: currentTotalArticles,
              hasMore: currentHasMore,
            });
          } else {
            if (serverArticles.length > 0 && !isFallbackData) {
              await cacheArticles(
                scope,
                serverArticles.map((article) => ({ ...article, saved: true })),
              );
            }
            if (
              typeof serverStateAt === 'number' &&
              Number.isFinite(serverStateAt)
            ) {
              const prevWatermark = await getServerStateWatermark(scope);
              if (
                resolvedAnchorPresent === false ||
                (prevWatermark !== null &&
                  Math.floor(serverStateAt) < prevWatermark)
              ) {
                await refreshOfflineArticleBodies(scope);
              } else {
                await advanceServerStateWatermark(scope, serverStateAt);
              }
            }
          }
        }
        await reconcileSavedView();
      } catch {
        // Ignore IndexedDB errors when offline storage is unavailable.
      } finally {
        if (!cancelled) {
          initialReconcileDone = true;
        }
      }
    })();

    return () => {
      cancelled = true;
      window.removeEventListener(
        OFFLINE_ARTICLES_CHANGED_EVENT,
        onOfflineArticlesChanged,
      );
    };
  });
</script>

<svelte:head>
  <title>Saved Articles · Feed Me Maybe</title>
</svelte:head>

<div class="mx-auto max-w-7xl">
  <StreamHeader
    title="Saved"
    subtitle={currentUnreadOnly
      ? `${savedCount} unread saved ${savedCount === 1 ? 'article' : 'articles'}`
      : `${savedCount} saved ${savedCount === 1 ? 'article' : 'articles'}`}
  >
    {#snippet actions()}
      <a
        href={savedFeedTokensHref}
        data-get-saved-feed-url
        class="btn preset-tonal inline-flex items-center gap-1.5 no-underline"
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
          <path d="M6 5c7.18 0 13 5.82 13 13" />
          <path d="M6 11a7 7 0 0 1 7 7" />
          <circle cx="5" cy="18" r="1" />
        </svg>
        <span>Get feed URL</span>
      </a>
      {#if savedFeedUrl}
        <button
          type="button"
          data-copy-saved-feed
          class="btn preset-tonal h-9 px-3 text-xs"
          onclick={() => void copySavedFeedUrl()}
        >
          {copiedSavedFeed ? 'Copied feed URL' : 'Copy feed URL'}
        </button>
      {/if}
      <a href="/search?q=is%3Asaved" class="btn preset-tonal no-underline">
        Search saved
      </a>
    {/snippet}
  </StreamHeader>
  <FeedToolbar>
    <div class="feed-sort-tabs" role="group" aria-label="Filter saved articles">
      <button
        type="button"
        class="feed-sort-tab"
        class:feed-sort-tab-active={!currentUnreadOnly}
        aria-pressed={!currentUnreadOnly}
        onclick={() => setUnreadFilter(false)}
      >
        All
      </button>
      <button
        type="button"
        class="feed-sort-tab"
        class:feed-sort-tab-active={currentUnreadOnly}
        aria-pressed={currentUnreadOnly}
        onclick={() => setUnreadFilter(true)}
      >
        Unread
      </button>
    </div>
    {#snippet actions()}
      <ArticleSortPills
        sort={currentSort}
        defaultSort="newest"
        ariaLabel="Sort saved articles"
        replace
      />
    {/snippet}
  </FeedToolbar>
  {#if !cachedFeedToken && !feedTokenCalloutDismissed}
    <section
      aria-label="Feed token notice"
      data-saved-feed-token-callout
      class="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-white/10 border-l-2 border-l-warning-400/80 bg-white/[0.035] px-3.5 py-2.5 backdrop-blur-md"
    >
      <div class="flex min-w-0 items-center gap-2.5">
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.75"
          stroke-linecap="round"
          stroke-linejoin="round"
          class="shrink-0 text-warning-400"
          aria-hidden="true"
        >
          <path
            d="M15.75 5.25a3 3 0 0 1 3 3m3 0a6 6 0 0 1-7.029 5.912c-.563-.097-1.159.026-1.563.43L10.5 17.25H8.25v2.25H6v2.25H2.25v-2.818c0-.597.237-1.17.659-1.591l6.499-6.499c.404-.404.527-1 .43-1.563A6 6 0 1 1 21.75 8.25z"
          />
        </svg>
        <p class="text-xs text-surface-200">{savedFeedCalloutText}</p>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <a
          href={savedFeedTokensHref}
          class="btn preset-filled-primary-500 h-8 px-3 text-xs no-underline"
        >
          Open Feed URL Builder
        </a>
        <button
          type="button"
          class="btn preset-tonal h-8 px-2.5 text-xs"
          onclick={() => {
            feedTokenCalloutDismissed = true;
          }}
        >
          Dismiss
        </button>
      </div>
    </section>
  {/if}
  {#key `${currentUnreadOnly}:${currentSort}`}
    <ArticleList
      bind:articles
      initialPage={hasLiveSavedSnapshot ? activePage : data.page}
      initialHasMore={hasLiveSavedSnapshot
        ? activeInitialHasMore
        : data.initialHasMore}
      initialNextCursor={hasLiveSavedSnapshot
        ? activeNextCursor
        : data.nextCursor}
      totalPages={hasLiveSavedSnapshot ? activeTotalPages : data.totalPages}
      hasLiveSnapshot={hasLiveSavedSnapshot}
      isOfflineFallback={isFallbackPageData && !hasLiveSavedSnapshot}
      showInfiniteScroll={true}
      onSnapshotCountDelta={applySnapshotCountDelta}
      {loadMoreSearchParams}
      savedOnly
      unreadOnly={currentUnreadOnly}
      matchesArticleFilter={currentUnreadOnly
        ? (item) => Boolean(item.saved) && !item.read
        : undefined}
      emptyTitle={currentUnreadOnly
        ? 'No unread saved articles'
        : 'No saved articles'}
      emptyMessage={currentUnreadOnly
        ? 'All saved bookmarks have been read.'
        : 'Save an article to read it later.'}
      emptyCtaHref={null}
    />
  {/key}
</div>
