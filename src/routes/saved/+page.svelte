<script lang="ts">
  import { getContext, untrack } from 'svelte';
  import { page } from '$app/state';
  import { SvelteSet } from 'svelte/reactivity';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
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

  const isFallbackPageData = $derived(hasSyntheticOfflineFallback(data));
  const isFallbackData = $derived(hasSyntheticOfflineFallback(data, page.data));
  const sessionId = $derived(page.data.sessionId);
  const userId = $derived(String(page.data.userId || 'admin'));
  const hasLiveSavedSnapshot = $derived(
    savedSnapshotAt !== null && savedSnapshotAt > 0,
  );

  const localOnlySavedCount = $derived(
    articles.filter((item) => item.local_only).length,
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

  $effect(() => {
    if (loadedArticles === lastLoadedArticles) return;
    lastLoadedArticles = loadedArticles;
    if (!isFallbackPageData) {
      privateDataCleared = false;
      if (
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
              (item) => item.local_only && !allServerSavedIds.has(item.id),
            )
          : [];
      articles = [...loadedArticles, ...existingLocal];
      return;
    }
    if (
      shouldIgnoreStaleOfflineFallback({
        isFallback: true,
        viewChanged: false,
        hasLiveSnapshot: hasLiveSavedSnapshot,
        recoveredCount: articles.length,
      })
    ) {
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

  let savedFeedFormat = $state<'rss' | 'atom' | 'json'>('rss');
  let copiedSavedFeed = $state(false);

  const savedFeedUrl = $derived(
    `${page.url.origin}/syndication/saved.${savedFeedFormat}`,
  );
  const savedFeedTokensHref = $derived(
    `/settings/tokens?stream=saved&format=${savedFeedFormat}`,
  );

  async function copySavedFeedUrl(): Promise<void> {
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
      activePage === 1 && !activeInitialHasMore && activeTotalPages <= 1;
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
    const isFullSinglePage =
      currentPage === 1 && !currentHasMore && currentTotalPages <= 1;
    const serverArticleIds = new Set(serverArticles.map((item) => item.id));
    const hasFullSavedIdList =
      currentPage === 1 && Array.isArray(currentSavedArticleIds);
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
          includeRetainedSaved: currentPage === 1,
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
          if (currentPage === 1) {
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
          } else if (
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
    subtitle={`${savedCount} saved ${savedCount === 1 ? 'article' : 'articles'}`}
  >
    {#snippet actions()}
      <select
        id="saved-feed-format"
        aria-label="Saved feed format"
        bind:value={savedFeedFormat}
        class="select glass-input h-9 !w-auto pr-8 pl-2.5 py-0 text-xs"
      >
        <option value="rss">RSS 2.0</option>
        <option value="atom">Atom 1.0</option>
        <option value="json">JSON Feed</option>
      </select>
      <button
        type="button"
        data-copy-saved-feed
        class="btn preset-tonal h-9 px-3 text-xs"
        onclick={() => void copySavedFeedUrl()}
      >
        {copiedSavedFeed ? 'Copied feed URL' : 'Copy feed URL'}
      </button>
      <a href={savedFeedTokensHref} class="btn preset-tonal h-9 px-3 text-xs">
        Tokens &amp; feeds
      </a>
    {/snippet}
  </StreamHeader>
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
    emptyTitle="No saved articles"
    emptyMessage="Save an article to read it later."
    emptyCtaHref={null}
  />
</div>
