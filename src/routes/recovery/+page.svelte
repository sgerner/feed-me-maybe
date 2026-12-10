<script lang="ts">
  import { getContext, onDestroy, onMount, tick, untrack } from 'svelte';
  import { SvelteSet, SvelteURLSearchParams } from 'svelte/reactivity';
  import {
    beforeNavigate,
    goto,
    invalidate,
    refreshAll,
  } from '$app/navigation';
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
  import { OFFLINE_SYNC_RECONCILED_EVENT } from '#lib/client/triage.ts';
  import {
    createMutationIntentMetadata,
    notifyOutboxChangedEvent,
    settleSupersededOfflineMutations,
  } from '#lib/client/mutation-lifecycle.ts';
  import {
    extractMutationWatermarkMetadata,
    getStoredStateAnchorHeader,
    hasMutationWatermarkPayload,
    recordMutationWatermarkAndRefreshIfRolledBack,
  } from '#lib/client/watermark-sync.ts';
  import LoadingState from '#lib/components/LoadingState.svelte';
  import SpinnerButton from '#lib/components/SpinnerButton.svelte';
  import AutoHideAttribution from '#lib/components/AutoHideAttribution.svelte';
  import {
    archiveAutoHidePreference,
    updateAttributionFeaturesActiveState,
  } from '#lib/client/auto-hide-attribution.ts';
  import type { AutoHideAttributionFeature } from '#lib/utils/preference-format.ts';
  import {
    applyCompensatingUndoToRecoveryArticle,
    buildCompensatingRecoveryUndoMutations,
    buildRecoveryUrlSearch,
    compareRecoveryOrder,
    describeRecoveryEmptyState,
    effectiveHideReason,
    EMPTY_COUNTS,
    isTransientHttpStatus,
    isTransientNetworkError,
    mapCachedToRecoveryArticle,
    matchesActiveRecoveryFilter,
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
  import { resolveArticlePrimaryExternalUrl } from '#lib/utils/article-links.ts';
  import {
    createFocusGuard,
    findElementById,
    focusElement,
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
    isAriaDisabled,
    restorePaginationFocus,
    type FocusGuard,
  } from '#lib/utils/focus.ts';
  import {
    canTriggerSingleKeyShortcut,
    getSingleKeyShortcutsEnabled,
    isModalTargetOrOpen,
    SHORTCUT_SHELL_CONTEXT_KEY,
    type ShortcutKeyEvent,
    type ShortcutShellContext,
  } from '#lib/utils/keyboard-shortcuts.ts';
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
  const selectedIds = new SvelteSet<string>();

  let loading = $state(true);
  let loadingMore = $state(false);
  let errorMessage = $state('');
  let loadMoreError = $state('');
  let statusAnnouncement = $state('');
  let restoring = $state<Record<string, boolean>>({});
  let restoringActionById = $state<Record<string, 'restore' | 'boost'>>({});
  let batchRestoring = $state(false);
  let archivingPrefId = $state<string | null>(null);
  let batchActionPendingCount = $state(0);
  let batchActionType = $state<'restore' | 'boost' | null>(null);
  let focusedArticleId = $state<string | null>(null);
  let heading = $state<HTMLHeadingElement>();
  let emptyStateEl = $state<HTMLDivElement>();
  let searchInputEl = $state<HTMLInputElement | null>(null);
  let selectAllInputEl = $state<HTMLInputElement | null>(null);
  let batchRestoreButtonEl = $state<HTMLButtonElement | null>(null);
  let batchBoostButtonEl = $state<HTMLButtonElement | null>(null);
  let loadMoreButtonEl = $state<HTMLButtonElement | null>(null);
  let retryRecoveryButtonEl = $state<HTMLButtonElement | null>(null);
  let offlineRefreshButtonEl = $state<HTMLButtonElement | null>(null);
  let nextCursor = $state<string | null>(null);
  let boundedNextCursor = $state<string | null>(null);
  let offlineFallback = $state(false);
  let browserOffline = $state(false);
  let refreshingLive = $state(false);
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
  let refreshLiveSequence = 0;
  let bypassedSyntheticFallback = false;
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
  const shortcutShell = getContext<ShortcutShellContext | undefined>(
    SHORTCUT_SHELL_CONTEXT_KEY,
  );

  const selectableArticles = $derived(articles.slice(0, MAX_BATCH_RESTORE));
  const selectedCount = $derived(selectedIds.size);
  const selectedArticles = $derived(
    articles
      .filter((article) => selectedIds.has(article.id))
      .slice(0, MAX_BATCH_RESTORE),
  );
  const pendingFilteredSelectedCount = $derived(
    selectedArticles.filter((article) => !restoring[article.id]).length,
  );
  const allSelectableSelected = $derived(
    selectableArticles.length > 0 &&
      selectableArticles.every((article) => selectedIds.has(article.id)),
  );
  const partiallySelected = $derived(
    selectedCount > 0 && !allSelectableSelected,
  );
  const allSelectedRestoring = $derived(
    selectedCount > 0 && pendingFilteredSelectedCount === 0,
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
    const domScroll =
      !restoringRecoveryScroll && scrollContainerEl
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

  function activeFilterLabel(): string {
    return selectedKind === 'hidden'
      ? 'Hidden only'
      : reasonFilterLabel(selectedReason);
  }

  function buildLoadedAnnouncement(count: number, cached = false): string {
    const label = activeFilterLabel().toLowerCase();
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
          kind: selectedKind,
          feedId: selectedFeedId,
          appliedQuery,
        },
        feeds,
        layoutFeedMetadata(),
      );
      feeds = projected.feeds;
      reasonCounts = projected.reasonCounts;
      articles = projected.articles;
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

  function updateArticleAttributionActiveState(
    feature: AutoHideAttributionFeature,
    active: boolean,
  ) {
    articles = articles.map((article) => {
      if (!article.matchedFeatures?.length) return article;
      const nextFeatures = updateAttributionFeaturesActiveState(
        article.matchedFeatures,
        feature,
        active,
      );
      return nextFeatures && nextFeatures !== article.matchedFeatures
        ? { ...article, matchedFeatures: nextFeatures }
        : article;
    });
  }

  function resolveRecoveryEmptyStateFocusTarget(): HTMLElement | null {
    if (!emptyStateEl || !emptyStateEl.isConnected) return null;
    return (
      emptyStateEl.querySelector<HTMLElement>(
        'button:not(:disabled), a[href]',
      ) ?? emptyStateEl
    );
  }

  async function archivePreferenceFeature(
    feature: AutoHideAttributionFeature,
    articleId: string,
    trigger?: HTMLButtonElement | null,
  ) {
    if (archivingPrefId) return;
    const articleIndex = articles.findIndex((item) => item.id === articleId);
    archivingPrefId = feature.id;
    try {
      await archiveAutoHidePreference({
        feature,
        trigger,
        offline: offlineFallback,
        getErrorMessage: responseErrorMessage,
        onUnauthorized: () => {
          void redirectToLoginOnUnauthorized();
        },
        fallbackTargets: [
          () => findElementById(`recovery-title-${articleId}`),
          () => {
            if (articles.length === 0) return null;
            const nextIndex = Math.max(
              0,
              Math.min(
                articleIndex >= 0 ? articleIndex : 0,
                articles.length - 1,
              ),
            );
            const nextArticle = articles[nextIndex];
            return nextArticle
              ? findElementById(`recovery-title-${nextArticle.id}`)
              : null;
          },
          () => resolveRecoveryEmptyStateFocusTarget(),
          () => searchInputEl ?? findElementById('recovery-search'),
          () => heading,
        ],
        onArchived: async () => {
          updateArticleAttributionActiveState(feature, false);
          await loadRecovery({ silent: true });
        },
        onRestored: async () => {
          updateArticleAttributionActiveState(feature, true);
          await loadRecovery({ silent: true });
        },
        onAnnounce: (message) => {
          statusAnnouncement = message;
        },
      });
    } finally {
      archivingPrefId = null;
    }
  }

  async function loadRecovery(
    options: {
      append?: boolean;
      silent?: boolean;
      preserveError?: boolean;
      bypassSyntheticFallback?: boolean;
      trigger?: HTMLElement | null;
    } = {},
  ): Promise<boolean> {
    const {
      append = false,
      silent = false,
      preserveError = false,
      bypassSyntheticFallback = false,
      trigger,
    } = options;
    if (append && (!nextCursor || loadingMore || batchRestoring)) return false;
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
      if (!preserveError) {
        errorMessage = '';
      }
      if (!silent) {
        loading = true;
        statusAnnouncement = `Loading ${activeFilterLabel().toLowerCase()} recovery articles.`;
      }
    }

    const hasSyntheticFallbackData = Boolean(
      (pageStore.data as { offlineFallback?: boolean } | null | undefined)
        ?.offlineFallback,
    );

    try {
      if (
        (navigator.onLine === false ||
          (!bypassSyntheticFallback &&
            !bypassedSyntheticFallback &&
            hasSyntheticFallbackData)) &&
        !append
      ) {
        if (await loadCachedRecoveryFallback()) {
          return sequence === requestSequence;
        }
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
        if (sequence === requestSequence) {
          if (!append && articles.length === 0) {
            await loadCachedRecoveryFallback();
          }
          loading = false;
          loadingMore = false;
        }
        await redirectToLoginOnUnauthorized();
        return sequence === requestSequence;
      }
      if (!response.ok) {
        if (isTransientHttpStatus(response.status)) {
          if (!append && (await loadCachedRecoveryFallback())) {
            return sequence === requestSequence;
          }
        }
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
      if (sequence !== requestSequence) return false;

      const incomingRaw = payload.articles || [];
      const incomingCursor = payload.nextCursor ?? null;
      const knownFeeds: Array<RecoveryFeedOption | SearchFeedMetadata> = [
        ...layoutFeedMetadata(),
        ...(Array.isArray(payload.feeds) ? payload.feeds : feeds),
      ];
      const reconciled = await reconcileRecoveryArticles(incomingRaw, {
        knownFeeds,
        reason: selectedReason,
        kind: selectedKind,
      });
      if (sequence !== requestSequence) return false;

      const wasOfflineFallback = offlineFallback;
      offlineFallback = false;
      if (!append) {
        errorMessage = '';
      }
      const incoming = reconciled.articles;
      if (!append && wasOfflineFallback && selectedIds.size > 0) {
        const incomingIdSet = new SvelteSet(incoming.map((item) => item.id));
        for (const id of [...selectedIds]) {
          if (!incomingIdSet.has(id)) {
            selectedIds.delete(id);
          }
        }
      }
      if (incomingRaw.length > 0) {
        void cacheArticles(
          offlineScope(),
          incomingRaw.map((item) => toOfflineCacheArticle(item, knownFeeds)),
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
      applyRecoveryReconciliationAdjustments(reconciled);
      writeRecoverySnapshot(append ? undefined : 0);
      if (!silent || wasOfflineFallback) {
        statusAnnouncement = buildLoadedAnnouncement(articles.length, false);
      }
      if (!append && hasSyntheticFallbackData) {
        bypassedSyntheticFallback = true;
        void refreshAll().catch(() => undefined);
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
      return sequence === requestSequence;
    } catch (error) {
      if (controller.signal.aborted || sequence !== requestSequence) {
        return false;
      }
      const isHttpError = Boolean(
        error &&
        typeof error === 'object' &&
        'isHttpError' in error &&
        (error as { isHttpError?: boolean }).isHttpError,
      );
      if (
        !append &&
        (!isHttpError || isTransientNetworkError(error)) &&
        (await loadCachedRecoveryFallback())
      ) {
        return sequence === requestSequence;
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
      return sequence === requestSequence;
    } finally {
      if (sequence === requestSequence) {
        loading = false;
        loadingMore = false;
      }
    }
  }

  async function refreshLiveRecovery(
    options: { silent?: boolean; trigger?: HTMLElement | null } = {},
  ) {
    const { silent = false, trigger } = options;
    const focusGuard = !silent
      ? createFocusGuard(
          trigger ??
            (() =>
              offlineRefreshButtonEl ??
              findElementById('recovery-offline-refresh-button')),
        )
      : null;
    const refreshSeq = ++refreshLiveSequence;
    refreshingLive = true;
    if (!silent) {
      statusAnnouncement = 'Refreshing live recovery list.';
    }
    try {
      const settled = await loadRecovery({
        silent: true,
        bypassSyntheticFallback: true,
      });
      if (!settled || !focusGuard) return;
      await tick();
      if (offlineFallback) {
        focusGuard.restore([
          () =>
            offlineRefreshButtonEl ??
            findElementById('recovery-offline-refresh-button'),
          () => searchInputEl ?? findElementById('recovery-search'),
          () => heading,
        ]);
      } else {
        focusGuard.restore([
          () =>
            articles[0]
              ? findElementById(`recovery-title-${articles[0].id}`)
              : null,
          () => resolveRecoveryEmptyStateFocusTarget(),
          () => searchInputEl ?? findElementById('recovery-search'),
          () => heading,
        ]);
      }
    } finally {
      if (refreshSeq === refreshLiveSequence) {
        refreshingLive = false;
      }
    }
  }

  async function retryRecovery(trigger?: HTMLElement | null) {
    const focusGuard = createFocusGuard(
      trigger ??
        (() =>
          retryRecoveryButtonEl ?? findElementById('recovery-retry-button')),
    );
    resetPaginationAndSelection();
    const settled = await loadRecovery({
      preserveError: true,
      bypassSyntheticFallback: true,
    });
    if (!settled) return;
    await tick();
    focusGuard.restore([
      () => retryRecoveryButtonEl ?? findElementById('recovery-retry-button'),
      () =>
        articles[0]
          ? findElementById(`recovery-title-${articles[0].id}`)
          : null,
      () => searchInputEl ?? findElementById('recovery-search'),
      () => heading,
    ]);
  }

  function resetPaginationAndSelection(
    options: { clearSnapshot?: boolean; previousOrigin?: string } = {},
  ) {
    nextCursor = null;
    boundedNextCursor = null;
    loadMoreError = '';
    selectedIds.clear();
    focusedArticleId = null;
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
        focusGuard.restore([
          () =>
            document.querySelector<HTMLElement>(
              `[data-reason-filter="${nextReason}"]`,
            ),
          () => searchInputEl,
          () => heading,
        ]);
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
    if (batchRestoring || restoring[articleId]) {
      return;
    }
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
      if (
        item.feedId &&
        matchesActiveRecoveryFilter(item, {
          reason: selectedReason,
          kind: selectedKind,
        })
      ) {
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

  type RecoveryReconciliationResult = {
    articles: RecoveryArticle[];
    removed: RecoveryArticle[];
    reasonChanges: Array<{
      previous: RecoveryArticle;
      next: RecoveryArticle;
    }>;
    prunedIds: string[];
    applied: boolean;
  };

  async function reconcileRecoveryArticles(
    items: RecoveryArticle[],
    options: {
      knownFeeds: ReadonlyArray<RecoveryFeedOption | SearchFeedMetadata>;
      reason: RecoveryReasonFilter;
      kind: 'hidden' | null;
    },
  ): Promise<RecoveryReconciliationResult> {
    if (items.length === 0) {
      return {
        articles: [],
        removed: [],
        reasonChanges: [],
        prunedIds: [],
        applied: true,
      };
    }
    try {
      const offlineInputs = items.map((item) =>
        toOfflineCacheArticle(item, options.knownFeeds),
      );
      const reconciledRaw = await reconcileArticlesWithOfflineState(
        offlineScope(),
        offlineInputs,
      );
      const reconciledById = new Map(
        reconciledRaw.map((entry) => [entry.id, entry]),
      );
      const feedMetaById = new Map<string, SearchFeedMetadata>(
        options.knownFeeds
          .filter((feed) => Boolean(feed?.id))
          .map((feed) => [feed.id, feed]),
      );
      const nextKept: RecoveryArticle[] = [];
      const removed: RecoveryArticle[] = [];
      const reasonChanges: Array<{
        previous: RecoveryArticle;
        next: RecoveryArticle;
      }> = [];
      const prunedIds: string[] = [];

      for (const original of items) {
        const updated = reconciledById.get(original.id);
        if (!updated) {
          prunedIds.push(original.id);
          removed.push(original);
          continue;
        }
        const stillHiddenOrRejected =
          updated.cleared_at == null &&
          Boolean(updated.hidden || updated.thumbs_down || updated.rejected);
        if (!stillHiddenOrRejected) {
          prunedIds.push(original.id);
          removed.push(original);
          continue;
        }
        const candidate: RecoveryArticle = {
          ...original,
          ...mapCachedToRecoveryArticle(updated, feedMetaById),
          stateChangedAt: original.stateChangedAt,
        };
        if (effectiveHideReason(original) !== effectiveHideReason(candidate)) {
          reasonChanges.push({ previous: original, next: candidate });
        }
        const matchesFilter = matchesActiveRecoveryFilter(candidate, {
          reason: options.reason,
          kind: options.kind,
        });
        if (!matchesFilter) {
          prunedIds.push(original.id);
          continue;
        }
        nextKept.push(candidate);
      }

      return {
        articles: nextKept,
        removed,
        reasonChanges,
        prunedIds,
        applied: true,
      };
    } catch {
      return {
        articles: items,
        removed: [],
        reasonChanges: [],
        prunedIds: [],
        applied: false,
      };
    }
  }

  function applyRecoveryReconciliationAdjustments(
    result: RecoveryReconciliationResult,
  ): void {
    for (const id of result.prunedIds) {
      selectedIds.delete(id);
    }
    if (result.removed.length > 0) {
      adjustLocalCounts(result.removed, -1);
    }
    for (const change of result.reasonChanges) {
      adjustLocalCounts([change.previous], -1);
      adjustLocalCounts([change.next], 1);
    }
  }

  function resolveRecoveryExternalUrl(article: RecoveryArticle): string {
    return resolveArticlePrimaryExternalUrl({
      url: article.url,
      external_url: article.externalUrl ?? article.cached?.external_url,
      comments_url: article.commentsUrl ?? article.cached?.comments_url,
    });
  }

  async function openRecoveryCachedArticle(article: RecoveryArticle) {
    if (!openCachedArticle) {
      addToast('Could not open article offline', 'error');
      return;
    }
    const cached =
      article.cached ??
      (await getCachedArticles(offlineScope())
        .then((list) => list.find((item) => item.id === article.id))
        .catch(() => undefined));
    await openCachedArticle(
      cached ??
        toOfflineCacheArticle(article, [...feeds, ...layoutFeedMetadata()]),
      { origin: recoverySource },
    );
  }

  async function navigateToRecoveryReader(article: RecoveryArticle) {
    const container =
      scrollContainerEl ??
      document.querySelector<HTMLElement>('#main-content, main');
    scrollContainerEl = container;
    flushRecoverySnapshot(true);
    const writtenQueue = writeRecoveryReaderQueue();
    if ((offlineFallback || navigator.onLine === false) && openCachedArticle) {
      await openRecoveryCachedArticle(article);
      return;
    }
    const previousScrollTop = container?.scrollTop ?? 0;
    const previousScrollLeft = container?.scrollLeft ?? 0;
    restoringRecoveryScroll = true;
    if (container) {
      container.scrollTop = 0;
      container.scrollLeft = 0;
    }
    await tick();
    try {
      await goto(
        recoveryArticleHref(article.id, {
          queued: canSkipServerNeighbors(writtenQueue, article.id),
        }),
      );
    } catch (err) {
      console.error('Failed to navigate to recovery article', err);
      if (container) {
        container.scrollTop = previousScrollTop;
        container.scrollLeft = previousScrollLeft;
      }
      lastKnownScrollTop = Math.max(0, Math.round(previousScrollTop));
      restoringRecoveryScroll = false;
      writeRecoverySnapshot(previousScrollTop, false);
      await openRecoveryCachedArticle(article);
    } finally {
      restoringRecoveryScroll = false;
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
    if (isModifiedClick) {
      flushRecoverySnapshot(false);
      writeRecoveryReaderQueue();
      return;
    }
    event.preventDefault();
    await navigateToRecoveryReader(article);
  }

  async function removeArticlesAndRefocus(
    removedArticles: RecoveryArticle[],
    focusGuard: FocusGuard,
    options: { skipAutoAppend?: boolean; preferTitleFocus?: boolean } = {},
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
    writeRecoveryReaderQueue();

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
    focusedArticleId = neighbor?.id ?? null;
    focusGuard.restore([
      options.preferTitleFocus && neighbor
        ? () => findElementById(`recovery-title-${neighbor.id}`)
        : null,
      neighbor ? () => findElementById(`restore-${neighbor.id}`) : null,
      neighbor ? () => findElementById(`recovery-title-${neighbor.id}`) : null,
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
    actionKind: 'restore' | 'boost' = 'restore',
  ) {
    const scope = offlineScope();
    const queueCompensatingUndo = async (blockedStatus?: number) => {
      const compensating = buildCompensatingRecoveryUndoMutations(
        snapshotArticles,
        actionKind,
        blockedStatus !== undefined ? { blockedStatus } : undefined,
      );
      if (compensating.length === 0) return;
      await enqueueOfflineMutations(scope, compensating);
      notifyOutboxChangedEvent(scope);

      if (blockedStatus === 401) {
        markSessionExpired();
        recoveryUnauthorized = true;
        const count = snapshotArticles.length;
        statusAnnouncement =
          count === 1
            ? 'Session expired — queued undo for sign-in.'
            : `Session expired — queued undo for ${count} articles for sign-in.`;
        await redirectToLoginOnUnauthorized();
        return;
      }

      const revertedItems = snapshotArticles.map((item) =>
        applyCompensatingUndoToRecoveryArticle(item, actionKind),
      );
      const filtersChanged =
        selectedKind !== restoreFilters.kind ||
        selectedReason !== restoreFilters.reason ||
        selectedFeedId !== restoreFilters.feedId ||
        appliedQuery.trim() !== restoreFilters.query;
      if (filtersChanged) {
        selectedIds.clear();
        await loadCachedRecoveryFallback();
        writeRecoveryReaderQueue();
      } else {
        const matchingItems = revertedItems.filter((item) =>
          matchesActiveRecoveryFilter(item, {
            reason: selectedKind === 'hidden' ? 'all' : selectedReason,
            kind: selectedKind,
          }),
        );
        const existingIds = new SvelteSet(articles.map((item) => item.id));
        const merged = [
          ...articles,
          ...matchingItems.filter((item) => !existingIds.has(item.id)),
        ].sort(compareRecoveryOrder);
        articles = merged;
        adjustLocalCounts(revertedItems, 1);
        writeRecoverySnapshot();
        writeRecoveryReaderQueue();
      }

      const count = snapshotArticles.length;
      const actionNoun = actionKind === 'boost' ? 'boost' : 'restore';
      statusAnnouncement =
        count === 1
          ? `Queued undo of 1 article ${actionNoun} for sync.`
          : `Queued undo of ${count} article ${actionNoun}s for sync.`;
      addToast(
        count === 1
          ? 'Undo queued — will sync when you’re online'
          : `Queued undo for ${count} articles — will sync when you’re online`,
        'info',
      );
    };

    try {
      if (navigator.onLine === false) {
        await queueCompensatingUndo();
        return;
      }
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
        await queueCompensatingUndo(401);
        return;
      }
      if (!undoRes.ok) {
        if (isTransientHttpStatus(undoRes.status)) {
          await queueCompensatingUndo();
          return;
        }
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
        throw new Error(
          actionKind === 'boost'
            ? 'Could not undo this boost.'
            : 'Could not undo this restore.',
        );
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
            ? actionKind === 'boost'
              ? 'Article state changed since this boost'
              : 'Article state changed since this restore'
            : actionKind === 'boost'
              ? 'Boost was already undone'
              : 'Restore was already undone',
          'warning',
        );
        return;
      }

      const revertedItems = snapshotArticles.filter((item) =>
        revertedIds.has(item.id),
      );
      if (revertedItems.length > 0) {
        const compensating = buildCompensatingRecoveryUndoMutations(
          revertedItems,
          actionKind,
        );
        await settleSupersededOfflineMutations(
          scope,
          compensating.map(({ articleId, type }) => ({ articleId, type })),
        );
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
        writeRecoveryReaderQueue();
      } else {
        const existingIds = new SvelteSet(articles.map((item) => item.id));
        const merged = [
          ...articles,
          ...revertedItems.filter((item) => !existingIds.has(item.id)),
        ].sort(compareRecoveryOrder);
        articles = merged;
        adjustLocalCounts(revertedItems, 1);
        writeRecoverySnapshot();
        writeRecoveryReaderQueue();

        if (!nextCursor && merged.length <= PAGE_LIMIT) {
          void loadRecovery({ silent: true }).then(() => {
            writeRecoveryReaderQueue();
          });
        }
      }

      void invalidate('app:reader-counts');

      const count = revertedIds.size;
      const actionNoun = actionKind === 'boost' ? 'boost' : 'restore';
      statusAnnouncement =
        count === 1
          ? actionKind === 'boost'
            ? 'Boost undone.'
            : 'Restore undone.'
          : `Undid ${actionNoun} for ${count} articles.`;
      if (outcome.conflicts?.length) {
        addToast(
          `Undid ${count} ${count === 1 ? actionNoun : `${actionNoun}s`} (${outcome.conflicts.length} changed meanwhile)`,
          'warning',
        );
      } else {
        addToast(
          count === 1
            ? actionKind === 'boost'
              ? 'Boost undone'
              : 'Restore undone'
            : `Undid ${actionNoun} for ${count} articles`,
          'success',
        );
      }
    } catch (error) {
      if (navigator.onLine === false || isTransientNetworkError(error)) {
        try {
          await queueCompensatingUndo();
          return;
        } catch {
          // Fall through to error toast below.
        }
      }
      addToast(
        actionKind === 'boost'
          ? 'Could not undo this boost'
          : 'Could not undo this restore',
        'error',
      );
    }
  }

  async function performRecoveryAction(
    targetArticles: RecoveryArticle[],
    trigger: HTMLElement | null,
    isBatch: boolean,
    action: 'restore' | 'boost',
    options: { preferTitleFocus?: boolean } = {},
  ) {
    if (batchRestoring || isAriaDisabled(trigger)) return;
    const pendingArticles = targetArticles
      .filter((item) => !restoring[item.id])
      .slice(0, MAX_BATCH_RESTORE);
    if (pendingArticles.length === 0) return;

    const targetIds = pendingArticles.map((item) => item.id);
    const intent = createMutationIntentMetadata(
      targetIds.length === 1
        ? targetIds[0]
        : `recovery-${action}-${targetIds.length}`,
    );
    const restoreFilters = {
      kind: selectedKind,
      reason: selectedReason,
      feedId: selectedFeedId,
      query: appliedQuery.trim(),
    };
    const fallbackTrigger = isBatch
      ? action === 'boost'
        ? batchBoostButtonEl
        : batchRestoreButtonEl
      : typeof document !== 'undefined' &&
          document.activeElement instanceof HTMLElement
        ? document.activeElement
        : undefined;
    const focusGuard = createFocusGuard(trigger ?? fallbackTrigger);

    if (isBatch) {
      batchRestoring = true;
      batchActionPendingCount = pendingArticles.length;
      batchActionType = action;
    }
    const nextRestoring = { ...restoring };
    const nextActions = { ...restoringActionById };
    for (const id of targetIds) {
      nextRestoring[id] = true;
      nextActions[id] = action;
    }
    restoring = nextRestoring;
    restoringActionById = nextActions;

    const clearPending = () => {
      if (isBatch) {
        batchRestoring = false;
        batchActionPendingCount = 0;
        batchActionType = null;
      }
      const cleaned = { ...restoring };
      const cleanedActions = { ...restoringActionById };
      for (const id of targetIds) {
        delete cleaned[id];
        delete cleanedActions[id];
      }
      restoring = cleaned;
      restoringActionById = cleanedActions;
    };

    const queueOfflineMutation = async () => {
      const scope = offlineScope();
      await enqueueOfflineMutations(
        scope,
        targetIds.map((articleId) => ({
          articleId,
          type: action,
          idempotencyKey: intent.idempotencyKey,
          queuedAt: intent.queuedAt,
        })),
      );
      clearPending();
      await removeArticlesAndRefocus(pendingArticles, focusGuard, options);
      if (action === 'boost') {
        statusAnnouncement =
          targetIds.length === 1
            ? 'Queued 1 article boost for sync.'
            : `Queued ${targetIds.length} article boosts for sync.`;
        addToast(
          targetIds.length === 1
            ? 'Keep & boost queued — will sync when you’re online'
            : `${targetIds.length} boosts queued — will sync when you’re online`,
          'info',
        );
      } else {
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
      }
    };

    try {
      if (navigator.onLine === false || offlineFallback) {
        await queueOfflineMutation();
        return;
      }

      const scope = offlineScope();
      const anchorHeaders = await getStoredStateAnchorHeader(scope);
      const response = await fetchWithCsrf('/api/article-state', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': intent.idempotencyKey,
          ...anchorHeaders,
        },
        body: JSON.stringify({
          articleIds: targetIds,
          action,
          idempotencyKey: intent.idempotencyKey,
          queuedAt: intent.queuedAt,
        }),
      });
      if (response.status === 401) {
        markSessionExpired();
        recoveryUnauthorized = true;
        const scope = offlineScope();
        await enqueueOfflineMutations(
          scope,
          targetIds.map((articleId) => ({
            articleId,
            type: action,
            idempotencyKey: intent.idempotencyKey,
            queuedAt: intent.queuedAt,
            blockedStatus: 401,
          })),
        );
        notifyOutboxChangedEvent(scope);
        clearPending();
        await removeArticlesAndRefocus(pendingArticles, focusGuard, {
          skipAutoAppend: true,
        });
        statusAnnouncement =
          action === 'boost'
            ? targetIds.length === 1
              ? 'Session expired — queued 1 article boost for sign-in.'
              : `Session expired — queued ${targetIds.length} article boosts for sign-in.`
            : targetIds.length === 1
              ? 'Session expired — queued 1 article restore for sign-in.'
              : `Session expired — queued ${targetIds.length} article restores for sign-in.`;
        await redirectToLoginOnUnauthorized();
        return;
      }
      if (!response.ok) {
        if (isTransientHttpStatus(response.status)) {
          await queueOfflineMutation();
          return;
        }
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
          action === 'boost'
            ? targetIds.length === 1
              ? 'Could not boost this article.'
              : 'Could not boost selected articles.'
            : targetIds.length === 1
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

      await settleSupersededOfflineMutations(
        scope,
        targetIds.map((articleId) => ({ articleId, type: action })),
      );
      await applyMutationsToCachedArticles(
        scope,
        targetIds.map((articleId) => ({
          articleId,
          type: action,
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
      await removeArticlesAndRefocus(pendingArticles, focusGuard, options);

      const count = targetIds.length;
      statusAnnouncement =
        action === 'boost'
          ? count === 1
            ? 'Restored and boosted 1 article.'
            : `Restored and boosted ${count} articles.`
          : count === 1
            ? 'Restored 1 article to your feed.'
            : `Restored ${count} articles to your feed.`;

      const toastLabel =
        action === 'boost'
          ? count === 1
            ? 'Article restored and boosted'
            : `${count} articles restored and boosted`
          : count === 1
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
              action,
            );
          },
        });
      } else {
        addToast(toastLabel, 'success');
      }
    } catch (error) {
      if (navigator.onLine === false || isTransientNetworkError(error)) {
        try {
          await queueOfflineMutation();
          return;
        } catch {
          // Fall through to error toast below.
        }
      }
      addToast(
        error instanceof Error
          ? error.message
          : action === 'boost'
            ? 'Keep & boost failed'
            : 'Restore failed',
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
    await performRecoveryAction([article], trigger, false, 'restore');
  }

  async function boostSingle(
    article: RecoveryArticle,
    trigger: HTMLButtonElement,
  ) {
    await performRecoveryAction([article], trigger, false, 'boost');
  }

  async function restoreSelected(trigger: HTMLButtonElement) {
    const chosen = articles
      .filter((article) => selectedIds.has(article.id))
      .slice(0, MAX_BATCH_RESTORE);
    await performRecoveryAction(chosen, trigger, true, 'restore');
  }

  async function boostSelected(trigger: HTMLButtonElement) {
    const chosen = articles
      .filter((article) => selectedIds.has(article.id))
      .slice(0, MAX_BATCH_RESTORE);
    await performRecoveryAction(chosen, trigger, true, 'boost');
  }

  function syncFocusedArticleFromDom(): number {
    const active =
      typeof document !== 'undefined' &&
      document.activeElement instanceof Element
        ? document.activeElement
        : null;
    const cardEl = active?.closest<HTMLElement>('[data-recovery-article-id]');
    const activeId = cardEl?.dataset.recoveryArticleId;
    if (activeId) {
      const domIndex = articles.findIndex((item) => item.id === activeId);
      if (domIndex >= 0) {
        focusedArticleId = activeId;
        return domIndex;
      }
    }
    if (focusedArticleId) {
      const idx = articles.findIndex((item) => item.id === focusedArticleId);
      if (idx >= 0) return idx;
    }
    return -1;
  }

  function handleRecoveryShortcut(event: ShortcutKeyEvent): boolean {
    const allowRepeat =
      !event.shiftKey && (event.key === 'j' || event.key === 'k');
    if (!canTriggerSingleKeyShortcut(event, { allowRepeat })) {
      return false;
    }
    if (event.shiftKey) {
      return false;
    }

    if (event.key === '/') {
      const input = searchInputEl ?? findElementById('recovery-search');
      if (input) {
        event.preventDefault();
        input.focus();
        if (input instanceof HTMLInputElement) {
          input.select();
        }
        return true;
      }
      return false;
    }

    const currentIndex = syncFocusedArticleFromDom();

    if (event.key === 'j' || event.key === 'k') {
      if (articles.length === 0) return false;
      event.preventDefault();
      const nextIndex =
        currentIndex < 0
          ? 0
          : Math.max(
              0,
              Math.min(
                currentIndex + (event.key === 'j' ? 1 : -1),
                articles.length - 1,
              ),
            );
      const targetArticle = articles[nextIndex];
      if (!targetArticle) return false;
      focusedArticleId = targetArticle.id;
      const titleLink = findElementById(`recovery-title-${targetArticle.id}`);
      titleLink?.focus({ preventScroll: true });
      const cardEl =
        typeof document !== 'undefined'
          ? document.getElementById(`recovery-card-${targetArticle.id}`)
          : null;
      cardEl?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      return true;
    }

    if (currentIndex < 0 || !articles[currentIndex]) {
      return false;
    }
    const focusedArticle = articles[currentIndex];

    if (event.key === ' ') {
      const targetEl =
        event.target instanceof Element
          ? event.target
          : typeof document !== 'undefined' &&
              document.activeElement instanceof Element
            ? document.activeElement
            : null;
      if (targetEl?.closest('button')) {
        return false;
      }
      if (batchRestoring || restoring[focusedArticle.id]) {
        return false;
      }
      event.preventDefault();
      const wasSelected = selectedIds.has(focusedArticle.id);
      toggleRowSelection(focusedArticle.id);
      const nowSelected = selectedIds.has(focusedArticle.id);
      if (nowSelected !== wasSelected) {
        statusAnnouncement = nowSelected
          ? `Selected ${focusedArticle.title}.`
          : `Deselected ${focusedArticle.title}.`;
      }
      return true;
    }

    if (event.key === 'o') {
      event.preventDefault();
      void navigateToRecoveryReader(focusedArticle);
      return true;
    }

    if (event.key === 'v') {
      const externalHref = resolveRecoveryExternalUrl(focusedArticle);
      if (!externalHref) return false;
      event.preventDefault();
      window.open(externalHref, '_blank', 'noopener,noreferrer');
      return true;
    }

    if (event.key === 'r') {
      if (batchRestoring || restoring[focusedArticle.id]) return false;
      event.preventDefault();
      void performRecoveryAction([focusedArticle], null, false, 'restore', {
        preferTitleFocus: true,
      });
      return true;
    }

    if (event.key === 'l') {
      if (batchRestoring || restoring[focusedArticle.id]) return false;
      event.preventDefault();
      void performRecoveryAction([focusedArticle], null, false, 'boost', {
        preferTitleFocus: true,
      });
      return true;
    }

    return false;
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
      void (async () => {
        const reconciled = await reconcileRecoveryArticles(kept, {
          knownFeeds,
          reason: activeReason,
          kind: activeKind,
        });
        if (!reconciled.applied || restoreSequence !== requestSequence) return;
        applyRecoveryReconciliationAdjustments(reconciled);
        articles = reconciled.articles;
        statusAnnouncement = buildLoadedAnnouncement(
          reconciled.articles.length,
          false,
        );
        writeRecoveryReaderQueue();
        writeRecoverySnapshot(snapshot.scrollTop, false);
        await restoreRecoveryScrollPosition(snapshot.scrollTop);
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
    const syncBrowserOffline = () => {
      browserOffline =
        typeof navigator !== 'undefined' && navigator.onLine === false;
    };
    syncBrowserOffline();
    const handleOnline = () => {
      syncBrowserOffline();
      if (
        offlineFallback &&
        !browserOffline &&
        !recoveryUnauthorized &&
        !isSessionExpired()
      ) {
        void refreshLiveRecovery({ silent: true });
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
      if (!browserOffline && !recoveryUnauthorized && !isSessionExpired()) {
        void refreshLiveRecovery({ silent: true });
      }
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener(
      OFFLINE_SYNC_RECONCILED_EVENT,
      handleOfflineSyncReconciled,
    );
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
      const activeFilter = {
        reason: selectedReason,
        kind: selectedKind,
      };
      const matchesFilter = matchesActiveRecoveryFilter(
        candidate,
        activeFilter,
      );

      if (existing) {
        const existingMatchedFilter = matchesActiveRecoveryFilter(
          existing,
          activeFilter,
        );
        const classificationChanged =
          effectiveHideReason(existing) !== effectiveHideReason(candidate) ||
          existingMatchedFilter !== matchesFilter;
        if (!matchesQueryAndFeed) {
          selectedIds.delete(updated.id);
          articles = articles.filter((item) => item.id !== updated.id);
          adjustLocalCounts([existing], -1);
          return;
        }
        if (classificationChanged) {
          adjustLocalCounts([existing], -1);
          adjustLocalCounts([candidate], 1);
        }
        if (!matchesFilter) {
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
        if (matchesFilter) {
          articles = [...articles, candidate].sort(compareRecoveryOrder);
        }
      }
    };
    window.addEventListener(
      'feed-me-maybe:offline-article-updated',
      handleOfflineArticleUpdated,
    );
    const unregisterShortcuts = shortcutShell?.registerViewHandler({
      onShortcut: handleRecoveryShortcut,
    });
    return () => {
      unsubscribeSessionAuth();
      unregisterShortcuts?.();
      scrollContainerEl?.removeEventListener('scroll', onScroll);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener(
        OFFLINE_SYNC_RECONCILED_EVENT,
        handleOfflineSyncReconciled,
      );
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
      {#if selectedKind === 'hidden'}
        <button
          type="button"
          data-kind-filter="hidden"
          class="inline-flex items-center gap-1.5 rounded-full border border-secondary-400/45 bg-secondary-500/20 px-3 py-1.5 text-xs font-semibold text-secondary-100 transition"
          aria-pressed={true}
          onclick={(event) =>
            handleReasonChange('actionable', event.currentTarget)}
        >
          <span>Hidden only</span>
        </button>
      {/if}
      {#each REASON_OPTIONS as option (option.value)}
        {@const count = reasonCounts[option.value]}
        {@const isActive =
          selectedKind === null && selectedReason === option.value}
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

  {#if offlineFallback}
    <div
      data-offline-banner
      class="mb-6 flex flex-col gap-3 rounded-2xl border border-secondary-400/30 bg-secondary-500/10 p-4 text-sm text-surface-100 sm:flex-row sm:items-center sm:justify-between"
      role="status"
    >
      <div class="flex flex-wrap items-start gap-3 sm:items-center">
        <span
          class="inline-flex flex-none items-center rounded-full border border-secondary-400/30 bg-secondary-500/20 px-2.5 py-0.5 text-xs font-bold uppercase tracking-wider text-secondary-200"
        >
          Offline cache
        </span>
        <p class="leading-relaxed text-surface-200">
          {#if browserOffline}
            You’re offline. Showing cached recovery items from this device. Live
            restores and preference archiving resume once you reconnect.
          {:else}
            Showing cached recovery items from this device. Live restores and
            preference archiving resume once refreshed.
          {/if}
        </p>
      </div>
      <SpinnerButton
        id="recovery-offline-refresh-button"
        data-offline-refresh
        bind:buttonEl={offlineRefreshButtonEl}
        baseClass="btn preset-tonal inline-flex min-h-11 flex-none items-center justify-center gap-2 self-start sm:self-center"
        busy={refreshingLive}
        label="Refresh live list"
        busyLabel="Refreshing…"
        onclick={(event) =>
          void refreshLiveRecovery({ trigger: event.currentTarget })}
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
  {/if}

  {#if errorMessage && !nextCursor && articles.length === 0}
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
        <SpinnerButton
          id="recovery-retry-button"
          bind:buttonEl={retryRecoveryButtonEl}
          baseClass="btn preset-tonal inline-flex min-h-11 items-center justify-center gap-2"
          busy={loading}
          label="Try again"
          busyLabel="Retrying…"
          onclick={(event) => void retryRecovery(event.currentTarget)}
        />
      </div>
    </div>
  {:else if loading || (loadingMore && articles.length === 0)}
    <LoadingState
      label="Loading recovery list"
      announce={false}
      class="glass-card flex min-h-48 items-center justify-center p-8"
    >
      <div
        class="h-8 w-8 animate-spin rounded-full border-2 border-secondary-400 border-t-transparent"
      ></div>
    </LoadingState>
  {:else if articles.length === 0}
    {@const emptyState = describeRecoveryEmptyState({
      nextCursor,
      selectedReason,
      selectedKind,
      selectedFeedId,
      appliedQuery,
      hideOnOpenCount: reasonCounts.hide_on_open,
    })}
    <div
      bind:this={emptyStateEl}
      data-recovery-empty-state
      tabindex="-1"
      class="glass-card p-10 text-center focus:outline-none"
    >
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

          <div class="flex flex-wrap items-center gap-2">
            <button
              id="batch-boost-button"
              bind:this={batchBoostButtonEl}
              type="button"
              class="inline-flex items-center gap-2 rounded-sm border border-primary-500/30 bg-primary-500/10 px-3.5 py-2 text-sm font-semibold text-white transition hover:border-primary-400/60 hover:bg-primary-500/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400/60 {isBatchRestoreInactive
                ? 'cursor-not-allowed'
                : ''}"
              aria-busy={batchRestoring && batchActionType === 'boost'}
              aria-disabled={isBatchRestoreInactive}
              title="Restore selected articles and strongly boost relevance"
              onclick={(event) => {
                if (guardAriaDisabledClick(event, isBatchRestoreInactive))
                  return;
                void boostSelected(event.currentTarget);
              }}
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                aria-hidden="true"
                class={isBatchRestoreInactive ? 'opacity-65' : undefined}
              >
                <path
                  d="m12 2 2.9 6.2L21 10l-6 3.8L16.7 20 12 16.7 7.3 20 8 13.8 2 10l6.1-1.8Z"
                />
              </svg>
              <span class={isBatchRestoreInactive ? 'opacity-65' : undefined}>
                {#if batchRestoring && batchActionType === 'boost'}
                  Boosting {batchActionPendingCount}…
                {:else if pendingFilteredSelectedCount > 0}
                  Keep &amp; boost ({pendingFilteredSelectedCount})
                {:else}
                  Keep &amp; boost
                {/if}
              </span>
            </button>

            <button
              id="batch-restore-button"
              bind:this={batchRestoreButtonEl}
              type="button"
              class="btn preset-filled-secondary-500 text-sm {isBatchRestoreInactive
                ? 'cursor-not-allowed'
                : ''}"
              aria-busy={batchRestoring && batchActionType === 'restore'}
              aria-disabled={isBatchRestoreInactive}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, isBatchRestoreInactive))
                  return;
                void restoreSelected(event.currentTarget);
              }}
            >
              <span class={isBatchRestoreInactive ? 'opacity-65' : undefined}>
                {#if batchRestoring && batchActionType === 'restore'}
                  Restoring {batchActionPendingCount}…
                {:else if pendingFilteredSelectedCount > 0}
                  Restore selected ({pendingFilteredSelectedCount})
                {:else}
                  Restore selected
                {/if}
              </span>
            </button>
          </div>
        </div>
      </div>

      <div class="space-y-3">
        {#each articles as article (article.id)}
          {@const reason = effectiveHideReason(article)}
          {@const badge = reasonBadge(reason)}
          {@const isSelected = selectedIds.has(article.id)}
          {@const isFocused = focusedArticleId === article.id}
          {@const isRowPending =
            Boolean(restoring[article.id]) || batchRestoring}
          {@const isCheckboxInactive =
            isRowPending || (!isSelected && selectedCount >= MAX_BATCH_RESTORE)}
          {@const isRowBoosting =
            Boolean(restoring[article.id]) &&
            restoringActionById[article.id] === 'boost'}
          {@const isRowRestoring =
            Boolean(restoring[article.id]) &&
            restoringActionById[article.id] !== 'boost'}
          {@const externalHref = resolveRecoveryExternalUrl(article)}
          {@const authorLabel = article.author?.trim() || ''}
          {@const summaryText = article.summary?.trim() || ''}
          <article
            id="recovery-card-{article.id}"
            data-recovery-article-id={article.id}
            onfocusin={() => {
              focusedArticleId = article.id;
            }}
            class="glass-card flex scroll-mt-28 flex-col gap-4 p-4 transition md:flex-row md:items-center md:justify-between md:p-5 {isSelected
              ? 'border-secondary-400/40 bg-secondary-500/[0.06]'
              : ''} {isFocused ? 'ring-1 ring-primary-400/45' : ''}"
          >
            <div class="flex min-w-0 items-start gap-3.5">
              <div class="pt-0.5">
                <input
                  id="select-{article.id}"
                  type="checkbox"
                  class="checkbox h-4 w-4 scroll-mt-28"
                  checked={isSelected}
                  aria-disabled={isCheckboxInactive}
                  aria-label="Select {article.title}"
                  onclick={(event) => {
                    guardAriaDisabledClick(event, isCheckboxInactive);
                  }}
                  onkeydown={(event) => {
                    if (
                      guardAriaDisabledKeydown(event, isCheckboxInactive, {
                        keys: [' ', 'Spacebar'],
                      })
                    ) {
                      return;
                    }
                    if (
                      (event.key === 'r' || event.key === 'l') &&
                      !event.defaultPrevented &&
                      !event.repeat &&
                      !event.altKey &&
                      !event.ctrlKey &&
                      !event.metaKey &&
                      !event.shiftKey &&
                      !event.isComposing &&
                      getSingleKeyShortcutsEnabled() &&
                      !isModalTargetOrOpen(event.target)
                    ) {
                      if (batchRestoring || restoring[article.id]) return;
                      event.preventDefault();
                      void performRecoveryAction(
                        [article],
                        event.currentTarget,
                        false,
                        event.key === 'r' ? 'restore' : 'boost',
                        { preferTitleFocus: true },
                      );
                    }
                  }}
                  onchange={(event) => {
                    if (isCheckboxInactive) {
                      event.currentTarget.checked = isSelected;
                      return;
                    }
                    toggleRowSelection(article.id);
                  }}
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
                  {#if authorLabel}
                    <span>·</span>
                    <span data-recovery-author>{authorLabel}</span>
                  {/if}
                  <span>·</span>
                  <span>{relativeTime(article.stateChangedAt)}</span>
                </div>
                <a
                  id="recovery-title-{article.id}"
                  class="block font-semibold text-surface-100 no-underline transition hover:text-primary-300"
                  href={recoveryArticleHref(article.id)}
                  onfocus={() => {
                    focusedArticleId = article.id;
                  }}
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
                {#if summaryText}
                  <p
                    data-recovery-summary
                    class="mt-1.5 line-clamp-2 text-sm leading-relaxed text-surface-300"
                  >
                    {summaryText}
                  </p>
                {/if}
                {#if reason === 'preference_model' && article.matchedFeatures?.length}
                  <AutoHideAttribution
                    features={article.matchedFeatures}
                    {archivingPrefId}
                    offline={offlineFallback}
                    onArchive={(feature, trigger) =>
                      void archivePreferenceFeature(
                        feature,
                        article.id,
                        trigger,
                      )}
                  />
                {/if}
                {#if externalHref}
                  <div class="mt-2 flex flex-wrap items-center gap-3 text-xs">
                    <a
                      href={externalHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label="Open source for {article.title}"
                      class="inline-flex min-h-6 items-center gap-1 py-0.5 text-primary-300 underline decoration-primary-400/30 underline-offset-2 hover:text-primary-200"
                    >
                      <span>Open source</span><span aria-hidden="true">↗</span>
                    </a>
                  </div>
                {/if}
              </div>
            </div>

            <div
              class="flex shrink-0 flex-wrap items-center gap-2 pl-7 md:pl-0"
            >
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
              {#if reason === 'preference_model'}
                <button
                  type="button"
                  id="boost-{article.id}"
                  class="inline-flex items-center gap-2 rounded-sm border px-3.5 py-2 text-sm font-semibold text-white transition hover:border-primary-400/60 hover:bg-primary-500/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400/60 {article.thumbsUp
                    ? 'border-primary-500/40 bg-primary-500/20 shadow-[0_0_0_1px_rgba(59,130,246,0.2)]'
                    : 'border-primary-500/20 bg-primary-500/10'} {isRowPending
                    ? 'cursor-not-allowed'
                    : ''}"
                  aria-label={isRowBoosting
                    ? `Boosting… ${article.title}`
                    : `Keep & boost ${article.title}`}
                  aria-busy={isRowBoosting}
                  aria-disabled={isRowPending}
                  title="Restore to feeds and strongly boost relevance"
                  onclick={(event) => {
                    if (guardAriaDisabledClick(event, isRowPending)) return;
                    void boostSingle(article, event.currentTarget);
                  }}
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="13"
                    height="13"
                    viewBox="0 0 24 24"
                    fill={article.thumbsUp ? 'currentColor' : 'none'}
                    stroke="currentColor"
                    stroke-width="2"
                    aria-hidden="true"
                    class={isRowPending ? 'opacity-65' : undefined}
                  >
                    <path
                      d="m12 2 2.9 6.2L21 10l-6 3.8L16.7 20 12 16.7 7.3 20 8 13.8 2 10l6.1-1.8Z"
                    />
                  </svg>
                  <span class={isRowPending ? 'opacity-65' : undefined}>
                    {isRowBoosting ? 'Boosting…' : 'Keep & boost'}
                  </span>
                </button>
              {/if}
              <button
                type="button"
                class="btn preset-filled-secondary-500 {isRowPending
                  ? 'cursor-not-allowed'
                  : ''}"
                id="restore-{article.id}"
                aria-label={isRowRestoring
                  ? `Restoring… ${article.title}`
                  : `Restore ${article.title}`}
                aria-busy={isRowRestoring}
                aria-disabled={isRowPending}
                onclick={(event) => {
                  if (guardAriaDisabledClick(event, isRowPending)) return;
                  void restoreSingle(article, event.currentTarget);
                }}
              >
                <span class={isRowPending ? 'opacity-65' : undefined}>
                  {isRowRestoring ? 'Restoring…' : 'Restore'}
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
      onActivate={async (button) => {
        await loadRecovery({ append: true, trigger: button });
      }}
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
