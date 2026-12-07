<script lang="ts">
  import { getContext, onDestroy, onMount, tick, untrack } from 'svelte';
  import { SvelteSet, SvelteURLSearchParams } from 'svelte/reactivity';
  import { beforeNavigate, goto, invalidate } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import PaginationControl from '#lib/components/PaginationControl.svelte';
  import {
    buildSignInHref,
    clearSessionExpired,
    isSessionExpired,
    markSessionExpired,
    redirectToLoginOnUnauthorized,
    subscribeSessionAuth,
  } from '#lib/client/auth.ts';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import {
    extractMutationWatermarkMetadata,
    getStoredStateAnchorHeader,
    hasMutationWatermarkPayload,
    recordMutationWatermarkAndRefreshIfRolledBack,
  } from '#lib/client/watermark-sync.ts';
  import LoadingState from '#lib/components/LoadingState.svelte';
  import {
    buildRecoveryUrlSearch,
    compareRecoveryOrder,
    describeRecoveryEmptyState,
    effectiveHideReason,
    EMPTY_COUNTS,
    mapCachedToRecoveryArticle,
    matchesActiveReason,
    matchesOfflineRecoveryQuery,
    parseRecoveryUrlFilters,
    projectOfflineRecovery,
    REASON_OPTIONS,
    toOfflineCacheArticle,
    type HideReason,
    type RecoveryArticle,
    type RecoveryFeedOption,
    type RecoveryReasonCounts,
    type RecoveryReasonFilter,
  } from '#lib/client/recovery.ts';
  import {
    createFocusGuard,
    findElementById,
    focusElement,
    guardAriaDisabledClick,
    isAriaDisabled,
    restorePaginationFocus,
    type FocusGuard,
  } from '#lib/utils/focus.ts';
  import {
    applyMutationsToCachedArticles,
    cacheArticles,
    enqueueOfflineMutations,
    getCachedArticles,
    reconcileArticlesWithOfflineState,
    type OfflineArticle,
  } from '#lib/offline/index.ts';
  import type { SearchFeedMetadata } from '#lib/search-query.ts';
  import {
    buildReaderArticleHref,
    canSkipServerNeighbors,
    normalizeReaderQueue,
    READER_QUEUE_STORAGE_KEY,
    readDismissedQueueIds,
    serializeReaderQueue,
    validateStreamOrigin,
    type ReaderQueue,
  } from '#lib/reader-queue.ts';

  const MAX_BATCH_RESTORE = 500;
  const PAGE_LIMIT = 50;
  const MAX_SNAPSHOT_ITEMS = 250;
  const RECOVERY_SNAPSHOT_KEY_PREFIX = 'feed-me-maybe:recovery-snapshot:';

  type RecoverySessionSnapshot = {
    scope: string;
    awaitingReaderReturn?: boolean;
    articles: RecoveryArticle[];
    nextCursor: string | null;
    reasonCounts: RecoveryReasonCounts;
    feeds: RecoveryFeedOption[];
    scrollTop: number;
  };

  let articles = $state<RecoveryArticle[]>([]);
  let reasonCounts = $state<RecoveryReasonCounts>({ ...EMPTY_COUNTS });
  let feeds = $state<RecoveryFeedOption[]>([]);
  let selectedReason = $state<RecoveryReasonFilter>('actionable');
  let selectedKind = $state<'hidden' | null>(null);
  let selectedFeedId = $state('');
  let searchInput = $state('');
  let appliedQuery = $state('');
  let selectedIds = new SvelteSet<string>();

  let loading = $state(true);
  let loadingMore = $state(false);
  let errorMessage = $state('');
  let loadMoreError = $state('');
  let statusAnnouncement = $state('');
  let restoring = $state<Record<string, boolean>>({});
  let batchRestoring = $state(false);
  let heading = $state<HTMLHeadingElement>();
  let searchInputEl = $state<HTMLInputElement | null>(null);
  let selectAllInputEl = $state<HTMLInputElement | null>(null);
  let batchRestoreButtonEl = $state<HTMLButtonElement | null>(null);
  let loadMoreButtonEl = $state<HTMLButtonElement | null>(null);
  let nextCursor = $state<string | null>(null);
  let boundedNextCursor = $state<string | null>(null);
  let offlineFallback = $state(false);
  let recoveryUnauthorized = $state(false);
  const recoverySignInHref = $derived(
    buildSignInHref(
      pageStore.url.pathname,
      pageStore.url.search,
      pageStore.url.hash,
    ),
  );

  let lastAppliedUrlSearch: string | null = null;
  let requestSequence = 0;
  let activeController: AbortController | null = null;
  let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let scrollContainerEl: HTMLElement | null = null;
  let lastKnownScrollTop = 0;
  let restoringRecoveryScroll = false;
  let scrollSnapshotTimer: ReturnType<typeof setTimeout> | null = null;

  const openCachedArticle = getContext<
    | ((
        article: OfflineArticle,
        options?: { origin?: string | null },
      ) => Promise<void>)
    | undefined
  >('openCachedArticle');

  const selectableArticles = $derived(articles.slice(0, MAX_BATCH_RESTORE));
  const selectedCount = $derived(selectedIds.size);
  const allSelectableSelected = $derived(
    selectableArticles.length > 0 &&
      selectableArticles.every((article) => selectedIds.has(article.id)),
  );
  const partiallySelected = $derived(
    selectedCount > 0 && !allSelectableSelected,
  );
  const allSelectedRestoring = $derived(
    selectedCount > 0 &&
      articles
        .filter((article) => selectedIds.has(article.id))
        .every((article) => Boolean(restoring[article.id])),
  );
  const isBatchRestoreInactive = $derived(
    selectedCount === 0 || batchRestoring || allSelectedRestoring,
  );

  function offlineScope(): string {
    return String(pageStore.data.userId || 'admin');
  }

  function buildRecoveryOrigin(opts: {
    reason: RecoveryReasonFilter;
    kind?: 'hidden' | null;
    feedId: string;
    query: string;
  }): string {
    const params = new SvelteURLSearchParams();
    if (opts.kind === 'hidden') {
      params.set('kind', 'hidden');
    } else if (opts.reason !== 'actionable') {
      params.set('reason', opts.reason);
    }
    if (opts.feedId) {
      params.set('feedId', opts.feedId);
    }
    if (opts.query.trim()) {
      params.set('q', opts.query.trim());
    }
    const qs = params.toString();
    return `/recovery${qs ? `?${qs}` : ''}`;
  }

  function layoutFeedMetadata(): SearchFeedMetadata[] {
    return Array.isArray(pageStore.data.feeds)
      ? (pageStore.data.feeds as SearchFeedMetadata[])
      : [];
  }

  const canonicalRecoveryOrigin = $derived(
    buildRecoveryOrigin({
      reason: selectedReason,
      kind: selectedKind,
      feedId: selectedFeedId,
      query: appliedQuery,
    }),
  );

  const recoverySource = $derived(
    validateStreamOrigin(`${pageStore.url.pathname}${pageStore.url.search}`) ??
      canonicalRecoveryOrigin,
  );

  function recoverySnapshotKey(origin: string): string {
    return `${RECOVERY_SNAPSHOT_KEY_PREFIX}${origin}`;
  }

  function writeRecoverySnapshot(
    explicitScrollTop?: number,
    awaitingReaderReturn = false,
  ): void {
    if (
      typeof window === 'undefined' ||
      loading ||
      offlineFallback ||
      errorMessage
    ) {
      return;
    }
    const origin = canonicalRecoveryOrigin;
    const scrollTop =
      explicitScrollTop !== undefined
        ? Math.max(0, Math.round(explicitScrollTop))
        : lastKnownScrollTop;
    const boundedArticles = articles.slice(0, MAX_SNAPSHOT_ITEMS);
    const cursorForSnapshot =
      articles.length <= MAX_SNAPSHOT_ITEMS ? nextCursor : boundedNextCursor;
    const snapshot: RecoverySessionSnapshot = {
      scope: offlineScope(),
      awaitingReaderReturn,
      articles: boundedArticles,
      nextCursor: cursorForSnapshot,
      reasonCounts: { ...reasonCounts },
      feeds: [...feeds],
      scrollTop,
    };
    try {
      sessionStorage.setItem(
        recoverySnapshotKey(origin),
        JSON.stringify(snapshot),
      );
      if (recoverySource !== origin) {
        sessionStorage.setItem(
          recoverySnapshotKey(recoverySource),
          JSON.stringify(snapshot),
        );
      }
    } catch {
      // Session snapshot is an enhancement; ignore quota failures.
    }
  }

  function readRecoverySnapshot(
    origin: string,
  ): RecoverySessionSnapshot | null {
    if (typeof window === 'undefined') return null;
    try {
      const raw = sessionStorage.getItem(recoverySnapshotKey(origin));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<RecoverySessionSnapshot> | null;
      if (!parsed || !Array.isArray(parsed.articles)) return null;
      if (typeof parsed.scope === 'string' && parsed.scope !== offlineScope()) {
        return null;
      }
      const rc: Partial<RecoveryReasonCounts> = parsed.reasonCounts ?? {};
      return {
        scope: typeof parsed.scope === 'string' ? parsed.scope : offlineScope(),
        awaitingReaderReturn: parsed.awaitingReaderReturn === true,
        articles: parsed.articles.slice(0, MAX_SNAPSHOT_ITEMS),
        nextCursor:
          typeof parsed.nextCursor === 'string' && parsed.nextCursor.trim()
            ? parsed.nextCursor
            : null,
        reasonCounts: {
          actionable: Number(rc.actionable || 0),
          all: Number(rc.all || 0),
          preference_model: Number(rc.preference_model || 0),
          manual_hide: Number(rc.manual_hide || 0),
          rejected: Number(rc.rejected || 0),
          hide_on_open: Number(rc.hide_on_open || 0),
        },
        feeds: Array.isArray(parsed.feeds) ? parsed.feeds : [],
        scrollTop: Math.max(0, Math.round(Number(parsed.scrollTop ?? 0) || 0)),
      };
    } catch {
      return null;
    }
  }

  function clearRecoverySnapshot(origin: string): void {
    if (typeof window === 'undefined') return;
    try {
      sessionStorage.removeItem(recoverySnapshotKey(origin));
    } catch {
      // Ignore storage errors.
    }
  }

  function flushRecoverySnapshot(awaitingReaderReturn = false): void {
    if (scrollSnapshotTimer) {
      clearTimeout(scrollSnapshotTimer);
      scrollSnapshotTimer = null;
    }
    if (loading || offlineFallback) return;
    const domScroll = scrollContainerEl
      ? Math.max(0, Math.round(scrollContainerEl.scrollTop))
      : lastKnownScrollTop;
    lastKnownScrollTop = domScroll;
    writeRecoverySnapshot(domScroll, awaitingReaderReturn);
  }

  async function restoreRecoveryScrollPosition(
    targetTop: number,
  ): Promise<void> {
    restoringRecoveryScroll = true;
    lastKnownScrollTop = Math.max(0, Math.round(targetTop));
    await tick();
    const container =
      scrollContainerEl ??
      document.querySelector<HTMLElement>('#main-content, main');
    scrollContainerEl = container;
    if (container) {
      container.scrollTop = lastKnownScrollTop;
    }
    restoringRecoveryScroll = false;
  }

  function recoveryArticleHref(
    articleId: string,
    options: { queued?: boolean } = {},
  ): string {
    return buildReaderArticleHref(articleId, {
      from: recoverySource,
      queued: options.queued,
    });
  }

  function writeRecoveryReaderQueue(): ReaderQueue | null {
    try {
      const queue = normalizeReaderQueue({
        ids: articles.map((item) => item.id),
        source: recoverySource,
        scope: offlineScope(),
        pagination:
          !offlineFallback && nextCursor
            ? {
                kind: 'recovery',
                nextCursor,
                limit: PAGE_LIMIT,
                feedId: selectedFeedId || null,
                ...(selectedKind === 'hidden'
                  ? { kindFilter: 'hidden' as const }
                  : { reason: selectedReason }),
                query: appliedQuery.trim(),
              }
            : null,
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

  function reasonBadge(reason: HideReason): {
    label: string;
    classes: string;
  } {
    switch (reason) {
      case 'preference_model':
        return {
          label: 'Auto-hidden',
          classes:
            'border border-warning-400/35 bg-warning-500/15 text-warning-200',
        };
      case 'manual_hide':
        return {
          label: 'Manual',
          classes:
            'border border-secondary-400/35 bg-secondary-500/15 text-secondary-200',
        };
      case 'rejected':
        return {
          label: 'Rejected',
          classes: 'border border-error-400/35 bg-error-500/15 text-error-200',
        };
      case 'hide_on_open':
        return {
          label: 'Hidden on open',
          classes: 'border border-white/15 bg-white/5 text-surface-200',
        };
    }
  }

  function reasonFilterLabel(reason: RecoveryReasonFilter): string {
    return (
      REASON_OPTIONS.find((item) => item.value === reason)?.label || 'Recovery'
    );
  }

  function buildLoadedAnnouncement(count: number, cached = false): string {
    const label = reasonFilterLabel(selectedReason).toLowerCase();
    const parts: string[] = [];
    if (selectedFeedId) {
      const feedName =
        feeds.find((feed) => feed.id === selectedFeedId)?.title ||
        'selected feed';
      parts.push(`in ${feedName}`);
    }
    if (appliedQuery.trim()) {
      parts.push(`matching "${appliedQuery.trim()}"`);
    }
    const suffix = parts.length ? ` ${parts.join(' ')}` : '';
    const prefix = cached ? 'Showing ' : '';
    const cachedWord = cached ? 'cached ' : '';
    const noun = count === 1 ? 'article' : 'articles';
    if (count === 0) {
      return `0 ${cachedWord}${label} recovery articles${suffix}.`;
    }
    return `${prefix}${count} ${cachedWord}${label} recovery ${noun}${suffix} loaded.`;
  }

  function parseUrlFiltersWithKind(
    searchParams: Pick<URLSearchParams, 'get'>,
  ): {
    reason: RecoveryReasonFilter;
    kind: 'hidden' | null;
    feedId: string;
    searchInput: string;
    appliedQuery: string;
  } {
    const parsed = parseRecoveryUrlFilters(searchParams);
    const rawReason = searchParams.get('reason')?.trim().toLowerCase();
    const rawKind = searchParams.get('kind')?.trim().toLowerCase();
    const hasValidReason = Boolean(
      rawReason && REASON_OPTIONS.some((option) => option.value === rawReason),
    );
    if (!hasValidReason) {
      if (rawKind === 'hidden') {
        return { ...parsed, kind: 'hidden', reason: 'all' };
      }
      if (rawKind === 'rejected') {
        return { ...parsed, kind: null, reason: 'rejected' };
      }
      if (rawKind === 'all') {
        return { ...parsed, kind: null, reason: 'all' };
      }
    }
    return { ...parsed, kind: null };
  }

  async function syncUrlFilters() {
    const nextSearch =
      selectedKind === 'hidden'
        ? (() => {
            const params = new SvelteURLSearchParams();
            params.set('kind', 'hidden');
            if (selectedFeedId) {
              params.set('feedId', selectedFeedId);
            }
            if (appliedQuery.trim()) {
              params.set('q', appliedQuery.trim());
            }
            const qs = params.toString();
            return qs ? `?${qs}` : '';
          })()
        : buildRecoveryUrlSearch({
            reason: selectedReason,
            feedId: selectedFeedId,
            appliedQuery,
          });
    const target = `/recovery${nextSearch}`;
    const current = `${pageStore.url.pathname}${pageStore.url.search}`;
    lastAppliedUrlSearch = nextSearch;
    if (target !== current) {
      try {
        await goto(target, {
          replace: true,
          reset: false,
        });
      } catch {
        lastAppliedUrlSearch = pageStore.url.search;
      }
    }
  }

  async function loadCachedRecoveryFallback(): Promise<boolean> {
    try {
      const cached = await getCachedArticles(offlineScope());
      const projected = projectOfflineRecovery(
        cached,
        {
          reason: selectedKind === 'hidden' ? 'all' : selectedReason,
          feedId: selectedFeedId,
          appliedQuery,
        },
        feeds,
        layoutFeedMetadata(),
      );
      feeds = projected.feeds;
      reasonCounts = projected.reasonCounts;
      articles =
        selectedKind === 'hidden'
          ? projected.articles.filter((item) => item.hidden)
          : projected.articles;
      nextCursor = null;
      offlineFallback = true;
      loadMoreError = '';
      errorMessage = projected.errorMessage || '';
      statusAnnouncement = projected.errorMessage
        ? projected.errorMessage
        : buildLoadedAnnouncement(articles.length, true);
      return true;
    } catch {
      return false;
    }
  }

  async function responseErrorMessage(
    response: Response,
    fallback: string,
  ): Promise<string> {
    try {
      const payload = (await response.json()) as { error?: unknown };
      if (typeof payload.error === 'string' && payload.error.trim()) {
        return payload.error;
      }
    } catch {
      // Ignore non-JSON error responses.
    }
    return fallback;
  }

  async function loadRecovery(
    options: {
      append?: boolean;
      silent?: boolean;
      trigger?: HTMLElement | null;
    } = {},
  ) {
    const { append = false, silent = false, trigger } = options;
    if (append && (!nextCursor || loadingMore || batchRestoring)) return;
    const paginationGuard =
      append && !silent ? createFocusGuard(trigger ?? loadMoreButtonEl) : null;
    const sequence = ++requestSequence;
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;

    if (append) {
      loadingMore = true;
      loadMoreError = '';
    } else {
      loadingMore = false;
      loadMoreError = '';
      errorMessage = '';
      if (!silent) {
        loading = true;
        statusAnnouncement = `Loading ${reasonFilterLabel(selectedReason).toLowerCase()} recovery articles.`;
      }
    }

    try {
      if (
        (navigator.onLine === false ||
          Boolean(
            (pageStore.data as { offlineFallback?: boolean } | null | undefined)
              ?.offlineFallback,
          )) &&
        !append
      ) {
        if (await loadCachedRecoveryFallback()) return;
      }
      const params = new SvelteURLSearchParams({
        limit: String(PAGE_LIMIT),
      });
      if (selectedKind === 'hidden') {
        params.set('kind', 'hidden');
      } else {
        params.set('reason', selectedReason);
      }
      if (selectedFeedId) params.set('feedId', selectedFeedId);
      if (appliedQuery.trim()) params.set('q', appliedQuery.trim());
      if (append) {
        if (nextCursor) params.set('cursor', nextCursor);
        params.set('includeCounts', '0');
      }

      const response = await fetch(`/api/article-state/recovery?${params}`, {
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(12_000),
        ]),
      });
      if (response.status === 401) {
        markSessionExpired();
        recoveryUnauthorized = true;
        const authError = new Error(
          append
            ? 'Session expired — sign in to load more recovery articles.'
            : 'Session expired — sign in to view recovery articles.',
        );
        (authError as Error & { isHttpError?: boolean }).isHttpError = true;
        throw authError;
      }
      if (!response.ok) {
        const message = await responseErrorMessage(
          response,
          append
            ? 'Could not load more recovery articles.'
            : 'Recovery is unavailable right now.',
        );
        const httpError = new Error(message);
        (httpError as Error & { isHttpError?: boolean }).isHttpError = true;
        throw httpError;
      }
      clearSessionExpired();
      recoveryUnauthorized = false;

      const payload = (await response.json()) as {
        articles?: RecoveryArticle[];
        nextCursor?: string | null;
        reasonCounts?: Partial<RecoveryReasonCounts>;
        feeds?: RecoveryFeedOption[];
      };
      if (sequence !== requestSequence) return;

      offlineFallback = false;
      const incoming = payload.articles || [];
      const incomingCursor = payload.nextCursor ?? null;
      if (incoming.length > 0) {
        const knownFeeds = [
          ...(Array.isArray(payload.feeds) ? payload.feeds : feeds),
          ...layoutFeedMetadata(),
        ];
        void cacheArticles(
          offlineScope(),
          incoming.map((item) => toOfflineCacheArticle(item, knownFeeds)),
        ).catch(() => undefined);
      }
      let firstNewItemId: string | null = null;
      if (append) {
        const existingIds = new SvelteSet(articles.map((item) => item.id));
        const deduped = incoming.filter((item) => !existingIds.has(item.id));
        firstNewItemId = deduped[0]?.id ?? null;
        const merged = [...articles, ...deduped];
        if (merged.length <= MAX_SNAPSHOT_ITEMS) {
          boundedNextCursor = incomingCursor;
        }
        articles = merged;
      } else {
        articles = incoming;
        boundedNextCursor = incomingCursor;
      }
      nextCursor = incomingCursor;
      if (append) {
        writeRecoveryReaderQueue();
      }
      if (!append && payload.reasonCounts) {
        reasonCounts = {
          actionable: Number(payload.reasonCounts.actionable || 0),
          all: Number(payload.reasonCounts.all || 0),
          preference_model: Number(payload.reasonCounts.preference_model || 0),
          manual_hide: Number(payload.reasonCounts.manual_hide || 0),
          rejected: Number(payload.reasonCounts.rejected || 0),
          hide_on_open: Number(payload.reasonCounts.hide_on_open || 0),
        };
      }
      if (!append && Array.isArray(payload.feeds)) {
        feeds = payload.feeds;
      }
      writeRecoverySnapshot(append ? undefined : 0);
      if (!silent) {
        statusAnnouncement = buildLoadedAnnouncement(articles.length, false);
      }
      if (append && paginationGuard) {
        loadingMore = false;
        await tick();
        restorePaginationFocus({
          guard: paginationGuard,
          firstNewItemId,
          lastItemId: articles[articles.length - 1]?.id ?? null,
          resolveItemAnchor: (id) => findElementById(`recovery-title-${id}`),
          paginationButton: () => loadMoreButtonEl,
          fallbackTarget: () => searchInputEl ?? heading,
        });
      }
    } catch (error) {
      if (controller.signal.aborted || sequence !== requestSequence) return;
      const isHttpError = Boolean(
        error &&
        typeof error === 'object' &&
        'isHttpError' in error &&
        (error as { isHttpError?: boolean }).isHttpError,
      );
      if (!append && !isHttpError && (await loadCachedRecoveryFallback())) {
        return;
      }
      if (!append) {
        articles = [];
      }
      const message =
        error instanceof Error ? error.message : 'Recovery failed.';
      if (append) {
        loadMoreError = message;
        if (!silent) {
          statusAnnouncement = '';
        }
        loadingMore = false;
        if (paginationGuard) {
          await tick();
          restorePaginationFocus({
            guard: paginationGuard,
            failed: true,
            lastItemId: articles[articles.length - 1]?.id ?? null,
            resolveItemAnchor: (id) => findElementById(`recovery-title-${id}`),
            paginationButton: () => loadMoreButtonEl,
            fallbackTarget: () => searchInputEl ?? heading,
          });
        }
      } else {
        errorMessage = message;
        statusAnnouncement = errorMessage;
      }
    } finally {
      if (sequence === requestSequence) {
        loading = false;
        loadingMore = false;
      }
    }
  }

  function resetPaginationAndSelection(
    options: { clearSnapshot?: boolean; previousOrigin?: string } = {},
  ) {
    nextCursor = null;
    boundedNextCursor = null;
    loadMoreError = '';
    selectedIds.clear();
    lastKnownScrollTop = 0;
    if (scrollContainerEl) {
      scrollContainerEl.scrollTop = 0;
    }
    if (options.clearSnapshot) {
      if (options.previousOrigin) {
        clearRecoverySnapshot(options.previousOrigin);
      }
      clearRecoverySnapshot(canonicalRecoveryOrigin);
      clearRecoverySnapshot(recoverySource);
    }
  }

  function handleReasonChange(
    nextReason: RecoveryReasonFilter,
    emptyStateTrigger?: HTMLElement | null,
  ) {
    if (
      selectedKind === null &&
      selectedReason === nextReason &&
      !loading &&
      !errorMessage &&
      !loadMoreError
    ) {
      return;
    }
    const focusGuard = emptyStateTrigger
      ? createFocusGuard(emptyStateTrigger)
      : null;
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    const previousOrigin = canonicalRecoveryOrigin;
    appliedQuery = searchInput.trim();
    selectedKind = null;
    selectedReason = nextReason;
    resetPaginationAndSelection({ clearSnapshot: true, previousOrigin });
    void syncUrlFilters();
    const reloadPromise = loadRecovery();
    if (focusGuard) {
      void (async () => {
        await tick();
        focusGuard.focusInterim(() => searchInputEl ?? heading);
        await reloadPromise;
        await tick();
        focusGuard.restore([() => searchInputEl, () => heading]);
      })();
    }
  }

  function handleFeedChange(nextFeedId: string) {
    if (
      selectedFeedId === nextFeedId &&
      !loading &&
      !errorMessage &&
      !loadMoreError
    ) {
      return;
    }
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    const previousOrigin = canonicalRecoveryOrigin;
    appliedQuery = searchInput.trim();
    selectedFeedId = nextFeedId;
    resetPaginationAndSelection({ clearSnapshot: true, previousOrigin });
    void syncUrlFilters();
    void loadRecovery();
  }

  function applySearchNow(nextRawQuery: string) {
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    const trimmed = nextRawQuery.trim();
    if (trimmed === appliedQuery && !errorMessage && !loadMoreError) return;
    const previousOrigin = canonicalRecoveryOrigin;
    appliedQuery = trimmed;
    resetPaginationAndSelection({ clearSnapshot: true, previousOrigin });
    void syncUrlFilters();
    void loadRecovery();
  }

  function handleSearchInput(value: string) {
    searchInput = value;
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
    }
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null;
      applySearchNow(searchInput);
    }, 250);
  }

  async function clearSearch(trigger?: HTMLElement | null) {
    const focusGuard = trigger ? createFocusGuard(trigger) : null;
    searchInput = '';
    applySearchNow('');
    await tick();
    if (focusGuard ? focusGuard.shouldRestore() : true) {
      focusElement(() => searchInputEl ?? findElementById('recovery-search'));
    }
  }

  async function resetAllFilters(trigger?: HTMLElement | null) {
    const focusGuard = trigger ? createFocusGuard(trigger) : null;
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    const previousOrigin = canonicalRecoveryOrigin;
    selectedKind = null;
    selectedReason = 'actionable';
    selectedFeedId = '';
    searchInput = '';
    appliedQuery = '';
    resetPaginationAndSelection({ clearSnapshot: true, previousOrigin });
    void syncUrlFilters();
    const reloadPromise = loadRecovery();
    if (focusGuard) {
      await tick();
      focusGuard.focusInterim(() => searchInputEl ?? heading);
      await reloadPromise;
      await tick();
      focusGuard.restore([() => searchInputEl, () => heading]);
    }
  }

  function toggleRowSelection(articleId: string) {
    if (selectedIds.has(articleId)) {
      selectedIds.delete(articleId);
      return;
    }
    if (selectedIds.size >= MAX_BATCH_RESTORE) {
      addToast(
        `Select up to ${MAX_BATCH_RESTORE} articles per restore`,
        'info',
      );
      return;
    }
    selectedIds.add(articleId);
  }

  function toggleSelectAllLoaded() {
    if (allSelectableSelected) {
      selectedIds.clear();
      statusAnnouncement = 'Cleared selection.';
      return;
    }
    selectedIds.clear();
    for (const article of selectableArticles) {
      selectedIds.add(article.id);
    }
    statusAnnouncement = `Selected ${selectedIds.size} ${selectedIds.size === 1 ? 'article' : 'articles'}.`;
  }

  async function clearSelection(trigger?: HTMLElement | null) {
    if (batchRestoring || isAriaDisabled(trigger)) return;
    const focusGuard = createFocusGuard(trigger);
    selectedIds.clear();
    statusAnnouncement = 'Cleared selection.';
    await tick();
    focusGuard.restore([
      () => selectAllInputEl ?? findElementById('select-all-recovery'),
      () => searchInputEl ?? findElementById('recovery-search'),
    ]);
  }

  function adjustLocalCounts(
    items: RecoveryArticle[],
    direction: -1 | 1,
  ): void {
    const nextCounts = { ...reasonCounts };
    const feedDeltas: Record<string, number> = Object.create(null);

    for (const item of items) {
      const reason = effectiveHideReason(item);
      nextCounts[reason] = Math.max(0, nextCounts[reason] + direction);
      nextCounts.all = Math.max(0, nextCounts.all + direction);
      if (reason !== 'hide_on_open') {
        nextCounts.actionable = Math.max(0, nextCounts.actionable + direction);
      }
      if (item.feedId) {
        feedDeltas[item.feedId] = (feedDeltas[item.feedId] || 0) + direction;
      }
    }
    reasonCounts = nextCounts;

    if (Object.keys(feedDeltas).length > 0) {
      feeds = feeds.map((feed) =>
        feedDeltas[feed.id]
          ? { ...feed, count: Math.max(0, feed.count + feedDeltas[feed.id]) }
          : feed,
      );
    }
  }

  async function openRecoveryArticle(
    event: MouseEvent,
    article: RecoveryArticle,
  ) {
    const isModifiedClick =
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey;
    flushRecoverySnapshot(!isModifiedClick);
    const writtenQueue = writeRecoveryReaderQueue();
    if (isModifiedClick) {
      return;
    }
    if ((offlineFallback || navigator.onLine === false) && openCachedArticle) {
      event.preventDefault();
      const cached =
        article.cached ??
        (await getCachedArticles(offlineScope())
          .then((list) => list.find((item) => item.id === article.id))
          .catch(() => undefined));
      await openCachedArticle(
        cached ?? {
          id: article.id,
          title: article.title,
          url: article.url,
          feed_id: article.feedId,
          feed_title: article.feedTitle,
          read: article.read,
          saved: article.saved,
          hidden: article.hidden,
          rejected: article.rejected,
          thumbs_up: article.thumbsUp,
          thumbs_down: article.thumbsDown,
          hide_reason: effectiveHideReason(article),
          state_changed_at: article.stateChangedAt,
        },
        { origin: recoverySource },
      );
      return;
    }
    event.preventDefault();
    await goto(
      recoveryArticleHref(article.id, {
        queued: canSkipServerNeighbors(writtenQueue, article.id),
      }),
    );
  }

  async function removeArticlesAndRefocus(
    removedArticles: RecoveryArticle[],
    focusGuard: FocusGuard,
    options?: { skipAutoAppend?: boolean },
  ) {
    if (removedArticles.length === 0) return;
    const removedSet = new SvelteSet(removedArticles.map((item) => item.id));
    const firstIndex = articles.findIndex((item) => removedSet.has(item.id));
    const actuallyPresent = articles.filter((item) => removedSet.has(item.id));

    for (const id of removedSet) {
      selectedIds.delete(id);
    }
    articles = articles.filter((item) => !removedSet.has(item.id));
    if (actuallyPresent.length > 0) {
      adjustLocalCounts(actuallyPresent, -1);
    }
    if (articles.length <= MAX_SNAPSHOT_ITEMS) {
      boundedNextCursor = nextCursor;
    }
    writeRecoverySnapshot();

    if (
      articles.length === 0 &&
      nextCursor &&
      !offlineFallback &&
      !options?.skipAutoAppend &&
      !recoveryUnauthorized &&
      !isSessionExpired()
    ) {
      if (navigator.onLine === false) {
        loadMoreError = 'You appear to be offline. Load more when reconnected.';
      } else {
        await loadRecovery({ append: true, silent: true });
      }
    }

    await tick();
    const neighborIndex = Math.max(
      0,
      Math.min(firstIndex >= 0 ? firstIndex : 0, articles.length - 1),
    );
    const neighbor = articles[neighborIndex];
    focusGuard.restore([
      neighbor ? () => findElementById(`restore-${neighbor.id}`) : null,
      () => loadMoreButtonEl,
      () => heading,
      () => searchInputEl ?? findElementById('recovery-search'),
    ]);
  }

  async function undoRestoreOperation(
    operationId: string,
    snapshotArticles: RecoveryArticle[],
    restoreFilters: {
      kind: 'hidden' | null;
      reason: RecoveryReasonFilter;
      feedId: string;
      query: string;
    },
  ) {
    try {
      const scope = offlineScope();
      const anchorHeaders = await getStoredStateAnchorHeader(scope);
      const undoRes = await fetchWithCsrf('/api/article-state/undo', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...anchorHeaders,
        },
        body: JSON.stringify({ operationId }),
      });
      if (undoRes.status === 401) {
        await redirectToLoginOnUnauthorized();
        return;
      }
      if (!undoRes.ok) {
        const errPayload = (await undoRes
          .clone()
          .json()
          .catch(() => null)) as Record<string, unknown> | null;
        if (hasMutationWatermarkPayload(errPayload)) {
          await recordMutationWatermarkAndRefreshIfRolledBack(
            scope,
            typeof errPayload?.previousServerStateAt === 'number'
              ? errPayload.previousServerStateAt
              : undefined,
            typeof errPayload?.serverStateAt === 'number'
              ? errPayload.serverStateAt
              : undefined,
            extractMutationWatermarkMetadata(errPayload),
          );
        }
        throw new Error('Could not undo this restore.');
      }
      const outcome = (await undoRes.json()) as {
        restoredArticleIds?: string[];
        conflicts?: string[];
        previousServerStateAt?: number;
        serverStateAt?: number;
        previousServerRevision?: number;
        serverRevision?: number;
        stateLineageId?: string | null;
        previousStateHistoryAnchor?: string | null;
        stateHistoryAnchor?: string | null;
        stateAnchorPresent?: boolean;
      };
      if (
        hasMutationWatermarkPayload(
          outcome as unknown as Record<string, unknown>,
        )
      ) {
        await recordMutationWatermarkAndRefreshIfRolledBack(
          scope,
          outcome.previousServerStateAt,
          outcome.serverStateAt,
          extractMutationWatermarkMetadata(
            outcome as unknown as Record<string, unknown>,
          ),
        );
      }
      const revertedIds = new SvelteSet(outcome.restoredArticleIds || []);
      if (revertedIds.size === 0) {
        addToast(
          outcome.conflicts?.length
            ? 'Article state changed since this restore'
            : 'Restore was already undone',
          'warning',
        );
        return;
      }

      const revertedItems = snapshotArticles.filter((item) =>
        revertedIds.has(item.id),
      );
      if (revertedItems.length > 0) {
        const knownFeeds = [...feeds, ...layoutFeedMetadata()];
        await cacheArticles(
          offlineScope(),
          revertedItems.map((item) => toOfflineCacheArticle(item, knownFeeds)),
        ).catch(() => undefined);
      }

      const filtersChanged =
        selectedKind !== restoreFilters.kind ||
        selectedReason !== restoreFilters.reason ||
        selectedFeedId !== restoreFilters.feedId ||
        appliedQuery.trim() !== restoreFilters.query;
      if (filtersChanged) {
        selectedIds.clear();
        await loadRecovery({ silent: true });
      } else {
        const existingIds = new SvelteSet(articles.map((item) => item.id));
        const merged = [
          ...articles,
          ...revertedItems.filter((item) => !existingIds.has(item.id)),
        ].sort(compareRecoveryOrder);
        articles = merged;
        adjustLocalCounts(revertedItems, 1);
        writeRecoverySnapshot();

        if (!nextCursor && merged.length <= PAGE_LIMIT) {
          void loadRecovery({ silent: true });
        }
      }

      void invalidate('app:reader-counts');

      const count = revertedIds.size;
      statusAnnouncement =
        count === 1
          ? 'Restore undone.'
          : `Undid restore for ${count} articles.`;
      if (outcome.conflicts?.length) {
        addToast(
          `Undid ${count} ${count === 1 ? 'restore' : 'restores'} (${outcome.conflicts.length} changed meanwhile)`,
          'warning',
        );
      } else {
        addToast(
          count === 1
            ? 'Restore undone'
            : `Undid restore for ${count} articles`,
          'success',
        );
      }
    } catch {
      addToast('Could not undo this restore', 'error');
    }
  }

  async function performRestore(
    targetArticles: RecoveryArticle[],
    trigger: HTMLButtonElement | null,
    isBatch: boolean,
  ) {
    if (batchRestoring || isAriaDisabled(trigger)) return;
    const pendingArticles = targetArticles
      .filter((item) => !restoring[item.id])
      .slice(0, MAX_BATCH_RESTORE);
    if (pendingArticles.length === 0) return;

    const targetIds = pendingArticles.map((item) => item.id);
    const restoreFilters = {
      kind: selectedKind,
      reason: selectedReason,
      feedId: selectedFeedId,
      query: appliedQuery.trim(),
    };
    const focusGuard = createFocusGuard(
      trigger ?? (isBatch ? batchRestoreButtonEl : undefined),
    );

    if (isBatch) {
      batchRestoring = true;
    }
    const nextRestoring = { ...restoring };
    for (const id of targetIds) {
      nextRestoring[id] = true;
    }
    restoring = nextRestoring;

    const clearPending = () => {
      if (isBatch) {
        batchRestoring = false;
      }
      const cleaned = { ...restoring };
      for (const id of targetIds) {
        delete cleaned[id];
      }
      restoring = cleaned;
    };

    const queueOfflineRestore = async () => {
      const scope = offlineScope();
      await enqueueOfflineMutations(
        scope,
        targetIds.map((articleId) => ({
          articleId,
          type: 'restore' as const,
        })),
      );
      clearPending();
      await removeArticlesAndRefocus(pendingArticles, focusGuard);
      statusAnnouncement =
        targetIds.length === 1
          ? 'Queued 1 article restore for sync.'
          : `Queued ${targetIds.length} article restores for sync.`;
      addToast(
        targetIds.length === 1
          ? 'Restore queued — will sync when you’re online'
          : `${targetIds.length} restores queued — will sync when you’re online`,
        'info',
      );
    };

    try {
      if (navigator.onLine === false || offlineFallback) {
        await queueOfflineRestore();
        return;
      }

      const scope = offlineScope();
      const anchorHeaders = await getStoredStateAnchorHeader(scope);
      const response = await fetchWithCsrf('/api/article-state', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...anchorHeaders,
        },
        body: JSON.stringify({
          articleIds: targetIds,
          action: 'restore',
        }),
      });
      if (response.status === 401) {
        markSessionExpired();
        recoveryUnauthorized = true;
        const scope = offlineScope();
        const knownFeeds = [...feeds, ...layoutFeedMetadata()];
        await enqueueOfflineMutations(
          scope,
          pendingArticles.map((item) => ({
            articleId: item.id,
            type: 'restore' as const,
            blockedStatus: 401,
            articleSnapshot: {
              ...toOfflineCacheArticle(item, knownFeeds),
              hidden: false,
              hide_on_open: false,
              hide_reason: null,
              thumbs_down: false,
              rejected: false,
            },
          })),
        );
        if (
          typeof window !== 'undefined' &&
          typeof window.dispatchEvent === 'function'
        ) {
          window.dispatchEvent(
            new CustomEvent('feed-me-maybe:outbox-changed', {
              detail: { scope },
            }),
          );
        }
        clearPending();
        await removeArticlesAndRefocus(pendingArticles, focusGuard, {
          skipAutoAppend: true,
        });
        statusAnnouncement =
          targetIds.length === 1
            ? 'Session expired — queued 1 article restore for sign-in.'
            : `Session expired — queued ${targetIds.length} article restores for sign-in.`;
        await redirectToLoginOnUnauthorized();
        return;
      }
      if (!response.ok) {
        const errPayload = (await response
          .clone()
          .json()
          .catch(() => null)) as Record<string, unknown> | null;
        if (hasMutationWatermarkPayload(errPayload)) {
          await recordMutationWatermarkAndRefreshIfRolledBack(
            scope,
            typeof errPayload?.previousServerStateAt === 'number'
              ? errPayload.previousServerStateAt
              : undefined,
            typeof errPayload?.serverStateAt === 'number'
              ? errPayload.serverStateAt
              : undefined,
            extractMutationWatermarkMetadata(errPayload),
          );
        }
        const message = await responseErrorMessage(
          response,
          targetIds.length === 1
            ? 'Could not restore this article.'
            : 'Could not restore selected articles.',
        );
        const httpError = new Error(message);
        (httpError as Error & { isHttpError?: boolean }).isHttpError = true;
        throw httpError;
      }
      clearSessionExpired();
      recoveryUnauthorized = false;

      const result = (await response.json()) as {
        operationId?: string;
        changes?: Array<{ articleId: string; changed: boolean }>;
        previousServerStateAt?: number;
        serverStateAt?: number;
        previousServerRevision?: number;
        serverRevision?: number;
        stateLineageId?: string | null;
        previousStateHistoryAnchor?: string | null;
        stateHistoryAnchor?: string | null;
        stateAnchorPresent?: boolean;
      };

      await applyMutationsToCachedArticles(
        scope,
        targetIds.map((articleId) => ({
          articleId,
          type: 'restore' as const,
        })),
      ).catch(() => undefined);
      if (
        hasMutationWatermarkPayload(
          result as unknown as Record<string, unknown>,
        )
      ) {
        await recordMutationWatermarkAndRefreshIfRolledBack(
          scope,
          result.previousServerStateAt,
          result.serverStateAt,
          extractMutationWatermarkMetadata(
            result as unknown as Record<string, unknown>,
          ),
        );
      }
      void invalidate('app:reader-counts');

      const snapshotArticles = pendingArticles.map((item) => ({ ...item }));
      clearPending();
      await removeArticlesAndRefocus(pendingArticles, focusGuard);

      const count = targetIds.length;
      statusAnnouncement =
        count === 1
          ? 'Restored 1 article to your feed.'
          : `Restored ${count} articles to your feed.`;

      const toastLabel =
        count === 1
          ? 'Article restored to your feed'
          : `${count} articles restored to your feed`;

      const operationId = result.operationId;
      const anyChanged =
        !result.changes || result.changes.some((change) => change.changed);
      if (operationId && anyChanged) {
        addToast(toastLabel, 'success', 5000, {
          label: 'Undo',
          run: async () => {
            await undoRestoreOperation(
              operationId,
              snapshotArticles,
              restoreFilters,
            );
          },
        });
      } else {
        addToast(toastLabel, 'success');
      }
    } catch (error) {
      if (
        error instanceof TypeError ||
        (error instanceof DOMException && error.name === 'TimeoutError')
      ) {
        try {
          await queueOfflineRestore();
          return;
        } catch {
          // Fall through to error toast below.
        }
      }
      addToast(
        error instanceof Error ? error.message : 'Restore failed',
        'error',
      );
      clearPending();
      await tick();
      focusGuard.retain([
        () => selectAllInputEl ?? findElementById('select-all-recovery'),
        () => searchInputEl ?? findElementById('recovery-search'),
        () => heading,
      ]);
    } finally {
      clearPending();
    }
  }

  async function restoreSingle(
    article: RecoveryArticle,
    trigger: HTMLButtonElement,
  ) {
    await performRestore([article], trigger, false);
  }

  async function restoreSelected(trigger: HTMLButtonElement) {
    const chosen = articles
      .filter((article) => selectedIds.has(article.id))
      .slice(0, MAX_BATCH_RESTORE);
    await performRestore(chosen, trigger, true);
  }

  function relativeTime(value?: number | null): string {
    if (!value) return 'Previously';
    const days = Math.floor((Date.now() - value) / 86_400_000);
    if (days <= 0) return 'Today';
    if (days === 1) return 'Yesterday';
    return `${days} days ago`;
  }

  beforeNavigate((navigation) => {
    const targetPath = navigation.to?.url.pathname ?? '';
    if (targetPath.startsWith('/articles/')) {
      flushRecoverySnapshot(true);
    } else if (targetPath && targetPath !== '/recovery') {
      clearRecoverySnapshot(canonicalRecoveryOrigin);
      clearRecoverySnapshot(recoverySource);
    }
  });

  function tryRestoreRecoveryFromSnapshot(): boolean {
    if (
      typeof window === 'undefined' ||
      Boolean(
        (pageStore.data as { offlineFallback?: boolean } | null | undefined)
          ?.offlineFallback,
      )
    ) {
      return false;
    }
    const urlOrigin = validateStreamOrigin(
      `${pageStore.url.pathname}${pageStore.url.search}`,
    );
    const targetOrigin = urlOrigin ?? canonicalRecoveryOrigin;
    const snapshot =
      readRecoverySnapshot(targetOrigin) ??
      readRecoverySnapshot(canonicalRecoveryOrigin);
    if (!snapshot || !snapshot.awaitingReaderReturn) return false;

    const dismissedIds = new SvelteSet([
      ...readDismissedQueueIds(
        sessionStorage.getItem(READER_QUEUE_STORAGE_KEY),
        targetOrigin,
        offlineScope(),
      ),
      ...readDismissedQueueIds(
        sessionStorage.getItem(READER_QUEUE_STORAGE_KEY),
        canonicalRecoveryOrigin,
        offlineScope(),
      ),
    ]);
    const kept: RecoveryArticle[] = [];
    const pruned: RecoveryArticle[] = [];
    for (const item of snapshot.articles) {
      if (dismissedIds.has(item.id)) {
        pruned.push(item);
      } else {
        kept.push(item);
      }
    }
    const isOnline =
      typeof navigator === 'undefined' || navigator.onLine !== false;
    if (
      kept.length === 0 &&
      pruned.length > 0 &&
      snapshot.nextCursor &&
      isOnline
    ) {
      return false;
    }

    const restoreSequence = ++requestSequence;
    activeController?.abort();
    reasonCounts = { ...snapshot.reasonCounts };
    feeds = [...snapshot.feeds];
    if (pruned.length > 0) {
      adjustLocalCounts(pruned, -1);
    }
    articles = kept;
    nextCursor = snapshot.nextCursor;
    boundedNextCursor = snapshot.nextCursor;
    offlineFallback = false;
    errorMessage = '';
    loadMoreError = '';
    loading = false;
    loadingMore = false;
    statusAnnouncement = buildLoadedAnnouncement(kept.length, false);
    writeRecoveryReaderQueue();
    writeRecoverySnapshot(snapshot.scrollTop, false);
    void restoreRecoveryScrollPosition(snapshot.scrollTop);
    if (kept.length > 0) {
      const activeKind = selectedKind;
      const activeReason = selectedReason;
      const knownFeeds: SearchFeedMetadata[] = [
        ...layoutFeedMetadata(),
        ...snapshot.feeds.map((feed) => ({
          id: feed.id,
          title: feed.title,
          enabled: feed.enabled,
        })),
      ];
      const feedMetaById = new Map(
        knownFeeds.filter((feed) => Boolean(feed?.id)).map((f) => [f.id, f]),
      );
      void (async () => {
        try {
          const offlineInputs = kept.map((item) =>
            toOfflineCacheArticle(item, knownFeeds),
          );
          const reconciledRaw = await reconcileArticlesWithOfflineState(
            offlineScope(),
            offlineInputs,
          );
          if (restoreSequence !== requestSequence) return;
          const reconciledById = new Map(
            reconciledRaw.map((entry) => [entry.id, entry]),
          );
          const nextKept: RecoveryArticle[] = [];
          for (const original of kept) {
            const updated = reconciledById.get(original.id);
            if (!updated) {
              selectedIds.delete(original.id);
              adjustLocalCounts([original], -1);
              continue;
            }
            const stillHiddenOrRejected =
              updated.cleared_at == null &&
              Boolean(
                updated.hidden || updated.thumbs_down || updated.rejected,
              );
            if (!stillHiddenOrRejected) {
              selectedIds.delete(original.id);
              adjustLocalCounts([original], -1);
              continue;
            }
            const candidate: RecoveryArticle = {
              ...original,
              ...mapCachedToRecoveryArticle(updated, feedMetaById),
              stateChangedAt: original.stateChangedAt,
            };
            if (
              effectiveHideReason(original) !== effectiveHideReason(candidate)
            ) {
              adjustLocalCounts([original], -1);
              adjustLocalCounts([candidate], 1);
            }
            const matchesFilter =
              activeKind === 'hidden'
                ? Boolean(candidate.hidden)
                : matchesActiveReason(
                    effectiveHideReason(candidate),
                    activeReason,
                  );
            if (!matchesFilter) {
              selectedIds.delete(original.id);
              continue;
            }
            nextKept.push(candidate);
          }
          articles = nextKept;
          statusAnnouncement = buildLoadedAnnouncement(nextKept.length, false);
          writeRecoveryReaderQueue();
          writeRecoverySnapshot(snapshot.scrollTop, false);
          await restoreRecoveryScrollPosition(snapshot.scrollTop);
        } catch {
          // Keep snapshot articles when IndexedDB is unavailable.
        }
      })();
    }
    return true;
  }

  $effect(() => {
    const url = pageStore.url;
    const pathname = url.pathname;
    const urlSearch = url.search;
    if (pathname !== '/recovery') {
      untrack(() => {
        requestSequence += 1;
        activeController?.abort();
        if (searchDebounceTimer) {
          clearTimeout(searchDebounceTimer);
          searchDebounceTimer = null;
        }
        lastAppliedUrlSearch = null;
        loading = false;
        loadingMore = false;
      });
      return;
    }

    if (lastAppliedUrlSearch === urlSearch) return;
    lastAppliedUrlSearch = urlSearch;
    const parsed = parseUrlFiltersWithKind(url.searchParams);

    untrack(() => {
      if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
      }

      selectedKind = parsed.kind;
      selectedReason = parsed.reason;
      selectedFeedId = parsed.feedId;
      searchInput = parsed.searchInput;
      appliedQuery = parsed.appliedQuery;
      if (!tryRestoreRecoveryFromSnapshot()) {
        resetPaginationAndSelection();
        void loadRecovery();
      }
    });
  });

  onMount(() => {
    const unsubscribeSessionAuth = subscribeSessionAuth((expired) => {
      if (!expired) {
        recoveryUnauthorized = false;
      }
    });
    scrollContainerEl = document.querySelector<HTMLElement>(
      '#main-content, main',
    );
    const onScroll = () => {
      if (
        restoringRecoveryScroll ||
        !scrollContainerEl ||
        loading ||
        offlineFallback
      ) {
        return;
      }
      lastKnownScrollTop = Math.max(0, Math.round(scrollContainerEl.scrollTop));
      if (scrollSnapshotTimer) clearTimeout(scrollSnapshotTimer);
      scrollSnapshotTimer = setTimeout(() => {
        scrollSnapshotTimer = null;
        writeRecoverySnapshot(lastKnownScrollTop);
      }, 150);
    };
    const onPageHide = () => {
      flushRecoverySnapshot();
    };
    scrollContainerEl?.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pagehide', onPageHide);
    const handleOfflineArticleUpdated = (event: Event) => {
      const updated = (event as CustomEvent<OfflineArticle | undefined>).detail;
      if (!updated?.id) return;
      const isStillHiddenOrRejected =
        updated.cleared_at == null &&
        Boolean(updated.hidden || updated.thumbs_down || updated.rejected);
      if (offlineFallback) {
        if (!isStillHiddenOrRejected) {
          selectedIds.delete(updated.id);
        }
        void loadCachedRecoveryFallback();
        return;
      }
      const existing = articles.find((item) => item.id === updated.id);
      if (!isStillHiddenOrRejected) {
        selectedIds.delete(updated.id);
        if (existing) {
          articles = articles.filter((item) => item.id !== updated.id);
          adjustLocalCounts([existing], -1);
          if (
            articles.length === 0 &&
            nextCursor &&
            navigator.onLine !== false &&
            !recoveryUnauthorized &&
            !isSessionExpired()
          ) {
            void loadRecovery({ append: true, silent: true });
          }
        }
        return;
      }
      const metaList: SearchFeedMetadata[] = [
        ...layoutFeedMetadata(),
        ...feeds.map((feed) => ({
          id: feed.id,
          title: feed.title,
          enabled: feed.enabled,
        })),
      ];
      const feedMetaById = new Map(
        metaList.filter((feed) => Boolean(feed?.id)).map((f) => [f.id, f]),
      );
      const candidate = mapCachedToRecoveryArticle(updated, feedMetaById);
      const matchesQueryAndFeed = matchesOfflineRecoveryQuery(
        candidate,
        {
          feedId: selectedFeedId,
          appliedQuery,
        },
        metaList,
      );
      const matchesReason = matchesActiveReason(
        effectiveHideReason(candidate),
        selectedReason,
      );

      if (existing) {
        const reasonChanged =
          effectiveHideReason(existing) !== effectiveHideReason(candidate);
        if (!matchesQueryAndFeed) {
          selectedIds.delete(updated.id);
          articles = articles.filter((item) => item.id !== updated.id);
          adjustLocalCounts([existing], -1);
          return;
        }
        if (reasonChanged) {
          adjustLocalCounts([existing], -1);
          adjustLocalCounts([candidate], 1);
        }
        if (!matchesReason) {
          selectedIds.delete(updated.id);
          articles = articles.filter((item) => item.id !== updated.id);
          return;
        }
        articles = articles.map((item) =>
          item.id === updated.id ? { ...item, ...candidate } : item,
        );
        return;
      }

      if (matchesQueryAndFeed) {
        adjustLocalCounts([candidate], 1);
        if (matchesReason) {
          articles = [...articles, candidate].sort(compareRecoveryOrder);
        }
      }
    };
    window.addEventListener(
      'feed-me-maybe:offline-article-updated',
      handleOfflineArticleUpdated,
    );
    return () => {
      unsubscribeSessionAuth();
      scrollContainerEl?.removeEventListener('scroll', onScroll);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener(
        'feed-me-maybe:offline-article-updated',
        handleOfflineArticleUpdated,
      );
    };
  });

  onDestroy(() => {
    activeController?.abort();
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
    }
    if (scrollSnapshotTimer) {
      clearTimeout(scrollSnapshotTimer);
      scrollSnapshotTimer = null;
    }
  });
</script>

<svelte:head>
  <title>Recovery · Feed Me Maybe</title>
  <meta
    name="description"
    content="Audit auto-hidden stories, filter by reason or source, and restore articles in bulk."
  />
</svelte:head>

<p class="sr-only" role="status" aria-live="polite" aria-atomic="true">
  {statusAnnouncement}
</p>

<div class="mx-auto max-w-5xl">
  <div class="mb-6">
    <p class="eyebrow text-secondary-300">Review hidden and rejected</p>
    <h1 class="section-title" bind:this={heading} tabindex="-1">Recovery</h1>
    <p class="section-subtitle">
      Audit auto-hidden false positives, search muted stories, and restore items
      individually or in bulk.
    </p>
  </div>

  <!-- Filter & Search Controls -->
  <section
    class="glass-card mb-6 space-y-4 p-4 md:p-5"
    aria-label="Recovery filters and search"
  >
    <div class="flex flex-col gap-3 md:flex-row md:items-center">
      <form
        class="relative flex-1"
        onsubmit={(event) => {
          event.preventDefault();
          applySearchNow(searchInput);
        }}
      >
        <label class="sr-only" for="recovery-search">
          Search hidden and rejected articles
        </label>
        <svg
          aria-hidden="true"
          class="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-surface-300"
          xmlns="http://www.w3.org/2000/svg"
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
        >
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-4-4" />
        </svg>
        <input
          id="recovery-search"
          bind:this={searchInputEl}
          type="search"
          class="input glass-input h-11 w-full pl-10 {searchInput
            ? 'pr-24'
            : 'pr-4'} text-sm"
          placeholder="Search title, author, summary, content, feed, or category…"
          value={searchInput}
          oninput={(event) => handleSearchInput(event.currentTarget.value)}
          autocomplete="off"
        />
        {#if searchInput}
          <button
            type="button"
            class="btn preset-tonal absolute right-1.5 top-1.5 h-8 px-2.5 text-xs"
            onclick={(event) => void clearSearch(event.currentTarget)}
            aria-label="Clear recovery search"
          >
            Clear
          </button>
        {/if}
      </form>

      <div class="w-full md:w-64">
        <label class="sr-only" for="recovery-feed-filter">
          Filter recovery by source feed
        </label>
        <select
          id="recovery-feed-filter"
          class="select glass-input h-11 w-full text-sm"
          value={selectedFeedId}
          onchange={(event) => handleFeedChange(event.currentTarget.value)}
        >
          <option value="">All feeds</option>
          {#each feeds as feed (feed.id)}
            <option value={feed.id}>
              {feed.title || 'Untitled feed'}{!feed.enabled ? ' (Paused)' : ''} ({feed.count})
            </option>
          {/each}
        </select>
      </div>
    </div>

    <div
      class="flex flex-wrap items-center gap-2"
      role="group"
      aria-label="Filter by hide reason"
    >
      {#each REASON_OPTIONS as option (option.value)}
        {@const count = reasonCounts[option.value]}
        {@const isActive = selectedReason === option.value}
        <button
          type="button"
          data-reason-filter={option.value}
          class="inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition {isActive
            ? 'border-secondary-400/45 bg-secondary-500/20 text-secondary-100'
            : 'border-white/10 bg-white/5 text-surface-300 hover:border-white/20 hover:text-surface-100'}"
          aria-pressed={isActive}
          onclick={() => handleReasonChange(option.value)}
        >
          <span>{option.label}</span>
          <span
            class="rounded-full px-1.5 py-0.5 text-[11px] leading-none {isActive
              ? 'bg-secondary-400/25 text-secondary-100'
              : 'bg-white/10 text-surface-300'}"
          >
            {count}
          </span>
        </button>
      {/each}
    </div>
  </section>

  {#if loading || (loadingMore && articles.length === 0)}
    <LoadingState
      label="Loading recovery list"
      announce={false}
      class="glass-card flex min-h-48 items-center justify-center p-8"
    >
      <div
        class="h-8 w-8 animate-spin rounded-full border-2 border-secondary-400 border-t-transparent"
      ></div>
    </LoadingState>
  {:else if errorMessage && !nextCursor && articles.length === 0}
    <div class="glass-card p-8 text-center">
      <p class="text-error-300" role="alert">{errorMessage}</p>
      <div class="mt-4 flex flex-wrap items-center justify-center gap-2">
        {#if recoveryUnauthorized}
          <a
            href={recoverySignInHref}
            data-recovery-signin
            class="btn preset-filled-primary-500 no-underline"
          >
            Sign in
          </a>
        {/if}
        <button
          type="button"
          class="btn preset-tonal"
          onclick={() => {
            resetPaginationAndSelection();
            void loadRecovery();
          }}
        >
          Try again
        </button>
      </div>
    </div>
  {:else if articles.length === 0}
    {@const emptyState = describeRecoveryEmptyState({
      nextCursor,
      selectedReason,
      selectedFeedId,
      appliedQuery,
      hideOnOpenCount: reasonCounts.hide_on_open,
    })}
    <div class="glass-card p-10 text-center">
      {#if errorMessage}
        <p class="mb-3 text-sm text-error-300" role="alert">{errorMessage}</p>
      {/if}
      <p class="text-lg font-semibold text-surface-100" role="status">
        {emptyState.heading}
      </p>
      <p class="section-subtitle mt-2">
        {emptyState.subtitle}
      </p>
      {#if emptyState.showResetFilters || emptyState.showHiddenOnOpen}
        <div class="mt-5 flex flex-wrap justify-center gap-2">
          {#if emptyState.showResetFilters}
            <button
              type="button"
              class="btn preset-tonal"
              onclick={(event) => void resetAllFilters(event.currentTarget)}
            >
              Reset filters
            </button>
          {/if}
          {#if emptyState.showHiddenOnOpen}
            <button
              type="button"
              class="btn {emptyState.showResetFilters
                ? 'preset-filled-secondary-500'
                : 'preset-tonal'}"
              onclick={(event) =>
                handleReasonChange('hide_on_open', event.currentTarget)}
            >
              Show hidden on open ({reasonCounts.hide_on_open})
            </button>
          {/if}
        </div>
      {/if}
    </div>
  {:else}
    <div class="relative">
      <!-- Batch Selection & Restore Bar -->
      <div
        class="sticky -top-3 z-20 -mt-2 mb-3 pt-2 md:-top-8 md:pt-3"
        style="background: linear-gradient(to bottom, var(--body-background-color-dark, var(--color-surface-950)) 82%, transparent);"
      >
        <div
          class="glass-card flex flex-wrap items-center justify-between gap-3 px-4 py-3 shadow-lg md:px-5"
          style="background-color: var(--color-surface-950);"
          role="region"
          aria-label="Batch selection actions"
        >
          <div class="flex flex-wrap items-center gap-3">
            <label
              class="inline-flex cursor-pointer items-center gap-2.5 text-sm font-medium text-surface-100"
              for="select-all-recovery"
            >
              <input
                id="select-all-recovery"
                bind:this={selectAllInputEl}
                type="checkbox"
                class="checkbox h-4 w-4"
                checked={allSelectableSelected}
                indeterminate={partiallySelected}
                onchange={toggleSelectAllLoaded}
                disabled={batchRestoring}
              />
              <span>
                {#if articles.length > MAX_BATCH_RESTORE}
                  Select first {MAX_BATCH_RESTORE} loaded
                {:else}
                  Select all loaded ({selectableArticles.length})
                {/if}
              </span>
            </label>
            {#if selectedCount > 0}
              <span class="text-xs text-surface-300">
                {selectedCount} selected{#if selectedCount >= MAX_BATCH_RESTORE}
                  (limit reached){/if}
              </span>
              <button
                id="clear-recovery-selection"
                type="button"
                class="text-xs text-secondary-300 underline underline-offset-2 hover:text-secondary-200 {batchRestoring
                  ? 'cursor-not-allowed'
                  : ''}"
                aria-disabled={batchRestoring}
                onclick={(event) => {
                  if (guardAriaDisabledClick(event, batchRestoring)) return;
                  void clearSelection(event.currentTarget);
                }}
              >
                <span class={batchRestoring ? 'opacity-65' : undefined}>
                  Clear
                </span>
              </button>
            {/if}
          </div>

          <button
            id="batch-restore-button"
            bind:this={batchRestoreButtonEl}
            type="button"
            class="btn preset-filled-secondary-500 text-sm {isBatchRestoreInactive
              ? 'cursor-not-allowed'
              : ''}"
            aria-busy={batchRestoring}
            aria-disabled={isBatchRestoreInactive}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, isBatchRestoreInactive)) return;
              void restoreSelected(event.currentTarget);
            }}
          >
            <span class={isBatchRestoreInactive ? 'opacity-65' : undefined}>
              {#if batchRestoring}
                Restoring {selectedCount}…
              {:else if selectedCount > 0}
                Restore selected ({selectedCount})
              {:else}
                Restore selected
              {/if}
            </span>
          </button>
        </div>
      </div>

      <div class="space-y-3">
        {#each articles as article (article.id)}
          {@const reason = effectiveHideReason(article)}
          {@const badge = reasonBadge(reason)}
          {@const isSelected = selectedIds.has(article.id)}
          {@const isRowPending =
            Boolean(restoring[article.id]) || batchRestoring}
          <article
            class="glass-card flex scroll-mt-28 flex-col gap-4 p-4 transition md:flex-row md:items-center md:justify-between md:p-5 {isSelected
              ? 'border-secondary-400/40 bg-secondary-500/[0.06]'
              : ''}"
          >
            <div class="flex min-w-0 items-start gap-3.5">
              <div class="pt-0.5">
                <input
                  id="select-{article.id}"
                  type="checkbox"
                  class="checkbox h-4 w-4 scroll-mt-28"
                  checked={isSelected}
                  disabled={isRowPending ||
                    (!isSelected && selectedCount >= MAX_BATCH_RESTORE)}
                  aria-label="Select {article.title}"
                  onchange={() => toggleRowSelection(article.id)}
                />
              </div>
              <div class="min-w-0 flex-1">
                <div
                  class="mb-2 flex flex-wrap items-center gap-2 text-xs text-surface-300"
                >
                  <span
                    data-hide-reason={reason}
                    class="rounded-full px-2.5 py-0.5 font-medium {badge.classes}"
                  >
                    {badge.label}
                  </span>
                  <span>{article.feedTitle || 'Unknown source'}</span>
                  <span>·</span>
                  <span>{relativeTime(article.stateChangedAt)}</span>
                </div>
                <a
                  id="recovery-title-{article.id}"
                  class="block font-semibold text-surface-100 no-underline transition hover:text-primary-300"
                  href={recoveryArticleHref(article.id)}
                  onauxclick={(e) => {
                    if (e.button === 1) {
                      flushRecoverySnapshot();
                      writeRecoveryReaderQueue();
                    }
                  }}
                  onclick={(e) => void openRecoveryArticle(e, article)}
                >
                  {article.title}
                </a>
              </div>
            </div>

            <div class="flex shrink-0 items-center gap-2 pl-7 md:pl-0">
              <a
                class="btn preset-tonal no-underline"
                href={recoveryArticleHref(article.id)}
                onauxclick={(e) => {
                  if (e.button === 1) {
                    flushRecoverySnapshot();
                    writeRecoveryReaderQueue();
                  }
                }}
                onclick={(e) => void openRecoveryArticle(e, article)}
                aria-label="Review {article.title}"
              >
                Review
              </a>
              <button
                type="button"
                class="btn preset-filled-secondary-500 {isRowPending
                  ? 'cursor-not-allowed'
                  : ''}"
                id="restore-{article.id}"
                aria-label={restoring[article.id]
                  ? `Restoring… ${article.title}`
                  : `Restore ${article.title}`}
                aria-busy={Boolean(restoring[article.id])}
                aria-disabled={isRowPending}
                onclick={(event) => {
                  if (guardAriaDisabledClick(event, isRowPending)) return;
                  void restoreSingle(article, event.currentTarget);
                }}
              >
                <span class={isRowPending ? 'opacity-65' : undefined}>
                  {restoring[article.id] ? 'Restoring…' : 'Restore'}
                </span>
              </button>
            </div>
          </article>
        {/each}
      </div>
    </div>
  {/if}

  {#if !loading && nextCursor}
    <PaginationControl
      bind:buttonEl={loadMoreButtonEl}
      label="Load more"
      busyLabel="Loading…"
      busyAnnouncement="Loading more recovery articles."
      busy={loadingMore}
      disabled={batchRestoring}
      error={loadMoreError}
      onActivate={(button) => loadRecovery({ append: true, trigger: button })}
    />
    {#if recoveryUnauthorized && loadMoreError}
      <div class="mt-2 flex justify-center">
        <a
          href={recoverySignInHref}
          data-recovery-signin
          class="btn preset-filled-primary-500 text-xs no-underline"
        >
          Sign in
        </a>
      </div>
    {/if}
  {/if}
</div>
