<script lang="ts">
  import { getContext, onMount, tick } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { fade, fly } from 'svelte/transition';
  import { refreshAll } from '$app/navigation';
  import { page } from '$app/state';
  import { isArticleSnoozed } from '#lib/article-snooze.ts';
  import { normalizeCategory, normalizeCategoryKey } from '#lib/category.ts';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import {
    createOpmlImportController,
    type OpmlImportPreviewState,
  } from '#lib/client/opml-import.ts';
  import {
    clearSessionExpired,
    markSessionExpired,
    subscribeSessionAuth,
  } from '#lib/client/session-auth.ts';
  import { buildLoginHref } from '#lib/redirect.ts';
  import {
    buildSubscribeBookmarkletHref,
    extractInitialSubscribeUrl,
    stripFeedHandoffParams,
  } from '#lib/share-target.ts';
  import FeedConfirmDialog from '#lib/components/FeedConfirmDialog.svelte';
  import FeedIcon from '#lib/components/FeedIcon.svelte';
  import BatchUrlImportPanel from '#lib/components/BatchUrlImportPanel.svelte';
  import OpmlImportPreviewModal from '#lib/components/OpmlImportPreviewModal.svelte';
  import OpmlImportSummary from '#lib/components/OpmlImportSummary.svelte';
  import SpinnerButton from '#lib/components/SpinnerButton.svelte';
  import { isConfigSuspendedReason } from '#lib/redirect-banner.ts';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import {
    FEED_SNOOZE_PRESETS,
    formatSnoozedUntil,
    isFeedSnoozed,
  } from '#lib/feed-snooze.ts';
  import {
    buildOpmlExportHref,
    cancelFeedSync,
    formatSavedBookmarkDeleteWarning,
    isErroredFeed,
    resolveFeedDisplayStatus,
    retryFailedCrawls,
    syncFeed,
    syncFeeds,
    type OpmlImportResult,
  } from '#lib/feeds.ts';
  import {
    getCachedArticles,
    getCachedLayoutFeedSummary,
    hasSyntheticOfflineFallback,
    syncOfflineFeedAction,
    type CachedLayoutFeedSummary,
    type OfflineArticle,
    type ReconcileCachedFeedAction,
  } from '#lib/offline/index.ts';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import {
    createFocusGuard,
    findElementById,
    focusElement,
    focusFirstAvailable,
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
    isFocusWithin,
  } from '#lib/utils/focus.ts';
  import {
    canTriggerSingleKeyShortcut,
    hasShortcutModifiers,
    isEditableTarget,
    isModalTargetOrOpen,
    SHORTCUT_SHELL_CONTEXT_KEY,
    type ShortcutShellContext,
  } from '#lib/utils/keyboard-shortcuts.ts';
  import {
    applyFeedStateMutationToFeeds,
    completeFeedStateMutation,
    emitFeedStateMutation,
    type FeedStateMutation,
    previewClearCategorySavedSearches,
    removeSidebarCategory,
    renameSidebarCategory,
    SHELL_FEED_STATE_CONTEXT_KEY,
    type ShellFeedStateContext,
  } from '#lib/utils/sidebar-state.ts';

  type Feed = {
    id: string;
    url: string;
    title?: string | null;
    category?: string | null;
    icon_url?: string | null;
    source_type?: string | null;
    webhook_token_prefix?: string | null;
    enabled: boolean | number;
    snoozed_until?: number | null;
    error_count: number;
    poll_suspended_reason?: string | null;
    last_http_status?: number | null;
    redirected_from_url?: string | null;
    last_fetch_status?: string | null;
    last_fetch_at?: number | null;
    last_success_at?: number | null;
    last_error?: string | null;
    health_status?: string;
    health_stale?: boolean;
    crawl_failure_count?: number;
    crawl_pending_count?: number;
    last_crawl_error?: string | null;
    unread_count: number;
    saved_count?: number;
    visible_count: number;
    auth_username?: string | null;
    has_auth_password?: boolean;
    auth_password_unreadable?: boolean;
    has_cookie_header?: boolean;
    cookie_header_unreadable?: boolean;
    has_custom_headers?: boolean;
    custom_headers_unreadable?: boolean;
    custom_header_names?: string[];
    user_agent?: string | null;
    total_items?: number;
    last_published_at?: number | null;
    last_activity_at?: number | null;
    last_activity_undated?: boolean;
    posts_30d?: number;
    tracked_30d?: number;
    posts_per_week?: number;
    read_count_30d?: number;
    read_rate_30d?: number | null;
    hidden_count_30d?: number;
    hidden_rate_30d?: number;
    is_dormant?: boolean;
    effective_poll_interval_mins?: number;
    quiet_backoff_multiplier?: number;
  };

  type StatusFilter =
    'all' | 'active' | 'dormant' | 'suspended' | 'paused' | 'errored';
  type FeedSort =
    | 'category'
    | 'unread'
    | 'read_rate'
    | 'errors'
    | 'oldest_post'
    | 'volume'
    | 'noise'
    | 'last_sync';

  const MIN_READ_RATE_SAMPLE = 3;

  const SORT_OPTIONS: Array<{ value: FeedSort; label: string }> = [
    { value: 'category', label: 'Category' },
    { value: 'unread', label: 'Unread' },
    { value: 'read_rate', label: 'Lowest read rate' },
    { value: 'errors', label: 'Errors' },
    { value: 'oldest_post', label: 'Oldest post' },
    { value: 'volume', label: 'Volume' },
    { value: 'noise', label: 'Noise' },
    { value: 'last_sync', label: 'Last sync' },
  ];

  type SavedSearchSummary = {
    id: string;
    name: string;
    query: string;
    sort?: 'relevance' | 'recent' | 'oldest';
    pinned?: boolean;
  };

  type OpmlSubscriptionItem = {
    id: string;
    url: string;
    title: string;
    category: string;
    last_synced_at: number | null;
    etag: string | null;
    last_modified: string | null;
    last_error: string;
    enabled: boolean;
    created_at: number;
    updated_at: number;
  };

  type UngroupCategoryConfirmation = {
    category: string;
    totalCount: number;
    visibleCount: number;
    updated: Array<{ search: SavedSearchSummary; nextQuery: string }>;
    deleted: SavedSearchSummary[];
  };

  let {
    data,
  }: {
    data: {
      feeds: Feed[];
      opmlSubscriptions?: OpmlSubscriptionItem[];
      userId?: string | null;
      offlineFallback?: boolean;
      savedSearches?: SavedSearchSummary[];
      initialSubscribeUrl?: string;
    };
  } = $props();
  let query = $state('');
  let statusFilter = $state<StatusFilter>('all');
  let sortBy = $state<FeedSort>('category');
  let selectedIds = $state<string[]>([]);
  let batchCategory = $state('');
  let batchPending = $state(false);
  let confirmingBatchDelete = $state(false);
  let feedsHeadingEl = $state<HTMLHeadingElement | null>(null);
  let searchInputEl = $state<HTMLInputElement | null>(null);
  let selectShownButtonEl = $state<HTMLButtonElement | null>(null);
  let importOpmlButtonEl = $state<HTMLButtonElement | null>(null);
  let remoteOpmlUrl = $state('');
  let remoteOpmlInputEl = $state<HTMLInputElement | null>(null);
  let remoteOpmlSubmitEl = $state<HTMLButtonElement | null>(null);
  let remoteOpmlFollowEl = $state<HTMLButtonElement | null>(null);
  let exportMenuOpen = $state(false);
  let exportMenuStatus = $state<'active' | 'all'>('active');
  let exportMenuContainerEl = $state<HTMLDivElement | null>(null);
  let exportMenuTriggerEl = $state<HTMLButtonElement | null>(null);
  let bulkActionsEl = $state<HTMLDivElement | null>(null);
  let batchConfirmDialogEl = $state<HTMLDivElement | null>(null);
  let batchDeleteButtonEl = $state<HTMLButtonElement | null>(null);
  let importingOpml = $state(false);
  let followingOpmlUrl = $state(false);
  let opmlSubOverrides = $state<OpmlSubscriptionItem[] | null>(null);
  let syncingOpmlSubId = $state<string | null>(null);
  let togglingOpmlSubId = $state<string | null>(null);
  let deletingOpmlSubId = $state<string | null>(null);
  let opmlSubStatusMessages = $state<Record<string, string>>({});
  const effectiveOpmlSubscriptions = $derived(
    opmlSubOverrides ?? data.opmlSubscriptions ?? [],
  );
  let opmlImportResult = $state<OpmlImportResult | null>(null);
  let opmlImportError = $state('');
  let opmlErrorsOpen = $state(false);
  let opmlErrorsDetailsEl = $state<HTMLDetailsElement | null>(null);
  let showCreateWebhook = $state(false);
  let webhookFeedTitle = $state('');
  let webhookFeedCategory = $state('');
  let creatingWebhookFeed = $state(false);
  let createWebhookError = $state('');
  let createdWebhookResult = $state<{
    feedId: string;
    title: string;
    webhookUrl: string;
    tokenPrefix: string;
  } | null>(null);
  let copiedCreatedWebhookUrl = $state(false);
  let editingCategoryFeedId = $state<string | null>(null);
  let editingCategoryValue = $state('');
  let savingCategory = $state(false);
  let retryingCrawlFeedId = $state<string | null>(null);
  let refreshingFeedId = $state<string | null>(null);
  let togglingFeedId = $state<string | null>(null);
  let snoozingFeedId = $state<string | null>(null);
  let snoozeMenuFeedId = $state<string | null>(null);
  let snoozeOverrides = $state<Record<string, number | null>>({});
  let renamingGroupCategory = $state<string | null>(null);
  let renamingGroupValue = $state('');
  let groupActionPending = $state<string | null>(null);
  let confirmingUngroupCategory = $state<UngroupCategoryConfirmation | null>(
    null,
  );
  let ungroupConfirmDialogEl = $state<HTMLDivElement | null>(null);

  let sessionExpired = $state(false);
  const signInHref = $derived(
    buildLoginHref(
      typeof window !== 'undefined' && window.location?.pathname
        ? `${window.location.pathname}${window.location.search || ''}${window.location.hash || ''}`
        : '/feeds',
    ),
  );

  const shortcutShell = getContext<ShortcutShellContext | undefined>(
    SHORTCUT_SHELL_CONTEXT_KEY,
  );

  let handledInitialSubscribeUrl = false;
  let offlineHandoffDismissed = $state(false);
  let offlineHandoffFallbackUrl = $state('');

  let copiedBookmarklet = $state(false);
  let copiedBookmarkletTimer: ReturnType<typeof setTimeout> | null = null;

  function getPageOrigin(): string {
    try {
      return page.url?.origin ?? '';
    } catch {
      return '';
    }
  }

  const subscribeBookmarkletHref = $derived(
    buildSubscribeBookmarkletHref(getPageOrigin()) ||
      (typeof window !== 'undefined'
        ? buildSubscribeBookmarkletHref(window.location?.origin ?? '')
        : ''),
  );

  function markBookmarkletCopied() {
    copiedBookmarklet = true;
    if (copiedBookmarkletTimer) {
      clearTimeout(copiedBookmarkletTimer);
    }
    copiedBookmarkletTimer = setTimeout(() => {
      copiedBookmarklet = false;
      copiedBookmarkletTimer = null;
    }, 2500);
    addToast(
      'Bookmarklet copied. Create a new bookmark and paste it as the URL.',
      'success',
    );
  }

  function handleBookmarkletClick(event: MouseEvent) {
    event.preventDefault();
    addToast(
      'Drag "Subscribe in Feed Me Maybe" to your bookmarks bar, or use Copy bookmarklet.',
      'info',
    );
  }

  async function copySubscribeBookmarklet(): Promise<void> {
    if (!subscribeBookmarkletHref) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(subscribeBookmarkletHref);
        markBookmarkletCopied();
        return;
      } catch {
        // Fall through to document copy fallback.
      }
    }
    if (typeof document === 'undefined') {
      addToast(
        'Could not copy bookmarklet. Drag the link to your bookmarks bar instead.',
        'error',
      );
      return;
    }
    try {
      const textarea = document.createElement('textarea');
      textarea.value = subscribeBookmarkletHref;
      textarea.setAttribute('readonly', 'true');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select?.();
      const copied = document.execCommand?.('copy') ?? false;
      document.body.removeChild(textarea);
      if (copied) {
        markBookmarkletCopied();
        return;
      }
    } catch {
      // Fall through to error toast below.
    }
    addToast(
      'Could not copy bookmarklet. Drag the link to your bookmarks bar instead.',
      'error',
    );
  }

  function stripHandoffParamsFromLocation() {
    if (typeof window === 'undefined') return;
    try {
      const currentUrl = new URL(window.location.href);
      if (stripFeedHandoffParams(currentUrl.searchParams)) {
        window.history?.replaceState?.(
          window.history.state,
          '',
          `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`,
        );
      }
    } catch {
      // Ignore restricted history environments.
    }
  }

  function reloadForOfflineHandoff() {
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  }

  function dismissOfflineHandoffNotice() {
    offlineHandoffDismissed = true;
    offlineHandoffFallbackUrl = '';
    stripHandoffParamsFromLocation();
    void tick().then(() => {
      focusElement(feedsHeadingEl);
    });
  }

  onMount(() => {
    const unsubscribeSessionAuth = subscribeSessionAuth((expired) => {
      sessionExpired = expired;
    });
    const initialSubscribeUrl = data.initialSubscribeUrl?.trim() ?? '';
    const offlineHandoff = isFallbackData || isOffline();
    if (offlineHandoff) {
      if (!initialSubscribeUrl && typeof window !== 'undefined') {
        try {
          const currentUrl = new URL(window.location.href);
          const extracted = extractInitialSubscribeUrl(currentUrl.searchParams);
          if (extracted) {
            offlineHandoffFallbackUrl = extracted;
          }
        } catch {
          // Ignore restricted URL environments.
        }
      }
    } else {
      if (initialSubscribeUrl && !handledInitialSubscribeUrl) {
        handledInitialSubscribeUrl = true;
        openAddFeed?.(initialSubscribeUrl);
      }
      stripHandoffParamsFromLocation();
    }
    const unregisterShortcuts = shortcutShell?.registerViewHandler({
      onShortcut: (event) => {
        if (
          event.key !== '/' ||
          event.shiftKey ||
          !canTriggerSingleKeyShortcut(event)
        ) {
          return false;
        }
        if (searchInputEl) {
          event.preventDefault();
          searchInputEl.focus();
          searchInputEl.select();
          return true;
        }
        return false;
      },
    });
    return () => {
      if (copiedBookmarkletTimer) {
        clearTimeout(copiedBookmarkletTimer);
        copiedBookmarkletTimer = null;
      }
      unsubscribeSessionAuth();
      unregisterShortcuts?.();
    };
  });
  type PendingLocalFeedMutation = {
    id: number;
    mutation: FeedStateMutation;
    baseFeedsRef: Feed[];
    pruneOnNextServerData: boolean;
  };
  let pendingFeedMutations = $state.raw<PendingLocalFeedMutation[]>([]);
  let lastObservedServerFeeds: Feed[] | undefined = undefined;
  let lastSelectionFilterQuery = '';
  let lastSelectionFilterStatus: StatusFilter = 'all';

  const shellFeedState = getContext<ShellFeedStateContext | undefined>(
    SHELL_FEED_STATE_CONTEXT_KEY,
  );
  const availableSavedSearches = $derived<readonly SavedSearchSummary[]>(
    shellFeedState?.getSavedSearches() ?? data.savedSearches ?? [],
  );
  const offlineScope = $derived(
    shellFeedState?.getUserId() || String(data.userId || 'admin'),
  );
  const openAddFeed = getContext<((initialUrl?: string) => void) | undefined>(
    'openAddFeed',
  );

  async function handleRetryFeedCrawls(
    feedId: string,
    triggerEl?: HTMLElement | null,
  ) {
    if (retryingCrawlFeedId) return;
    const focusGuard = createFocusGuard(triggerEl);
    retryingCrawlFeedId = feedId;
    try {
      const queued = await retryFailedCrawls({ feedId });
      if (queued !== false) {
        try {
          await refreshAll();
        } catch {
          // Preserve retry toast if background reload fails.
        }
      }
    } finally {
      retryingCrawlFeedId = null;
      await tick();
      focusGuard.retain([
        () => findElementById(`feed-card-link-${feedId}`),
        () => searchInputEl,
        () => feedsHeadingEl,
      ]);
    }
  }

  async function handleRefreshFeed(feed: Feed, triggerEl?: HTMLElement | null) {
    if (
      !feed.enabled ||
      isConfigSuspendedFeed(feed) ||
      refreshingFeedId !== null ||
      refreshingAllFeeds ||
      isFeedMutationBusy()
    ) {
      return;
    }
    const focusGuard = createFocusGuard(triggerEl);
    refreshingFeedId = feed.id;
    try {
      const outcome = await syncFeed(feed.id);
      if (outcome !== false && outcome !== 'canceled') {
        try {
          await refreshAll();
        } catch {
          // Preserve refresh toast if background reload fails.
        }
      }
    } finally {
      refreshingFeedId = null;
      await tick();
      focusGuard.retain([
        () => findElementById(`feed-refresh-${feed.id}`),
        () => findElementById(`feed-card-link-${feed.id}`),
        () => searchInputEl,
        () => feedsHeadingEl,
      ]);
    }
  }

  async function handleToggleFeedEnabled(
    feed: Feed,
    triggerEl?: HTMLElement | null,
  ) {
    if (isFeedMutationBusy()) return;
    const focusGuard = createFocusGuard(triggerEl);
    const nextEnabled = !feed.enabled;
    const label = feedLabel(feed);
    const offlineMessage = nextEnabled
      ? 'Cannot resume feed while offline. Reconnect and try again.'
      : 'Cannot pause feed while offline. Reconnect and try again.';
    const restoreTargets = [
      () => findElementById(`feed-toggle-enabled-${feed.id}`),
      () => findElementById(`feed-card-link-${feed.id}`),
      () => searchInputEl,
      () => feedsHeadingEl,
    ];
    if (
      await blockOfflineFeedMutation(offlineMessage, focusGuard, restoreTargets)
    ) {
      return;
    }

    let updated = false;
    let mutationId: number | null = null;
    togglingFeedId = feed.id;
    try {
      await requestFeedMutationJson(
        `/api/feeds/${feed.id}`,
        'PATCH',
        { enabled: nextEnabled },
        nextEnabled ? 'Failed to resume feed' : 'Failed to pause feed',
      );
      mutationId = beginLocalFeedMutation({
        type: 'set_enabled',
        feedIds: [feed.id],
        enabled: nextEnabled,
      });
      if (!nextEnabled) {
        cancelFeedSync([feed.id]);
      }
      await syncOfflineFeedsBestEffort(
        [feed.id],
        { type: 'update', enabled: nextEnabled },
        { resumed: nextEnabled },
      );
      addToast(nextEnabled ? `Resumed ${label}` : `Paused ${label}`, 'success');
      updated = true;
    } catch (error) {
      addToast(
        formatFeedMutationError(
          error,
          nextEnabled ? 'Failed to resume feed' : 'Failed to pause feed',
          offlineMessage,
        ),
        'error',
      );
    } finally {
      togglingFeedId = null;
    }

    if (updated) {
      await refreshFeedsAfterMutation(mutationId);
    }

    await tick();
    focusGuard.restore(restoreTargets);
  }

  async function handleSnoozeFeed(
    feed: Feed,
    durationMs: number | null,
    presetLabel?: string,
    triggerEl?: HTMLElement | null,
  ) {
    if (isFeedMutationBusy()) return;
    const focusGuard = createFocusGuard(triggerEl);
    const label = feedLabel(feed);
    const isUnsnooze = durationMs === null;
    const nextSnoozedUntil = isUnsnooze ? null : Date.now() + durationMs;
    const offlineMessage = isUnsnooze
      ? 'Cannot unsnooze feed while offline. Reconnect and try again.'
      : 'Cannot snooze feed while offline. Reconnect and try again.';
    const restoreTargets = [
      () =>
        findElementById(
          isUnsnooze ? `feed-snooze-${feed.id}` : `feed-unsnooze-${feed.id}`,
        ),
      () => findElementById(`feed-card-link-${feed.id}`),
      () => searchInputEl,
      () => feedsHeadingEl,
    ];
    if (
      await blockOfflineFeedMutation(offlineMessage, focusGuard, restoreTargets)
    ) {
      return;
    }

    let updated = false;
    snoozingFeedId = feed.id;
    try {
      const result = (await requestFeedMutationJson(
        `/api/feeds/${feed.id}`,
        'PATCH',
        { snoozed_until: nextSnoozedUntil },
        isUnsnooze ? 'Failed to unsnooze feed' : 'Failed to snooze feed',
      )) as { feed?: { snoozed_until?: number | null } } | null;
      const persistedSnoozedUntil =
        result?.feed && 'snoozed_until' in result.feed
          ? (result.feed.snoozed_until ?? null)
          : nextSnoozedUntil;
      snoozeOverrides = {
        ...snoozeOverrides,
        [feed.id]: persistedSnoozedUntil,
      };
      if (snoozeMenuFeedId === feed.id) {
        snoozeMenuFeedId = null;
      }
      await syncOfflineFeedsBestEffort(
        [feed.id],
        {
          type: 'update',
          enabled: Boolean(feed.enabled),
          snoozedUntil: persistedSnoozedUntil,
        },
        { unsnoozed: isUnsnooze },
      );
      addToast(
        isUnsnooze
          ? `Unsnoozed ${label}`
          : `Snoozed ${label} for ${presetLabel ?? 'selected duration'}`,
        'success',
      );
      updated = true;
    } catch (error) {
      addToast(
        formatFeedMutationError(
          error,
          isUnsnooze ? 'Failed to unsnooze feed' : 'Failed to snooze feed',
          offlineMessage,
        ),
        'error',
      );
    } finally {
      snoozingFeedId = null;
    }

    if (updated) {
      await refreshFeedsAfterMutation();
    }

    await tick();
    focusGuard.restore(restoreTargets);
  }

  let refreshingAllFeeds = $state(false);

  async function handleRefreshAllFeeds(trigger?: HTMLElement | null) {
    if (
      refreshingAllFeeds ||
      refreshingFeedId !== null ||
      isFeedMutationBusy() ||
      isOffline()
    ) {
      return;
    }
    const focusGuard = createFocusGuard(trigger);
    refreshingAllFeeds = true;
    try {
      const ok = await syncFeeds();
      if (ok) {
        try {
          await refreshAll();
        } catch {
          // Preserve sync toast if background reload fails.
        }
      }
    } catch {
      // Ensure unexpected sync rejections do not prevent focus restoration.
    } finally {
      refreshingAllFeeds = false;
      await tick();
      focusGuard.retain([() => feedsHeadingEl, () => searchInputEl]);
    }
  }

  function isOffline(): boolean {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  }

  type HydratableFeedInput = Partial<Feed> & { id: string };

  let cachedLayoutSummary = $state<CachedLayoutFeedSummary | null>(null);
  let cachedOfflineArticles = $state.raw<OfflineArticle[]>([]);
  const isFallbackData = $derived(hasSyntheticOfflineFallback(data));
  const shouldUseOfflineFeedShelf = $derived(isFallbackData || isOffline());
  const preservedOfflineSubscribeUrl = $derived(
    !offlineHandoffDismissed && shouldUseOfflineFeedShelf
      ? data.initialSubscribeUrl?.trim() || offlineHandoffFallbackUrl
      : '',
  );

  $effect(() => {
    if (
      typeof window === 'undefined' ||
      data.feeds.length > 0 ||
      !shouldUseOfflineFeedShelf
    ) {
      return;
    }
    const scope = String(data.userId || shellFeedState?.getUserId() || 'admin');
    let cancelled = false;
    if ((shellFeedState?.getFeeds().length ?? 0) === 0) {
      void getCachedLayoutFeedSummary(scope)
        .then((summary) => {
          if (!cancelled && summary) {
            cachedLayoutSummary = summary;
          }
        })
        .catch(() => undefined);
    }
    void getCachedArticles(scope, { limit: 500 })
      .then((articles) => {
        if (!cancelled && Array.isArray(articles)) {
          cachedOfflineArticles = articles;
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  });

  function groupDomKey(category: string): string {
    return encodeURIComponent(category);
  }

  const baseFeeds = $derived.by((): Feed[] => {
    if (data.feeds.length > 0 || !shouldUseOfflineFeedShelf) {
      return data.feeds;
    }
    const shellFeeds = shellFeedState?.getFeeds() ?? [];
    const sourceFeeds: readonly HydratableFeedInput[] =
      shellFeeds.length > 0 ? shellFeeds : (cachedLayoutSummary?.feeds ?? []);

    const byId: Record<string, Feed> = Object.create(null);
    const orderedIds: string[] = [];

    for (const feed of sourceFeeds) {
      const enabled = feed.enabled ?? 1;
      const isPaused = enabled === false || enabled === 0;
      const pollSuspendedReason = feed.poll_suspended_reason ?? null;
      const derivedHealthStatus =
        feed.health_status ??
        (isPaused
          ? 'disabled'
          : pollSuspendedReason?.trim()
            ? 'suspended'
            : undefined);
      byId[feed.id] = {
        id: feed.id,
        url: feed.url ?? '',
        title: feed.title ?? null,
        category: feed.category ?? null,
        icon_url: feed.icon_url ?? null,
        enabled,
        error_count: Number(feed.error_count ?? 0),
        poll_suspended_reason: pollSuspendedReason,
        last_http_status: feed.last_http_status ?? null,
        redirected_from_url: feed.redirected_from_url ?? null,
        last_fetch_status: feed.last_fetch_status ?? null,
        last_fetch_at: feed.last_fetch_at ?? null,
        last_error: feed.last_error ?? null,
        health_status: derivedHealthStatus,
        health_stale: feed.health_stale,
        unread_count: Number(feed.unread_count ?? 0),
        saved_count: Number(feed.saved_count ?? 0),
        visible_count: Number(feed.visible_count ?? feed.unread_count ?? 0),
      };
      orderedIds.push(feed.id);
    }

    for (const article of cachedOfflineArticles) {
      const feedId = article.feed_id?.trim();
      if (!feedId || article.feed_url === 'internal://saved-pages') continue;
      const existing = byId[feedId];
      const isSaved = Boolean(article.saved);
      const isUnreadVisible =
        !article.read &&
        !article.hidden &&
        !article.rejected &&
        !article.thumbs_down &&
        !article.cleared_at &&
        !isArticleSnoozed(article.snoozed_until);
      if (existing) {
        if (!existing.url && article.feed_url) {
          existing.url = article.feed_url;
        }
        if (isSaved) {
          existing.saved_count = Number(existing.saved_count ?? 0) + 1;
        }
        continue;
      }
      const enabled =
        article.feed_enabled === false || article.feed_enabled === 0 ? 0 : 1;
      byId[feedId] = {
        id: feedId,
        url: article.feed_url ?? '',
        title: article.feed_title ?? null,
        category: article.feed_category ?? null,
        icon_url: null,
        enabled,
        error_count: 0,
        last_fetch_status: null,
        last_fetch_at: null,
        last_error: null,
        health_status: enabled === 0 ? 'disabled' : undefined,
        unread_count: isUnreadVisible ? 1 : 0,
        saved_count: isSaved ? 1 : 0,
        visible_count: isUnreadVisible ? 1 : 0,
      };
      orderedIds.push(feedId);
    }

    if (orderedIds.length === 0) {
      return data.feeds;
    }
    return orderedIds.map((id) => byId[id]);
  });

  const effectiveFeeds = $derived.by(() => {
    let current: Feed[] = baseFeeds;
    for (const entry of pendingFeedMutations) {
      current = applyFeedStateMutationToFeeds(current, entry.mutation).map(
        (feed) => {
          if (
            entry.mutation.type !== 'set_enabled' ||
            !entry.mutation.feedIds.includes(feed.id)
          ) {
            return feed;
          }
          if (!entry.mutation.enabled) {
            return { ...feed, health_status: 'disabled' };
          }
          return {
            ...feed,
            poll_suspended_reason: null,
            last_http_status: null,
            health_status:
              feed.health_status === 'disabled' ||
              feed.health_status === 'suspended'
                ? feed.is_dormant
                  ? 'dormant'
                  : undefined
                : feed.health_status,
          };
        },
      );
    }
    return current.map((feed) =>
      Object.prototype.hasOwnProperty.call(snoozeOverrides, feed.id)
        ? { ...feed, snoozed_until: snoozeOverrides[feed.id] }
        : feed,
    );
  });

  function beginLocalFeedMutation(mutation: FeedStateMutation): number {
    const id = emitFeedStateMutation(mutation);
    pendingFeedMutations = [
      ...pendingFeedMutations,
      {
        id,
        mutation,
        baseFeedsRef: data.feeds,
        pruneOnNextServerData: false,
      },
    ];
    return id;
  }

  function finishLocalFeedMutation(id: number, refreshSucceeded: boolean) {
    completeFeedStateMutation(id, { refreshSucceeded });
    pendingFeedMutations = pendingFeedMutations.flatMap((entry) => {
      if (entry.id !== id) return [entry];
      if (refreshSucceeded && data.feeds !== entry.baseFeedsRef) {
        return [];
      }
      return [{ ...entry, pruneOnNextServerData: true }];
    });
  }

  $effect.pre(() => {
    if (data.feeds !== lastObservedServerFeeds) {
      lastObservedServerFeeds = data.feeds;
      if (pendingFeedMutations.length > 0) {
        const remaining = pendingFeedMutations
          .filter((entry) => !entry.pruneOnNextServerData)
          .map((entry) =>
            entry.baseFeedsRef === data.feeds
              ? entry
              : { ...entry, baseFeedsRef: data.feeds },
          );
        if (remaining.length !== pendingFeedMutations.length) {
          pendingFeedMutations = remaining;
        }
      }
    }
  });

  $effect.pre(() => {
    const validIds = new Set(effectiveFeeds.map((feed) => feed.id));
    if (editingCategoryFeedId && !validIds.has(editingCategoryFeedId)) {
      const editInput = findElementById(
        `feed-category-input-${editingCategoryFeedId}`,
      );
      const lostFocus = isFocusWithin(
        editInput?.closest?.('form') ?? editInput,
      );
      editingCategoryFeedId = null;
      editingCategoryValue = '';
      if (lostFocus) {
        void tick().then(() => {
          focusFirstAvailable([() => searchInputEl, () => feedsHeadingEl]);
        });
      }
    }
    if (
      renamingGroupCategory &&
      groupActionPending !== renamingGroupCategory &&
      !effectiveFeeds.some(
        (feed) => normalizeCategory(feed.category) === renamingGroupCategory,
      )
    ) {
      const renameInput = findElementById(
        `feed-group-rename-input-${groupDomKey(renamingGroupCategory)}`,
      );
      const lostFocus = isFocusWithin(
        renameInput?.closest?.('form') ?? renameInput,
      );
      renamingGroupCategory = null;
      renamingGroupValue = '';
      if (lostFocus) {
        void tick().then(() => {
          focusFirstAvailable([() => searchInputEl, () => feedsHeadingEl]);
        });
      }
    }
    if (
      confirmingUngroupCategory &&
      groupActionPending !== confirmingUngroupCategory.category &&
      !effectiveFeeds.some(
        (feed) =>
          normalizeCategory(feed.category) ===
          confirmingUngroupCategory?.category,
      )
    ) {
      confirmingUngroupCategory = null;
    }
  });

  $effect(() => {
    if (!editingCategoryFeedId && !renamingGroupCategory) return;

    const handleKeydown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        hasShortcutModifiers(event)
      ) {
        return;
      }
      if (isModalTargetOrOpen(event.target)) return;

      const groupRenameInput = renamingGroupCategory
        ? document.getElementById(
            `feed-group-rename-input-${groupDomKey(renamingGroupCategory)}`,
          )
        : null;
      const categoryInput = editingCategoryFeedId
        ? document.getElementById(
            `feed-category-input-${editingCategoryFeedId}`,
          )
        : null;
      const activeEl = document.activeElement;
      const isRenamingGroupInput =
        groupRenameInput !== null &&
        (event.target === groupRenameInput || activeEl === groupRenameInput);
      const isEditingCategoryInput =
        categoryInput !== null &&
        (event.target === categoryInput || activeEl === categoryInput);

      if (isRenamingGroupInput) {
        if (groupActionPending) return;
        event.preventDefault();
        void cancelGroupRename();
        return;
      }

      if (isEditingCategoryInput) {
        if (savingCategory) return;
        event.preventDefault();
        void cancelCategoryEdit();
        return;
      }

      if (
        confirmingBatchDelete ||
        confirmingUngroupCategory !== null ||
        isEditableTarget(event.target) ||
        (activeEl && isEditableTarget(activeEl))
      ) {
        return;
      }

      if (renamingGroupCategory) {
        if (groupActionPending) return;
        event.preventDefault();
        void cancelGroupRename();
        return;
      }

      if (editingCategoryFeedId) {
        if (savingCategory) return;
        event.preventDefault();
        void cancelCategoryEdit();
      }
    };

    document.addEventListener('keydown', handleKeydown);
    return () => {
      document.removeEventListener('keydown', handleKeydown);
    };
  });

  $effect(() => {
    if (!exportMenuOpen || typeof document === 'undefined') return;
    const handlePointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (
        exportMenuContainerEl &&
        target &&
        typeof target.nodeType === 'number' &&
        !exportMenuContainerEl.contains(target)
      ) {
        exportMenuOpen = false;
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || hasShortcutModifiers(event)) return;
      event.preventDefault();
      event.stopPropagation();
      exportMenuOpen = false;
      exportMenuTriggerEl?.focus();
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleEscape);
    };
  });

  function isSuspendedFeed(feed: Feed): boolean {
    return Boolean(feed.enabled) && Boolean(feed.poll_suspended_reason?.trim());
  }

  function isConfigSuspendedFeed(feed: Feed): boolean {
    return (
      Boolean(feed.enabled) &&
      (isConfigSuspendedReason(feed.poll_suspended_reason) ||
        Boolean(feed.auth_password_unreadable) ||
        Boolean(feed.cookie_header_unreadable) ||
        Boolean(feed.custom_headers_unreadable))
    );
  }

  function isRetryableSuspendedFeed(feed: Feed): boolean {
    return (
      Boolean(feed.enabled) &&
      isSuspendedFeed(feed) &&
      !isConfigSuspendedFeed(feed)
    );
  }

  function isDormantFeedCard(feed: Feed): boolean {
    if (!feed.enabled || isSuspendedFeed(feed)) return false;
    return resolveFeedDisplayStatus(feed) === 'dormant';
  }

  function matchesStatusFilter(feed: Feed, filter: StatusFilter): boolean {
    if (filter === 'active')
      return Boolean(feed.enabled) && !isSuspendedFeed(feed);
    if (filter === 'dormant') return isDormantFeedCard(feed);
    if (filter === 'suspended') return isSuspendedFeed(feed);
    if (filter === 'paused') return !feed.enabled;
    if (filter === 'errored') return isErroredFeed(feed);
    return true;
  }

  const statusCounts = $derived({
    all: effectiveFeeds.length,
    active: effectiveFeeds.filter(
      (feed) => Boolean(feed.enabled) && !isSuspendedFeed(feed),
    ).length,
    dormant: effectiveFeeds.filter((feed) => isDormantFeedCard(feed)).length,
    suspended: effectiveFeeds.filter((feed) => isSuspendedFeed(feed)).length,
    paused: effectiveFeeds.filter((feed) => !feed.enabled).length,
    errored: effectiveFeeds.filter((feed) => isErroredFeed(feed)).length,
  });

  const existingCategories = $derived(
    Array.from(
      new Set(
        effectiveFeeds
          .map((feed) => normalizeCategory(feed.category))
          .filter((value) => value.length > 0),
      ),
    ).sort((a, b) => a.localeCompare(b)),
  );

  const filteredFeeds = $derived(
    effectiveFeeds.filter((feed) => {
      if (!matchesStatusFilter(feed, statusFilter)) return false;
      const needle = query.trim().toLowerCase();
      if (!needle) return true;
      return [feed.title, feed.url, feed.category, feed.redirected_from_url]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(needle));
    }),
  );

  $effect.pre(() => {
    const filterChanged =
      query !== lastSelectionFilterQuery ||
      statusFilter !== lastSelectionFilterStatus;
    lastSelectionFilterQuery = query;
    lastSelectionFilterStatus = statusFilter;

    const validIds = new Set(effectiveFeeds.map((feed) => feed.id));
    const visibleIds = new Set(filteredFeeds.map((feed) => feed.id));
    const pruned = selectedIds.filter((id) => visibleIds.has(id));
    if (pruned.length !== selectedIds.length) {
      const removedHiddenCount = selectedIds.filter(
        (id) => validIds.has(id) && !visibleIds.has(id),
      ).length;
      selectedIds = pruned;
      confirmingBatchDelete = false;
      if (filterChanged && removedHiddenCount > 0) {
        addToast(
          `Cleared ${removedHiddenCount} hidden ${removedHiddenCount === 1 ? 'selection' : 'selections'}`,
          'info',
        );
      }
    }
  });

  function compareFeedTitle(a: Feed, b: Feed): number {
    return feedLabel(a).localeCompare(feedLabel(b), undefined, {
      sensitivity: 'base',
    });
  }

  function resolveTracked30d(feed: Feed): number {
    const raw = feed.tracked_30d;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return Math.max(0, raw);
    }
    return 0;
  }

  function resolveReadRate30d(feed: Feed): number | null {
    const raw = feed.read_rate_30d;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return raw;
    }
    return null;
  }

  function resolveReadRateTier(
    tracked30d: number,
    readRate30d: number | null,
  ): number {
    if (readRate30d === null || tracked30d <= 0) return 2;
    if (tracked30d >= MIN_READ_RATE_SAMPLE) return 0;
    return 1;
  }

  function formatRead30dLabel(feed: Feed): string {
    const count = Number(feed.read_count_30d ?? 0);
    const rate = resolveReadRate30d(feed);
    return rate !== null ? `${count} read (${rate}%)` : `${count} read`;
  }

  const sortedFeeds = $derived.by(() => {
    const list = [...filteredFeeds];
    if (sortBy === 'unread') {
      return list.sort((a, b) => {
        const unreadDiff =
          Number(b.unread_count || 0) - Number(a.unread_count || 0);
        if (unreadDiff !== 0) return unreadDiff;
        const recentDiff = Number(b.posts_30d ?? 0) - Number(a.posts_30d ?? 0);
        if (recentDiff !== 0) return recentDiff;
        return compareFeedTitle(a, b);
      });
    }
    if (sortBy === 'read_rate') {
      return list.sort((a, b) => {
        const aTracked = resolveTracked30d(a);
        const bTracked = resolveTracked30d(b);
        const aRate = resolveReadRate30d(a);
        const bRate = resolveReadRate30d(b);
        const aTier = resolveReadRateTier(aTracked, aRate);
        const bTier = resolveReadRateTier(bTracked, bRate);
        if (aTier !== bTier) return aTier - bTier;
        if (aTier < 2 && aRate !== null && bRate !== null && aRate !== bRate) {
          return aRate - bRate;
        }
        const unreadDiff =
          Number(b.unread_count || 0) - Number(a.unread_count || 0);
        if (unreadDiff !== 0) return unreadDiff;
        if (bTracked !== aTracked) return bTracked - aTracked;
        return compareFeedTitle(a, b);
      });
    }
    if (sortBy === 'errors') {
      return list.sort((a, b) => {
        const errDiff = Number(b.error_count || 0) - Number(a.error_count || 0);
        if (errDiff !== 0) return errDiff;
        const attentionDiff =
          Number(isSuspendedFeed(b) || isErroredFeed(b)) -
          Number(isSuspendedFeed(a) || isErroredFeed(a));
        if (attentionDiff !== 0) return attentionDiff;
        return compareFeedTitle(a, b);
      });
    }
    if (sortBy === 'oldest_post') {
      return list.sort((a, b) => {
        const aActivity = effectiveLastActivityAt(a);
        const bActivity = effectiveLastActivityAt(b);
        const aZeroItems =
          (a.total_items !== undefined && a.total_items === 0) ||
          aActivity == null;
        const bZeroItems =
          (b.total_items !== undefined && b.total_items === 0) ||
          bActivity == null;
        if (aZeroItems !== bZeroItems) return aZeroItems ? -1 : 1;
        if (!aZeroItems && !bZeroItems && aActivity !== bActivity) {
          return (aActivity ?? 0) - (bActivity ?? 0);
        }
        return compareFeedTitle(a, b);
      });
    }
    if (sortBy === 'volume') {
      return list.sort((a, b) => {
        const cadenceDiff =
          Number(b.posts_per_week ?? 0) - Number(a.posts_per_week ?? 0);
        if (cadenceDiff !== 0) return cadenceDiff;
        const recentDiff = Number(b.posts_30d ?? 0) - Number(a.posts_30d ?? 0);
        if (recentDiff !== 0) return recentDiff;
        const totalDiff =
          Number(b.total_items ?? 0) - Number(a.total_items ?? 0);
        if (totalDiff !== 0) return totalDiff;
        return compareFeedTitle(a, b);
      });
    }
    if (sortBy === 'noise') {
      return list.sort((a, b) => {
        const rateDiff =
          Number(b.hidden_rate_30d ?? 0) - Number(a.hidden_rate_30d ?? 0);
        if (rateDiff !== 0) return rateDiff;
        const hiddenDiff =
          Number(b.hidden_count_30d ?? 0) - Number(a.hidden_count_30d ?? 0);
        if (hiddenDiff !== 0) return hiddenDiff;
        const cadenceDiff =
          Number(b.posts_per_week ?? 0) - Number(a.posts_per_week ?? 0);
        if (cadenceDiff !== 0) return cadenceDiff;
        return compareFeedTitle(a, b);
      });
    }
    if (sortBy === 'last_sync') {
      return list.sort((a, b) => {
        const aSync = a.last_fetch_at ?? -1;
        const bSync = b.last_fetch_at ?? -1;
        if (bSync !== aSync) return bSync - aSync;
        return compareFeedTitle(a, b);
      });
    }
    return list;
  });

  const groupedFeeds = $derived.by(() => {
    const groups: Record<string, Feed[]> = Object.create(null);
    for (const feed of sortedFeeds) {
      const name = normalizeCategory(feed.category) || 'Unsorted';
      const group = groups[name] || (groups[name] = []);
      group.push(feed);
    }
    return Object.entries(groups);
  });

  const visibleNamedCategories = $derived.by(() => {
    const groups: Record<string, Feed[]> = Object.create(null);
    for (const feed of sortedFeeds) {
      const name = normalizeCategory(feed.category);
      if (!name) continue;
      const group = groups[name] || (groups[name] = []);
      group.push(feed);
    }
    return Object.entries(groups).sort(([left], [right]) =>
      left.localeCompare(right),
    );
  });

  const totalCategoryCounts = $derived.by(() => {
    const counts: Record<string, number> = Object.create(null);
    for (const feed of effectiveFeeds) {
      const name = normalizeCategory(feed.category) || 'Unsorted';
      counts[name] = (counts[name] || 0) + 1;
    }
    return counts;
  });

  const activeCategoryCounts = $derived.by(() => {
    const counts: Record<string, number> = Object.create(null);
    for (const feed of effectiveFeeds) {
      if (!feed.enabled || isSuspendedFeed(feed)) continue;
      const name = normalizeCategory(feed.category) || 'Unsorted';
      counts[name] = (counts[name] || 0) + 1;
    }
    return counts;
  });

  const hasUncategorizedFeeds = $derived(
    Boolean(totalCategoryCounts['Unsorted']),
  );

  function getExportCategoryCount(
    categoryName: string,
    status: 'active' | 'all',
  ): number {
    return status === 'active'
      ? Number(activeCategoryCounts[categoryName] || 0)
      : Number(totalCategoryCounts[categoryName] || 0);
  }

  function handleExportMenuFocusOut(event: FocusEvent) {
    if (!exportMenuOpen || !exportMenuContainerEl) return;
    const next = event.relatedTarget as Node | null;
    if (
      next &&
      typeof next.nodeType === 'number' &&
      !exportMenuContainerEl.contains(next)
    ) {
      exportMenuOpen = false;
    }
  }

  async function closeExportMenuAndRestoreFocus() {
    const focusGuard = createFocusGuard(exportMenuContainerEl);
    exportMenuOpen = false;
    await tick();
    focusGuard.restore(() => exportMenuTriggerEl);
  }

  const totalUnread = $derived(
    effectiveFeeds.reduce(
      (sum, feed) =>
        feed.enabled ? sum + Number(feed.unread_count || 0) : sum,
      0,
    ),
  );
  const filteredUnread = $derived(
    filteredFeeds.reduce(
      (sum, feed) =>
        feed.enabled ? sum + Number(feed.unread_count || 0) : sum,
      0,
    ),
  );

  const selectedSet = $derived(new Set(selectedIds));
  const selectedFeeds = $derived(
    effectiveFeeds.filter((feed) => selectedSet.has(feed.id)),
  );
  const selectedConfigSuspendedFeeds = $derived(
    selectedFeeds.filter((feed) => isConfigSuspendedFeed(feed)),
  );
  const selectedConfigSuspendedCount = $derived(
    selectedConfigSuspendedFeeds.length,
  );
  const selectedRetryableSuspendedCount = $derived(
    selectedFeeds.filter((feed) => isRetryableSuspendedFeed(feed)).length,
  );
  const selectedActiveCount = $derived(
    selectedFeeds.filter(
      (feed) =>
        Boolean(feed.enabled) &&
        !isSuspendedFeed(feed) &&
        !isConfigSuspendedFeed(feed),
    ).length,
  );
  const selectedInactiveCount = $derived(
    selectedFeeds.filter((feed) => !feed.enabled || isSuspendedFeed(feed))
      .length,
  );
  const selectedPausedCount = $derived(
    selectedFeeds.filter((feed) => !feed.enabled).length,
  );
  const selectedPausableCount = $derived(
    selectedFeeds.filter((feed) => Boolean(feed.enabled)).length,
  );
  const selectedSavedCount = $derived(
    selectedFeeds.reduce((sum, feed) => sum + Number(feed.saved_count || 0), 0),
  );
  const selectedCategorizedCount = $derived(
    selectedFeeds.filter((feed) => normalizeCategory(feed.category).length > 0)
      .length,
  );
  const normalizedBatchCategory = $derived(normalizeCategory(batchCategory));
  const setCategoryDisabled = $derived(
    batchPending || normalizedBatchCategory.length === 0,
  );
  const clearCategoryDisabled = $derived(
    batchPending || selectedCategorizedCount === 0,
  );
  const allFilteredSelected = $derived(
    filteredFeeds.length > 0 &&
      filteredFeeds.every((feed) => selectedSet.has(feed.id)),
  );
  const bulkExportHref = $derived(
    buildOpmlExportHref({ status: 'all', feedIds: selectedIds }),
  );

  function toggleSelect(feedId: string) {
    confirmingBatchDelete = false;
    if (selectedSet.has(feedId)) {
      selectedIds = selectedIds.filter((id) => id !== feedId);
    } else {
      selectedIds = [...selectedIds, feedId];
    }
  }

  function toggleSelectAllFiltered() {
    confirmingBatchDelete = false;
    if (allFilteredSelected) {
      const filteredSet = new Set(filteredFeeds.map((feed) => feed.id));
      selectedIds = selectedIds.filter((id) => !filteredSet.has(id));
    } else {
      const merged = new SvelteSet(selectedIds);
      for (const feed of filteredFeeds) merged.add(feed.id);
      selectedIds = [...merged];
    }
  }

  function areAllGroupFeedsSelected(feeds: Feed[]): boolean {
    return feeds.length > 0 && feeds.every((feed) => selectedSet.has(feed.id));
  }

  function toggleSelectCategoryFeeds(feeds: Feed[]) {
    confirmingBatchDelete = false;
    if (areAllGroupFeedsSelected(feeds)) {
      const groupSet = new Set(feeds.map((feed) => feed.id));
      selectedIds = selectedIds.filter((id) => !groupSet.has(id));
    } else {
      const merged = new SvelteSet(selectedIds);
      for (const feed of feeds) merged.add(feed.id);
      selectedIds = [...merged];
    }
  }

  function isFeedMutationBusy(): boolean {
    return Boolean(
      groupActionPending ||
      savingCategory ||
      batchPending ||
      togglingFeedId ||
      snoozingFeedId,
    );
  }

  function resolveSubmitFocusContext(event: SubmitEvent) {
    const form =
      event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    const activeControl =
      form && isFocusWithin(form)
        ? (document.activeElement as HTMLElement | null)
        : 'submitter' in event && event.submitter instanceof HTMLElement
          ? event.submitter
          : null;
    return {
      activeControl,
      focusGuard: createFocusGuard(form ?? activeControl),
    };
  }

  async function blockOfflineFeedMutation(
    offlineMessage: string,
    focusGuard: ReturnType<typeof createFocusGuard>,
    restoreTargets: Parameters<
      ReturnType<typeof createFocusGuard>['restore']
    >[0],
  ): Promise<boolean> {
    if (!isOffline()) return false;
    addToast(offlineMessage, 'error');
    await tick();
    focusGuard.restore(restoreTargets);
    return true;
  }

  async function requestFeedMutationJson(
    url: string,
    method: 'POST' | 'PATCH',
    body: Record<string, unknown>,
    fallbackError: string,
  ): Promise<Record<string, unknown> | null> {
    const res = await fetchWithCsrf(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = (await res.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (res.status === 401) {
      markSessionExpired();
      sessionExpired = true;
      throw new Error('Session expired — sign in to manage feeds.');
    }
    if (!res.ok) {
      throw new Error(
        (typeof result?.error === 'string' && result.error) || fallbackError,
      );
    }
    clearSessionExpired();
    sessionExpired = false;
    return result;
  }

  function resolveCategoryMutationTargets(
    result: Record<string, unknown> | null,
    sourceCategory: string,
  ): { affectedFeedIds: string[]; count: number } {
    const fallbackFeedIds = effectiveFeeds
      .filter((feed) => normalizeCategory(feed.category) === sourceCategory)
      .map((feed) => feed.id);
    const hasExplicitUpdated = typeof result?.updated === 'number';
    const affectedFeedIds = Array.isArray(result?.feedIds)
      ? result.feedIds.filter(
          (id: unknown): id is string => typeof id === 'string',
        )
      : hasExplicitUpdated && result.updated === 0
        ? []
        : fallbackFeedIds;
    const count = hasExplicitUpdated
      ? Number(result.updated)
      : affectedFeedIds.length;
    return { affectedFeedIds, count };
  }

  async function syncOfflineFeedsBestEffort(
    feedIds: string[],
    action: ReconcileCachedFeedAction,
    options?: { resumed?: boolean; unsnoozed?: boolean },
  ): Promise<void> {
    const syncPromise = options
      ? syncOfflineFeedAction(offlineScope, feedIds, action, options)
      : syncOfflineFeedAction(offlineScope, feedIds, action);
    await syncPromise.catch(() => undefined);
  }

  async function refreshFeedsAfterMutation(
    mutationId: number | null = null,
  ): Promise<void> {
    let refreshSucceeded = false;
    try {
      await refreshAll();
      refreshSucceeded = true;
    } catch {
      // Isolate post-mutation refresh failures from mutation status and focus restoration.
    } finally {
      if (mutationId !== null) {
        finishLocalFeedMutation(mutationId, refreshSucceeded);
      }
    }
  }

  function formatFeedMutationError(
    error: unknown,
    fallbackError: string,
    offlineMessage: string,
  ): string {
    if (isOffline()) {
      return offlineMessage;
    }
    return error instanceof Error ? error.message : fallbackError;
  }

  async function startGroupRename(category: string) {
    if (isFeedMutationBusy()) return;
    renamingGroupCategory = category;
    renamingGroupValue = category;
    await tick();
    focusElement(() =>
      findElementById(`feed-group-rename-input-${groupDomKey(category)}`),
    );
  }

  async function cancelGroupRename() {
    if (groupActionPending) return;
    const previousCategory = renamingGroupCategory;
    renamingGroupCategory = null;
    renamingGroupValue = '';
    if (!previousCategory) return;
    await tick();
    if (
      !focusElement(() =>
        findElementById(
          `feed-group-rename-btn-${groupDomKey(previousCategory)}`,
        ),
      )
    ) {
      focusFirstAvailable([() => searchInputEl, () => feedsHeadingEl]);
    }
  }

  async function saveGroupRename(category: string, event: SubmitEvent) {
    event.preventDefault();
    if (isFeedMutationBusy()) return;
    const { activeControl, focusGuard } = resolveSubmitFocusContext(event);

    const sourceCategory = normalizeCategory(category);
    const nextCategory = normalizeCategory(renamingGroupValue);
    if (!nextCategory) {
      addToast('Enter a category name, or use Ungroup to clear it.', 'error');
      await tick();
      focusGuard.restore([
        () =>
          findElementById(`feed-group-rename-input-${groupDomKey(category)}`),
        activeControl,
        () => searchInputEl,
        () => feedsHeadingEl,
      ]);
      return;
    }
    if (nextCategory === sourceCategory) {
      await cancelGroupRename();
      return;
    }
    const offlineMessage =
      'Cannot rename category while offline. Reconnect and try again.';
    if (
      await blockOfflineFeedMutation(offlineMessage, focusGuard, [
        activeControl,
        () =>
          findElementById(`feed-group-rename-input-${groupDomKey(category)}`),
        () => searchInputEl,
        () => feedsHeadingEl,
      ])
    ) {
      return;
    }

    let renamed = false;
    let closedNoop = false;
    groupActionPending = category;
    try {
      const result = await requestFeedMutationJson(
        '/api/feeds/batch',
        'POST',
        {
          action: 'rename_category',
          category: sourceCategory,
          nextCategory,
        },
        'Failed to rename category',
      );
      const { affectedFeedIds, count } = resolveCategoryMutationTargets(
        result,
        sourceCategory,
      );
      if (count === 0) {
        renamingGroupCategory = null;
        renamingGroupValue = '';
        closedNoop = true;
        addToast(`No feeds found in ${sourceCategory} to rename.`, 'info');
        await refreshFeedsAfterMutation();
      } else {
        const mutationId = beginLocalFeedMutation({
          type: 'rename_category',
          category: sourceCategory,
          nextCategory,
          feedIds: affectedFeedIds,
        });
        await syncOfflineFeedsBestEffort(affectedFeedIds, {
          type: 'update',
          category: nextCategory,
        });
        renameSidebarCategory(sourceCategory, nextCategory);
        addToast(
          `Renamed ${sourceCategory} to ${nextCategory} (${count} ${count === 1 ? 'feed' : 'feeds'})`,
          'success',
        );
        renamingGroupCategory = null;
        renamingGroupValue = '';
        renamed = true;
        await refreshFeedsAfterMutation(mutationId);
      }
    } catch (error) {
      addToast(
        formatFeedMutationError(
          error,
          'Failed to rename category',
          offlineMessage,
        ),
        'error',
      );
    } finally {
      groupActionPending = null;
    }

    await tick();
    if (renamed) {
      focusGuard.restore([
        () =>
          findElementById(`feed-group-rename-btn-${groupDomKey(nextCategory)}`),
        () => feedsHeadingEl,
        () => searchInputEl,
      ]);
    } else if (closedNoop) {
      focusGuard.restore([
        () => findElementById(`feed-group-rename-btn-${groupDomKey(category)}`),
        () => feedsHeadingEl,
        () => searchInputEl,
      ]);
    } else {
      focusGuard.restore([
        activeControl,
        () =>
          findElementById(`feed-group-rename-input-${groupDomKey(category)}`),
        () => searchInputEl,
        () => feedsHeadingEl,
      ]);
    }
  }

  function formatUngroupDescription(
    confirmation: UngroupCategoryConfirmation,
  ): string {
    const { category, totalCount, visibleCount } = confirmation;
    const hiddenCount = Math.max(0, totalCount - visibleCount);
    const totalLabel = totalCount === 1 ? '1 feed' : `${totalCount} feeds`;
    if (hiddenCount > 0) {
      const hiddenLabel = hiddenCount === 1 ? '1 feed' : `${hiddenCount} feeds`;
      return `Ungrouping ${category} moves all ${totalLabel} in this category to Unsorted, including ${hiddenLabel} hidden by your current filter.`;
    }
    return `Ungrouping ${category} moves ${totalCount === 1 ? '1 feed' : `all ${totalLabel}`} in this category to Unsorted.`;
  }

  function formatUngroupWarning(
    confirmation: UngroupCategoryConfirmation,
  ): string {
    const parts: string[] = [];
    if (confirmation.updated.length > 0) {
      const previews = confirmation.updated
        .map(({ search, nextQuery }) => `"${search.name}" → ${nextQuery}`)
        .join(', ');
      parts.push(
        `This will strip category: filters from ${confirmation.updated.length === 1 ? '1 saved search' : `${confirmation.updated.length} saved searches`} (${previews}).`,
      );
    }
    if (confirmation.deleted.length > 0) {
      const names = confirmation.deleted
        .map((search) => `"${search.name}"`)
        .join(', ');
      parts.push(
        `${confirmation.deleted.length === 1 ? '1 category-only saved search' : `${confirmation.deleted.length} category-only saved searches`} will be deleted because no other search terms remain: ${names}.`,
      );
    }
    return parts.join(' ');
  }

  function requestUngroupCategory(category: string, visibleCount: number) {
    if (isFeedMutationBusy()) return;
    const sourceCategory = normalizeCategory(category);
    const sourceKey = normalizeCategoryKey(sourceCategory);
    const hasAlternateCaseCategory = effectiveFeeds.some((feed) => {
      const normalized = normalizeCategory(feed.category);
      return (
        Boolean(normalized) &&
        normalized !== sourceCategory &&
        normalizeCategoryKey(normalized) === sourceKey
      );
    });
    const preview = previewClearCategorySavedSearches(
      availableSavedSearches,
      sourceCategory,
      { caseInsensitive: !hasAlternateCaseCategory },
    );
    const totalCount = Math.max(
      totalCategoryCounts[sourceCategory] ??
        totalCategoryCounts[category] ??
        visibleCount,
      visibleCount,
    );
    confirmingUngroupCategory = {
      category,
      totalCount,
      visibleCount,
      updated: preview.updated,
      deleted: preview.deleted,
    };
  }

  async function cancelUngroupCategory() {
    if (groupActionPending) return;
    const pending = confirmingUngroupCategory;
    confirmingUngroupCategory = null;
    if (!pending) return;
    await tick();
    if (
      !focusElement(() =>
        findElementById(
          `feed-group-ungroup-btn-${groupDomKey(pending.category)}`,
        ),
      )
    ) {
      focusFirstAvailable([() => searchInputEl, () => feedsHeadingEl]);
    }
  }

  async function ungroupCategory(
    category: string,
    triggerEl?: HTMLElement | null,
  ) {
    if (isFeedMutationBusy()) return;
    const focusGuard = createFocusGuard([
      ungroupConfirmDialogEl,
      triggerEl,
      findElementById(`feed-group-ungroup-btn-${groupDomKey(category)}`),
    ]);
    const offlineMessage =
      'Cannot ungroup category while offline. Reconnect and try again.';
    if (isOffline()) {
      confirmingUngroupCategory = null;
    }
    if (
      await blockOfflineFeedMutation(offlineMessage, focusGuard, [
        () =>
          findElementById(`feed-group-ungroup-btn-${groupDomKey(category)}`),
        () => searchInputEl,
        () => feedsHeadingEl,
      ])
    ) {
      return;
    }

    const sourceCategory = normalizeCategory(category);
    let ungrouped = false;
    let closedNoop = false;
    groupActionPending = category;
    try {
      const result = await requestFeedMutationJson(
        '/api/feeds/batch',
        'POST',
        {
          action: 'clear_category',
          category: sourceCategory,
        },
        'Failed to ungroup category',
      );
      const { affectedFeedIds, count } = resolveCategoryMutationTargets(
        result,
        sourceCategory,
      );
      if (count === 0) {
        if (renamingGroupCategory === category) {
          renamingGroupCategory = null;
          renamingGroupValue = '';
        }
        if (confirmingUngroupCategory?.category === category) {
          confirmingUngroupCategory = null;
        }
        closedNoop = true;
        addToast(`No feeds found in ${sourceCategory} to ungroup.`, 'info');
        await refreshFeedsAfterMutation();
      } else {
        const mutationId = beginLocalFeedMutation({
          type: 'clear_category',
          category: sourceCategory,
          feedIds: affectedFeedIds,
        });
        await syncOfflineFeedsBestEffort(affectedFeedIds, {
          type: 'update',
          category: '',
        });
        removeSidebarCategory(sourceCategory);
        if (renamingGroupCategory === category) {
          renamingGroupCategory = null;
          renamingGroupValue = '';
        }
        if (confirmingUngroupCategory?.category === category) {
          confirmingUngroupCategory = null;
        }
        addToast(
          `Ungrouped ${count} ${count === 1 ? 'feed' : 'feeds'} from ${sourceCategory}`,
          'success',
        );
        ungrouped = true;
        await refreshFeedsAfterMutation(mutationId);
      }
    } catch (error) {
      addToast(
        formatFeedMutationError(
          error,
          'Failed to ungroup category',
          offlineMessage,
        ),
        'error',
      );
    } finally {
      groupActionPending = null;
    }

    await tick();
    if (ungrouped) {
      focusGuard.restore([() => feedsHeadingEl, () => searchInputEl]);
    } else if (closedNoop) {
      focusGuard.restore([
        triggerEl,
        () =>
          findElementById(`feed-group-ungroup-btn-${groupDomKey(category)}`),
        () => feedsHeadingEl,
        () => searchInputEl,
      ]);
    } else {
      focusGuard.restore([
        triggerEl,
        () =>
          findElementById(`feed-group-ungroup-btn-${groupDomKey(category)}`),
        () => searchInputEl,
        () => feedsHeadingEl,
      ]);
    }
  }

  function resetSelectionState() {
    selectedIds = [];
    batchCategory = '';
    confirmingBatchDelete = false;
  }

  async function clearSelection(trigger?: HTMLElement | null) {
    const focusGuard = createFocusGuard(bulkActionsEl ?? trigger);
    resetSelectionState();
    await tick();
    focusGuard.restore([
      () => selectShownButtonEl,
      () => searchInputEl,
      () => feedsHeadingEl,
    ]);
  }

  async function clearFilters(trigger?: HTMLElement | null) {
    const focusGuard = createFocusGuard(trigger);
    query = '';
    statusFilter = 'all';
    sortBy = 'category';
    await tick();
    focusGuard.restore([() => searchInputEl, () => feedsHeadingEl]);
  }

  function requestBatchDelete() {
    if (selectedIds.length === 0 || isFeedMutationBusy()) return;
    confirmingBatchDelete = true;
  }

  async function cancelBatchDelete() {
    if (batchPending) return;
    confirmingBatchDelete = false;
    try {
      await tick();
      batchDeleteButtonEl?.focus();
    } catch {
      // Ignore focus restoration errors.
    }
  }

  function resolveBatchOfflineAction(
    action: string,
    category: string,
    deletedArticleIds?: string[],
  ): ReconcileCachedFeedAction | null {
    switch (action) {
      case 'enable':
        return { type: 'update', enabled: true };
      case 'disable':
        return { type: 'update', enabled: false };
      case 'set_category':
        return { type: 'update', category };
      case 'delete':
        return deletedArticleIds?.length
          ? { type: 'delete', articleIds: deletedArticleIds }
          : { type: 'delete' };
      default:
        return null;
    }
  }

  async function runBatchAction(
    action:
      'enable' | 'disable' | 'retry' | 'refresh' | 'set_category' | 'delete',
    triggerEl?: HTMLElement | null,
    categoryOverride?: string,
  ) {
    if (selectedIds.length === 0 || isFeedMutationBusy()) return;
    const activeTrigger = isFocusWithin(bulkActionsEl)
      ? (document.activeElement as HTMLElement | null)
      : (triggerEl ?? null);
    const guardOrigin =
      action === 'delete' || isFocusWithin(batchConfirmDialogEl)
        ? (batchConfirmDialogEl ?? bulkActionsEl ?? triggerEl)
        : (bulkActionsEl ?? triggerEl);
    const focusGuard = createFocusGuard(guardOrigin);
    confirmingBatchDelete = false;

    const failureFocusTargets =
      action === 'delete'
        ? [
            () => batchDeleteButtonEl,
            () => selectShownButtonEl,
            () => searchInputEl,
            () => feedsHeadingEl,
          ]
        : [
            activeTrigger,
            triggerEl,
            () => selectShownButtonEl,
            () => searchInputEl,
            () => feedsHeadingEl,
          ];
    const offlineMessage =
      'Cannot update feeds while offline. Reconnect and try again.';
    if (
      await blockOfflineFeedMutation(
        offlineMessage,
        focusGuard,
        failureFocusTargets,
      )
    ) {
      return;
    }

    const targetFeedIds = [...selectedIds];
    const targetFeedIdSet = new Set(targetFeedIds);
    const hadPausedSelection =
      action === 'enable' &&
      effectiveFeeds.some(
        (feed) => targetFeedIdSet.has(feed.id) && !feed.enabled,
      );
    const nextBatchCategory =
      categoryOverride !== undefined
        ? normalizeCategory(categoryOverride)
        : normalizeCategory(batchCategory);
    let succeeded = false;
    let mutationId: number | null = null;
    batchPending = true;
    try {
      const payload: Record<string, unknown> = {
        feedIds: targetFeedIds,
        action,
      };
      if (action === 'set_category') {
        payload.category = nextBatchCategory;
      }
      const result = await requestFeedMutationJson(
        '/api/feeds/batch',
        'POST',
        payload,
        'Batch update failed',
      );

      if (action === 'delete') {
        mutationId = beginLocalFeedMutation({
          type: 'delete_feeds',
          feedIds: targetFeedIds,
        });
      } else if (action === 'disable') {
        mutationId = beginLocalFeedMutation({
          type: 'set_enabled',
          feedIds: targetFeedIds,
          enabled: false,
        });
      } else if (action === 'enable') {
        mutationId = beginLocalFeedMutation({
          type: 'set_enabled',
          feedIds: targetFeedIds,
          enabled: true,
        });
      } else if (action === 'set_category') {
        mutationId = beginLocalFeedMutation({
          type: 'set_category',
          feedIds: targetFeedIds,
          category: nextBatchCategory,
        });
      }
      if (action === 'disable' || action === 'delete') {
        cancelFeedSync(targetFeedIds);
      }
      const deletedArticleIds =
        action === 'delete' && Array.isArray(result?.deletedArticleIds)
          ? result.deletedArticleIds.filter(
              (id: unknown): id is string => typeof id === 'string',
            )
          : undefined;
      const offlineAction = resolveBatchOfflineAction(
        action,
        nextBatchCategory,
        deletedArticleIds,
      );
      if (offlineAction) {
        await syncOfflineFeedsBestEffort(targetFeedIds, offlineAction, {
          resumed: hadPausedSelection,
        });
      }
      const count = Number(
        (action === 'retry' || action === 'refresh'
          ? result?.queued
          : undefined) ??
          result?.updated ??
          targetFeedIds.length,
      );
      const label =
        action === 'retry' || action === 'refresh'
          ? `Queued retry for ${count} ${count === 1 ? 'feed' : 'feeds'}`
          : action === 'enable'
            ? `Enabled ${count} ${count === 1 ? 'feed' : 'feeds'}`
            : action === 'disable'
              ? `Paused ${count} ${count === 1 ? 'feed' : 'feeds'}`
              : action === 'set_category'
                ? nextBatchCategory
                  ? `Updated category for ${count} ${count === 1 ? 'feed' : 'feeds'}`
                  : `Cleared category for ${count} ${count === 1 ? 'feed' : 'feeds'}`
                : `Deleted ${count} ${count === 1 ? 'feed' : 'feeds'}`;
      addToast(label, 'success');
      resetSelectionState();
      succeeded = true;
    } catch (error) {
      addToast(
        formatFeedMutationError(error, 'Batch update failed', offlineMessage),
        'error',
      );
    } finally {
      batchPending = false;
    }

    if (succeeded) {
      await refreshFeedsAfterMutation(mutationId);
    }

    await tick();
    if (succeeded) {
      focusGuard.restore([() => feedsHeadingEl, () => searchInputEl]);
    } else {
      focusGuard.restore(failureFocusTargets);
    }
  }

  async function startCategoryEdit(feed: Feed) {
    if (isFeedMutationBusy()) return;
    editingCategoryFeedId = feed.id;
    editingCategoryValue = normalizeCategory(feed.category);
    await tick();
    focusElement(() => findElementById(`feed-category-input-${feed.id}`));
  }

  async function cancelCategoryEdit() {
    if (savingCategory) return;
    const feedId = editingCategoryFeedId;
    editingCategoryFeedId = null;
    editingCategoryValue = '';
    if (!feedId) return;
    await tick();
    if (!focusElement(() => findElementById(`feed-edit-category-${feedId}`))) {
      focusFirstAvailable([() => searchInputEl, () => feedsHeadingEl]);
    }
  }

  async function saveCategoryEdit(feedId: string, event: SubmitEvent) {
    event.preventDefault();
    if (isFeedMutationBusy()) return;
    const { activeControl, focusGuard } = resolveSubmitFocusContext(event);

    const failureFocusTargets = [
      activeControl,
      () => findElementById(`feed-category-input-${feedId}`),
      () => searchInputEl,
      () => feedsHeadingEl,
    ];
    const offlineMessage =
      'Cannot update category while offline. Reconnect and try again.';
    if (
      await blockOfflineFeedMutation(
        offlineMessage,
        focusGuard,
        failureFocusTargets,
      )
    ) {
      return;
    }

    const nextCategoryValue = normalizeCategory(editingCategoryValue);
    let saved = false;
    let mutationId: number | null = null;
    savingCategory = true;
    try {
      await requestFeedMutationJson(
        `/api/feeds/${feedId}`,
        'PATCH',
        { category: nextCategoryValue },
        'Failed to update category',
      );
      mutationId = beginLocalFeedMutation({
        type: 'update_feed',
        feedId,
        category: nextCategoryValue,
      });
      await syncOfflineFeedsBestEffort([feedId], {
        type: 'update',
        category: nextCategoryValue,
      });
      addToast('Category updated', 'success');
      editingCategoryFeedId = null;
      editingCategoryValue = '';
      saved = true;
    } catch (error) {
      addToast(
        formatFeedMutationError(
          error,
          'Failed to update category',
          offlineMessage,
        ),
        'error',
      );
    } finally {
      savingCategory = false;
    }

    if (saved) {
      await refreshFeedsAfterMutation(mutationId);
    }

    await tick();
    if (saved) {
      focusGuard.restore([
        () => findElementById(`feed-edit-category-${feedId}`),
        () => searchInputEl,
        () => feedsHeadingEl,
      ]);
    } else {
      focusGuard.restore(failureFocusTargets);
    }
  }

  let opmlPreview = $state<OpmlImportPreviewState | null>(null);
  let opmlPreviewBusy = $state(false);
  let urlListImportOpen = $state(false);
  let importUrlListButtonEl = $state<HTMLButtonElement | null>(null);

  const opmlImport = createOpmlImportController({
    getUserScope: () => offlineScope,
    isBusy: () => importingOpml,
    setBusy: (busy) => {
      importingOpml = busy;
    },
    setResult: (result) => {
      opmlImportResult = result;
    },
    setError: (message) => {
      opmlImportError = message;
    },
    setErrorsOpen: (open) => {
      opmlErrorsOpen = open;
    },
    getErrorsDetailsEl: () => opmlErrorsDetailsEl,
    getRemoteUrl: () => remoteOpmlUrl,
    setRemoteUrl: (value) => {
      remoteOpmlUrl = value;
    },
    getFileTriggerEl: () => importOpmlButtonEl,
    getRemoteInputEl: () => remoteOpmlInputEl,
    getRemoteSubmitEl: () => remoteOpmlSubmitEl,
    setPreview: (state) => {
      opmlPreview = state;
    },
    setPreviewBusy: (busy) => {
      opmlPreviewBusy = busy;
    },
    fallbackFocus: [() => searchInputEl, () => feedsHeadingEl],
  });

  function formatOpmlSyncTime(timestamp: number | null): string {
    if (!timestamp) return 'Never synced';
    const diffMs = Math.max(0, Date.now() - timestamp);
    const diffMins = Math.floor(diffMs / 60_000);
    if (diffMins < 1) return 'Synced just now';
    if (diffMins < 60) return `Synced ${diffMins}m ago`;
    const diffHours = Math.floor(diffMins / 60);
    if (diffHours < 24) return `Synced ${diffHours}h ago`;
    const diffDays = Math.floor(diffHours / 24);
    return `Synced ${diffDays}d ago`;
  }

  function upsertOpmlSubLocal(subscription: OpmlSubscriptionItem) {
    const current = effectiveOpmlSubscriptions;
    const exists = current.some((item) => item.id === subscription.id);
    opmlSubOverrides = exists
      ? current.map((item) =>
          item.id === subscription.id ? subscription : item,
        )
      : [subscription, ...current];
  }

  async function handleFollowRemoteOpmlUrl(triggerEl?: HTMLElement | null) {
    const trimmed = remoteOpmlUrl.trim();
    if (!trimmed || followingOpmlUrl || importingOpml) return;
    const focusGuard = createFocusGuard(
      triggerEl ?? (() => remoteOpmlFollowEl),
    );
    if (
      await blockOfflineFeedMutation(
        'Cannot follow remote OPML lists while offline. Reconnect and try again.',
        focusGuard,
        [
          triggerEl ?? null,
          () => remoteOpmlFollowEl,
          () => remoteOpmlInputEl,
          () => feedsHeadingEl,
        ],
      )
    ) {
      return;
    }
    followingOpmlUrl = true;
    opmlImportError = '';
    try {
      const res = await fetchWithCsrf('/api/opml/subscriptions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: trimmed, syncNow: true }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        subscription?: OpmlSubscriptionItem;
        created?: boolean;
        error?: string;
        sync?: {
          status?: string;
          added?: number;
          skippedOverflow?: number;
          warnings?: string[];
          error?: string;
        };
      };
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        const message = 'Session expired — sign in to follow remote OPML URLs.';
        opmlImportError = message;
        addToast(message, 'error');
        return;
      }
      if (!res.ok || !payload.subscription) {
        const message = payload.error || 'Could not follow remote OPML URL.';
        opmlImportError = message;
        addToast(message, 'error');
        return;
      }
      clearSessionExpired();
      sessionExpired = false;
      upsertOpmlSubLocal(payload.subscription);
      remoteOpmlUrl = '';
      const sync = payload.sync;
      if (sync?.status === 'error') {
        const message =
          sync.error || 'Followed OPML list, but initial sync failed.';
        opmlSubStatusMessages = {
          ...opmlSubStatusMessages,
          [payload.subscription.id]: message,
        };
        addToast(message, 'warning');
      } else {
        const added = Number(sync?.added ?? 0);
        const overflow = Number(sync?.skippedOverflow ?? 0);
        const message =
          added > 0
            ? `Added ${added} new ${added === 1 ? 'feed' : 'feeds'}${overflow > 0 ? ` (${overflow} deferred)` : ''}`
            : payload.created === false
              ? 'Already following · up to date'
              : 'Following · all listed feeds already subscribed';
        opmlSubStatusMessages = {
          ...opmlSubStatusMessages,
          [payload.subscription.id]: message,
        };
        addToast(message, 'success');
      }
      await refreshAll();
      opmlSubOverrides = null;
    } catch {
      opmlImportError = 'Could not follow remote OPML URL.';
      addToast(opmlImportError, 'error');
    } finally {
      followingOpmlUrl = false;
    }
  }

  async function handleSyncOpmlSubscription(
    sub: OpmlSubscriptionItem,
    triggerEl?: HTMLElement | null,
  ) {
    if (syncingOpmlSubId || deletingOpmlSubId === sub.id) return;
    const focusGuard = createFocusGuard(triggerEl ?? null);
    if (
      await blockOfflineFeedMutation(
        'Cannot sync OPML lists while offline. Reconnect and try again.',
        focusGuard,
        [triggerEl ?? null, () => searchInputEl, () => feedsHeadingEl],
      )
    ) {
      return;
    }
    syncingOpmlSubId = sub.id;
    try {
      const res = await fetchWithCsrf(
        `/api/opml/subscriptions/${sub.id}/sync`,
        {
          method: 'POST',
        },
      );
      const payload = (await res.json().catch(() => ({}))) as {
        subscription?: OpmlSubscriptionItem;
        status?: 'synced' | 'not_modified' | 'error';
        added?: number;
        skippedOverflow?: number;
        error?: string;
      };
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        addToast('Session expired — sign in to sync OPML lists.', 'error');
        return;
      }
      if (!res.ok || !payload.subscription) {
        const message = payload.error || 'Failed to sync OPML list.';
        addToast(message, 'error');
        return;
      }
      clearSessionExpired();
      sessionExpired = false;
      upsertOpmlSubLocal(payload.subscription);
      if (payload.status === 'error') {
        const message = payload.error || 'Sync failed.';
        opmlSubStatusMessages = {
          ...opmlSubStatusMessages,
          [sub.id]: message,
        };
        addToast(message, 'warning');
      } else if (payload.status === 'not_modified') {
        const message = 'Up to date (not modified)';
        opmlSubStatusMessages = {
          ...opmlSubStatusMessages,
          [sub.id]: message,
        };
        addToast(message, 'info');
      } else {
        const added = Number(payload.added ?? 0);
        const overflow = Number(payload.skippedOverflow ?? 0);
        const message =
          added > 0
            ? `Added ${added} new ${added === 1 ? 'feed' : 'feeds'}${overflow > 0 ? ` (${overflow} deferred)` : ''}`
            : 'Synced · no new feeds';
        opmlSubStatusMessages = {
          ...opmlSubStatusMessages,
          [sub.id]: message,
        };
        addToast(message, 'success');
      }
      await refreshAll();
      opmlSubOverrides = null;
    } catch {
      addToast('Failed to sync OPML list.', 'error');
    } finally {
      syncingOpmlSubId = null;
    }
  }

  async function handleToggleOpmlSubscription(
    sub: OpmlSubscriptionItem,
    triggerEl?: HTMLElement | null,
  ) {
    if (togglingOpmlSubId || deletingOpmlSubId === sub.id) return;
    const focusGuard = createFocusGuard(triggerEl ?? null);
    if (
      await blockOfflineFeedMutation(
        'Cannot update OPML lists while offline. Reconnect and try again.',
        focusGuard,
        [triggerEl ?? null, () => searchInputEl, () => feedsHeadingEl],
      )
    ) {
      return;
    }
    togglingOpmlSubId = sub.id;
    const nextEnabled = !sub.enabled;
    try {
      const res = await fetchWithCsrf(`/api/opml/subscriptions/${sub.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        subscription?: OpmlSubscriptionItem;
        error?: string;
      };
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        addToast('Session expired — sign in to update OPML lists.', 'error');
        return;
      }
      if (!res.ok || !payload.subscription) {
        addToast(payload.error || 'Failed to update OPML list.', 'error');
        return;
      }
      clearSessionExpired();
      sessionExpired = false;
      upsertOpmlSubLocal(payload.subscription);
      // Drop the last sync note so a resumed list does not show a stale error.
      delete opmlSubStatusMessages[sub.id];
      addToast(
        nextEnabled ? 'Resumed OPML list sync' : 'Paused OPML list sync',
        'info',
      );
      await refreshAll();
      opmlSubOverrides = null;
    } catch {
      addToast('Failed to update OPML list.', 'error');
    } finally {
      togglingOpmlSubId = null;
    }
  }

  async function handleDeleteOpmlSubscription(
    sub: OpmlSubscriptionItem,
    triggerEl?: HTMLElement | null,
  ) {
    if (deletingOpmlSubId || syncingOpmlSubId === sub.id) return;
    const focusGuard = createFocusGuard(triggerEl ?? null);
    if (
      await blockOfflineFeedMutation(
        'Cannot unfollow OPML lists while offline. Reconnect and try again.',
        focusGuard,
        [triggerEl ?? null, () => searchInputEl, () => feedsHeadingEl],
      )
    ) {
      return;
    }
    deletingOpmlSubId = sub.id;
    try {
      const res = await fetchWithCsrf(`/api/opml/subscriptions/${sub.id}`, {
        method: 'DELETE',
      });
      const payload = (await res.json().catch(() => ({}))) as {
        deleted?: boolean;
        error?: string;
      };
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        addToast('Session expired — sign in to unfollow OPML lists.', 'error');
        return;
      }
      if (!res.ok) {
        addToast(payload.error || 'Failed to unfollow OPML list.', 'error');
        return;
      }
      clearSessionExpired();
      sessionExpired = false;
      opmlSubOverrides = effectiveOpmlSubscriptions.filter(
        (item) => item.id !== sub.id,
      );
      addToast('Unfollowed OPML list (existing feeds were kept).', 'info');
      await refreshAll();
      opmlSubOverrides = null;
    } catch {
      addToast('Failed to unfollow OPML list.', 'error');
    } finally {
      deletingOpmlSubId = null;
    }
  }

  async function handleCreateWebhookFeed(event: SubmitEvent) {
    event.preventDefault();
    if (creatingWebhookFeed) return;
    const title = webhookFeedTitle.trim();
    if (!title) {
      createWebhookError = 'Enter a title for the webhook feed.';
      return;
    }
    creatingWebhookFeed = true;
    createWebhookError = '';
    copiedCreatedWebhookUrl = false;
    try {
      const res = await fetchWithCsrf('/api/feeds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source_type: 'webhook',
          title,
          category: webhookFeedCategory.trim(),
        }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        error?: string;
        feed?: { id?: string; title?: string; webhook_token_prefix?: string };
        webhookUrl?: string;
      };
      if (res.status === 401) {
        markSessionExpired();
        createWebhookError = 'Session expired. Sign in again to create a feed.';
        return;
      }
      if (!res.ok || !payload.webhookUrl || !payload.feed?.id) {
        createWebhookError = payload.error || 'Failed to create webhook feed.';
        return;
      }
      createdWebhookResult = {
        feedId: payload.feed.id,
        title: payload.feed.title || title,
        webhookUrl: payload.webhookUrl,
        tokenPrefix: payload.feed.webhook_token_prefix || '',
      };
      webhookFeedTitle = '';
      webhookFeedCategory = '';
      addToast('Webhook feed created. Copy the ingest URL now.', 'success');
      await refreshAll();
    } catch {
      createWebhookError = 'Failed to create webhook feed.';
    } finally {
      creatingWebhookFeed = false;
    }
  }

  async function copyCreatedWebhookUrl() {
    const urlToCopy = createdWebhookResult?.webhookUrl;
    if (!urlToCopy) return;
    try {
      await navigator.clipboard.writeText(urlToCopy);
      copiedCreatedWebhookUrl = true;
      addToast('Webhook ingest URL copied.', 'success');
    } catch {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = urlToCopy;
        textarea.setAttribute('readonly', 'true');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        textarea.remove();
        copiedCreatedWebhookUrl = true;
        addToast('Webhook ingest URL copied.', 'success');
      } catch {
        addToast('Copy the URL manually from the field.', 'warning');
      }
    }
  }

  function feedHostname(feed: Feed): string {
    if (feed.source_type === 'webhook') {
      return feed.webhook_token_prefix
        ? `Webhook · ${feed.webhook_token_prefix}…`
        : 'Webhook push feed';
    }
    if (!feed.url) return '';
    try {
      return new URL(feed.url).hostname;
    } catch {
      return feed.url;
    }
  }

  function feedLabel(feed: Feed): string {
    return feed.title?.trim() || feedHostname(feed) || feed.id;
  }

  function statusLabel(feed: Feed): string {
    const displayStatus = resolveFeedDisplayStatus(feed);
    if (displayStatus === 'paused') return 'Paused';
    if (displayStatus === 'fetching') return 'Syncing';
    if (displayStatus === 'queued') return 'Queued';
    if (feed.poll_suspended_reason?.trim()) {
      if (feed.poll_suspended_reason === 'gone_410') return 'Retired (410)';
      if (feed.poll_suspended_reason === 'auth_redirect') {
        return 'Reauth needed';
      }
      if (feed.poll_suspended_reason === 'credentials_unreadable') {
        return 'Credentials unreadable';
      }
      return 'Auto-paused';
    }
    switch (displayStatus) {
      case 'error':
        return 'Needs attention';
      case 'stale':
        return 'Stale';
      case 'dormant':
        return 'Dormant';
      case 'healthy':
        return 'Healthy';
      case 'never':
        return 'Waiting for first sync';
    }
  }

  function statusClass(feed: Feed): string {
    const displayStatus = resolveFeedDisplayStatus(feed);
    if (displayStatus === 'paused') {
      return 'text-[var(--fmm-ink-muted)] bg-[var(--fmm-surface-hover)]';
    }
    if (displayStatus === 'fetching' || displayStatus === 'queued') {
      return 'text-[var(--fmm-accent-fg)] bg-[var(--fmm-surface-active)]';
    }
    if (feed.poll_suspended_reason === 'gone_410') {
      return 'text-[var(--fmm-error-fg)] bg-[var(--fmm-error-bg)]';
    }
    if (feed.poll_suspended_reason?.trim()) {
      return 'text-[var(--fmm-warning-fg)] bg-[var(--fmm-warning-bg)]';
    }
    switch (displayStatus) {
      case 'error':
        return 'text-[var(--fmm-error-fg)] bg-[var(--fmm-error-bg)]';
      case 'dormant':
        return 'text-[var(--fmm-warning-fg)] bg-[var(--fmm-warning-bg)]';
      case 'healthy':
        return 'text-[var(--fmm-success-fg)] bg-[var(--fmm-success-bg)]';
      case 'stale':
        return 'text-[var(--fmm-warning-fg)] bg-[var(--fmm-warning-bg)]';
      case 'never':
        return 'text-[var(--fmm-ink-muted)] bg-[var(--fmm-surface-hover)]';
    }
  }

  function lastSuccessTime(feed: Feed): number | null | undefined {
    if (feed.last_success_at !== undefined) return feed.last_success_at;
    return feed.last_fetch_status === 'success' ? feed.last_fetch_at : null;
  }

  function safeHostname(rawUrl?: string | null): string {
    if (!rawUrl) return '';
    try {
      return new URL(rawUrl).hostname;
    } catch {
      return rawUrl;
    }
  }

  function relativeTime(value?: number | null): string {
    if (!value) return 'Never synced';
    const minutes = Math.max(0, Math.floor((Date.now() - value) / 60000));
    if (minutes < 1) return 'Just now';
    if (minutes < 60) return `${minutes}m ago`;
    if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
    return `${Math.floor(minutes / 1440)}d ago`;
  }

  function relativePostTime(value?: number | null): string {
    if (!value) return 'None';
    const minutes = Math.max(0, Math.floor((Date.now() - value) / 60000));
    if (minutes < 60) return `${Math.max(1, minutes)}m ago`;
    if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
    const days = Math.floor(minutes / 1440);
    if (days < 365) return `${days}d ago`;
    return `${Math.floor(days / 365)}y ago`;
  }

  function effectiveLastActivityAt(feed: Feed): number | null {
    return feed.last_activity_at ?? feed.last_published_at ?? null;
  }

  function isLastActivityUndated(feed: Feed): boolean {
    if (feed.last_activity_undated !== undefined) {
      return Boolean(feed.last_activity_undated);
    }
    return feed.last_activity_at != null && feed.last_published_at == null;
  }

  function formatLastPostLabel(feed: Feed): string {
    const ts = effectiveLastActivityAt(feed);
    if (!ts) return 'None';
    const age = relativePostTime(ts);
    return isLastActivityUndated(feed) ? `${age} (undated)` : age;
  }

  function formatWeeklyCadence(postsPerWeek?: number): string {
    const val = Number(postsPerWeek ?? 0);
    if (!Number.isFinite(val) || val <= 0) return '0/wk';
    return `${Number.isInteger(val) ? val : val.toFixed(1)}/wk`;
  }
</script>

<svelte:head>
  <title>Feeds · Feed Me Maybe</title>
  <meta
    name="description"
    content="Organize your sources, watch feed health, and jump straight into unread stories."
  />
</svelte:head>

<datalist id="feed-categories">
  {#each existingCategories as cat (cat)}
    <option value={cat}></option>
  {/each}
</datalist>

<div class="mx-auto max-w-7xl">
  {#if sessionExpired}
    <div
      data-feed-signin-notice
      role="alert"
      class="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-none border border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] px-4 py-3 text-sm text-[var(--fmm-warning-fg)]"
    >
      <span>Session expired — sign in to manage your feeds.</span>
      <a href={signInHref} class="btn btn-sm preset-filled-primary-500">
        Sign in
      </a>
    </div>
  {/if}
  {#if preservedOfflineSubscribeUrl}
    <div
      data-feed-offline-handoff-notice
      role="status"
      aria-live="polite"
      class="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-none border border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] px-4 py-3 text-sm text-[var(--fmm-warning-fg)]"
    >
      <div class="min-w-0 flex-1 space-y-1">
        <p class="font-medium">
          Subscribing to a new feed requires a connection.
        </p>
        <p class="break-all text-xs opacity-90">
          Shared link kept in this URL:
          <span data-feed-offline-handoff-url class="font-mono">
            {preservedOfflineSubscribeUrl}
          </span>
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="btn btn-sm preset-filled-primary-500"
          onclick={reloadForOfflineHandoff}
        >
          Reload online
        </button>
        <button
          type="button"
          class="btn btn-sm preset-tonal"
          onclick={dismissOfflineHandoffNotice}
        >
          Dismiss
        </button>
      </div>
    </div>
  {/if}
  <StreamHeader eyebrow="Manage your feeds" class="lg:flex-col!">
    {#snippet heading()}
      <h1
        id="feeds-heading"
        class="section-title"
        bind:this={feedsHeadingEl}
        tabindex="-1"
      >
        Feeds
      </h1>
    {/snippet}
    {#snippet subtitle()}
      <p
        class="section-subtitle"
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {#if query.trim() || statusFilter !== 'all'}
          {filteredFeeds.length} of {effectiveFeeds.length} feeds match · {filteredUnread}
          unread stories.
        {:else}
          {effectiveFeeds.length} feeds · {totalUnread} unread stories.
        {/if}
      </p>
    {/snippet}
    {#snippet actions()}
      <button
        type="button"
        class="btn preset-filled-primary-500"
        onclick={() => openAddFeed?.()}
      >
        Add feed
      </button>
      <button
        type="button"
        class="btn preset-tonal"
        aria-expanded={showCreateWebhook}
        onclick={() => {
          showCreateWebhook = !showCreateWebhook;
          createWebhookError = '';
          if (!showCreateWebhook) {
            createdWebhookResult = null;
            copiedCreatedWebhookUrl = false;
          }
        }}
      >
        New webhook feed
      </button>
      <SpinnerButton
        baseClass="btn preset-tonal"
        busy={refreshingAllFeeds}
        ariaDisabled={shouldUseOfflineFeedShelf ||
          refreshingFeedId !== null ||
          isFeedMutationBusy()}
        label="Refresh all"
        busyLabel="Refreshing…"
        onclick={(event) => void handleRefreshAllFeeds(event.currentTarget)}
      />
      <button
        bind:this={importOpmlButtonEl}
        type="button"
        class="btn preset-tonal {importingOpml ? 'cursor-not-allowed' : ''}"
        aria-disabled={importingOpml}
        aria-busy={importingOpml}
        onclick={(event) => {
          opmlImport.importFile(event);
        }}
        onkeydown={(event) => guardAriaDisabledKeydown(event, importingOpml)}
      >
        <span class={importingOpml ? 'opacity-65' : undefined}>
          {importingOpml ? 'Importing…' : 'Import OPML'}
        </span>
      </button>
      <button
        bind:this={importUrlListButtonEl}
        type="button"
        class="btn preset-tonal {importingOpml ? 'cursor-not-allowed' : ''}"
        aria-expanded={urlListImportOpen}
        aria-disabled={importingOpml}
        onclick={(event) => {
          if (guardAriaDisabledClick(event, importingOpml)) return;
          urlListImportOpen = !urlListImportOpen;
        }}
        onkeydown={(event) => guardAriaDisabledKeydown(event, importingOpml)}
      >
        Import URL list
      </button>
      <form
        class="flex items-center gap-1.5"
        onsubmit={(event) => void opmlImport.importRemoteUrl(event)}
      >
        <label class="sr-only" for="feeds-remote-opml-url">
          Remote OPML URL
        </label>
        <input
          bind:this={remoteOpmlInputEl}
          id="feeds-remote-opml-url"
          type="url"
          class="input glass-input min-h-10 w-44 text-xs sm:w-52"
          bind:value={remoteOpmlUrl}
          placeholder="https://…/feeds.opml"
          readonly={importingOpml}
          aria-disabled={importingOpml ? 'true' : undefined}
          onkeydown={(event) =>
            guardAriaDisabledKeydown(event, importingOpml, {
              keys: ['Enter'],
            })}
        />
        <button
          bind:this={remoteOpmlSubmitEl}
          type="submit"
          class="btn preset-tonal shrink-0 text-xs {importingOpml ||
          followingOpmlUrl ||
          !remoteOpmlUrl.trim()
            ? 'cursor-not-allowed opacity-65'
            : ''}"
          aria-disabled={importingOpml ||
            followingOpmlUrl ||
            !remoteOpmlUrl.trim()}
          aria-busy={importingOpml}
          onclick={(event) =>
            guardAriaDisabledClick(
              event,
              importingOpml || followingOpmlUrl || !remoteOpmlUrl.trim(),
            )}
          onkeydown={(event) =>
            guardAriaDisabledKeydown(
              event,
              importingOpml || followingOpmlUrl || !remoteOpmlUrl.trim(),
            )}
        >
          Import URL
        </button>
        <button
          bind:this={remoteOpmlFollowEl}
          type="button"
          class="btn preset-tonal shrink-0 text-xs {importingOpml ||
          followingOpmlUrl ||
          !remoteOpmlUrl.trim()
            ? 'cursor-not-allowed opacity-65'
            : ''}"
          aria-disabled={importingOpml ||
            followingOpmlUrl ||
            !remoteOpmlUrl.trim()}
          aria-busy={followingOpmlUrl}
          onclick={(event) => {
            if (
              guardAriaDisabledClick(
                event,
                importingOpml || followingOpmlUrl || !remoteOpmlUrl.trim(),
              )
            ) {
              return;
            }
            void handleFollowRemoteOpmlUrl(
              event.currentTarget as HTMLElement | null,
            );
          }}
          onkeydown={(event) =>
            guardAriaDisabledKeydown(
              event,
              importingOpml || followingOpmlUrl || !remoteOpmlUrl.trim(),
            )}
        >
          {followingOpmlUrl ? 'Following…' : 'Follow URL'}
        </button>
      </form>
      <div
        bind:this={exportMenuContainerEl}
        class="relative"
        onfocusout={handleExportMenuFocusOut}
      >
        <button
          bind:this={exportMenuTriggerEl}
          type="button"
          id="feeds-export-opml-trigger"
          class="btn preset-tonal inline-flex items-center gap-1.5"
          aria-expanded={exportMenuOpen}
          aria-controls="feeds-export-opml-menu"
          onclick={() => (exportMenuOpen = !exportMenuOpen)}
        >
          <span>Export OPML</span>
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            aria-hidden="true"
            class="transition-transform {exportMenuOpen ? 'rotate-180' : ''}"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
        {#if exportMenuOpen}
          <div
            id="feeds-export-opml-menu"
            role="group"
            aria-label="Export OPML options"
            class="absolute right-0 top-full z-30 mt-2 w-72 rounded-none border border-[var(--fmm-rule)] p-3 shadow-2xl"
            style="background: color-mix(in oklch, var(--color-surface-950) 96%, black);"
          >
            <p
              class="mb-1.5 px-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--fmm-ink-muted)]"
            >
              Subscriptions
            </p>
            <div class="space-y-1">
              <a
                href={buildOpmlExportHref({ status: 'active' })}
                class="flex min-h-9 items-center justify-between rounded-none px-2.5 py-1.5 text-xs text-[var(--fmm-ink)] no-underline hover:bg-[var(--fmm-surface-hover)]"
                onclick={() => void closeExportMenuAndRestoreFocus()}
              >
                <span>Active only</span>
                <span class="text-[var(--fmm-ink-muted)]">
                  {statusCounts.active}
                </span>
              </a>
              <a
                href={buildOpmlExportHref({ status: 'all' })}
                class="flex min-h-9 items-center justify-between rounded-none px-2.5 py-1.5 text-xs text-[var(--fmm-ink)] no-underline hover:bg-[var(--fmm-surface-hover)]"
                onclick={() => void closeExportMenuAndRestoreFocus()}
              >
                <span>All subscriptions</span>
                <span class="text-[var(--fmm-ink-muted)]">
                  {statusCounts.all}
                </span>
              </a>
            </div>
            {#if existingCategories.length > 0}
              <div class="mt-3 border-t border-[var(--fmm-rule)] pt-2.5">
                <div class="mb-2 flex items-center justify-between gap-2 px-2">
                  <span
                    class="whitespace-nowrap text-[11px] font-semibold uppercase tracking-wider text-[var(--fmm-ink-muted)]"
                  >
                    Category folder
                  </span>
                  <div
                    class="inline-flex shrink-0 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] p-0.5"
                    role="group"
                    aria-label="Category export status"
                  >
                    <button
                      type="button"
                      class="whitespace-nowrap rounded-none px-1.5 py-0.5 text-[11px] {exportMenuStatus ===
                      'active'
                        ? 'bg-primary-500/25 font-semibold text-[var(--fmm-accent-fg)]'
                        : 'text-[var(--fmm-ink-muted)] hover:text-[var(--fmm-ink)]'}"
                      aria-pressed={exportMenuStatus === 'active'}
                      onclick={() => (exportMenuStatus = 'active')}
                    >
                      Active only
                    </button>
                    <button
                      type="button"
                      class="whitespace-nowrap rounded-none px-1.5 py-0.5 text-[11px] {exportMenuStatus ===
                      'all'
                        ? 'bg-primary-500/25 font-semibold text-[var(--fmm-accent-fg)]'
                        : 'text-[var(--fmm-ink-muted)] hover:text-[var(--fmm-ink)]'}"
                      aria-pressed={exportMenuStatus === 'all'}
                      onclick={() => (exportMenuStatus = 'all')}
                    >
                      All
                    </button>
                  </div>
                </div>
                <div class="max-h-48 space-y-1 overflow-y-auto">
                  {#each existingCategories as cat (cat)}
                    <a
                      href={buildOpmlExportHref({
                        status: exportMenuStatus,
                        category: cat,
                      })}
                      class="flex min-h-8 items-center justify-between rounded-none px-2.5 py-1 text-xs text-[var(--fmm-ink)] no-underline hover:bg-[var(--fmm-surface-hover)]"
                      onclick={() => void closeExportMenuAndRestoreFocus()}
                    >
                      <span class="truncate">{cat}</span>
                      <span class="ml-2 shrink-0 text-[var(--fmm-ink-muted)]">
                        {getExportCategoryCount(cat, exportMenuStatus)}
                      </span>
                    </a>
                  {/each}
                  {#if hasUncategorizedFeeds}
                    <a
                      href={buildOpmlExportHref({
                        status: exportMenuStatus,
                        uncategorized: true,
                      })}
                      class="flex min-h-8 items-center justify-between rounded-none px-2.5 py-1 text-xs text-[var(--fmm-ink)] no-underline hover:bg-[var(--fmm-surface-hover)]"
                      onclick={() => void closeExportMenuAndRestoreFocus()}
                    >
                      <span class="truncate">Unsorted</span>
                      <span class="ml-2 shrink-0 text-[var(--fmm-ink-muted)]">
                        {getExportCategoryCount('Unsorted', exportMenuStatus)}
                      </span>
                    </a>
                  {/if}
                </div>
              </div>
            {/if}
          </div>
        {/if}
      </div>
      {#if subscribeBookmarkletHref}
        <div
          class="inline-flex max-w-full flex-wrap items-center gap-1 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-1"
          role="group"
          aria-label="Browser subscribe bookmarklet"
          data-subscribe-bookmarklet
        >
          <a
            href={subscribeBookmarkletHref}
            draggable="true"
            class="btn preset-tonal inline-flex cursor-grab items-center gap-1.5 text-xs no-underline active:cursor-grabbing"
            title="Drag to your bookmarks bar to subscribe to any page in Feed Me Maybe"
            onclick={handleBookmarkletClick}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              aria-hidden="true"
            >
              <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" />
            </svg>
            <span>Subscribe in Feed Me Maybe</span>
          </a>
          <button
            type="button"
            class="btn preset-tonal shrink-0 text-xs"
            onclick={() => void copySubscribeBookmarklet()}
          >
            {copiedBookmarklet ? 'Copied' : 'Copy bookmarklet'}
          </button>
        </div>
      {/if}
      <label class="relative block w-full md:w-72">
        <span class="sr-only">Search feeds</span>
        <svg
          class="glass-input-icon pointer-events-none absolute left-3 top-1/2 z-10 -translate-y-1/2 text-[var(--fmm-ink-muted)]"
          xmlns="http://www.w3.org/2000/svg"
          width="17"
          height="17"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
        >
          <circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" />
        </svg>
        <input
          bind:this={searchInputEl}
          class="input glass-input w-full pl-10"
          type="search"
          bind:value={query}
          placeholder="Search feeds"
        />
      </label>
    {/snippet}
  </StreamHeader>

  {#if showCreateWebhook}
    <section
      id="create-webhook-feed-panel"
      class="glass-card mb-6 p-4"
      aria-labelledby="create-webhook-feed-heading"
    >
      <div class="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2
            id="create-webhook-feed-heading"
            class="text-sm font-semibold text-[var(--fmm-ink)]"
          >
            New Webhook Push Feed
          </h2>
          <p class="mt-0.5 text-xs text-[var(--fmm-ink-muted)]">
            Create a push-only feed with a unique JSON ingest URL for scripts,
            alerts, and automations.
          </p>
        </div>
        <button
          type="button"
          class="btn preset-tonal min-h-8 px-2.5 text-xs"
          onclick={() => {
            showCreateWebhook = false;
            createdWebhookResult = null;
            createWebhookError = '';
            copiedCreatedWebhookUrl = false;
          }}
        >
          Close
        </button>
      </div>

      {#if createdWebhookResult}
        <div
          class="space-y-3 rounded-none border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] p-3"
          role="status"
          aria-live="polite"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <p class="text-sm font-medium text-[var(--fmm-ink)]">
              Created <strong>{createdWebhookResult.title}</strong>
            </p>
            {#if createdWebhookResult.tokenPrefix}
              <span class="font-mono text-xs text-[var(--fmm-ink-muted)]">
                Prefix: {createdWebhookResult.tokenPrefix}…
              </span>
            {/if}
          </div>
          <p class="text-xs text-[var(--fmm-warning-fg)]">
            Copy this ingest URL now. For security, the full token is shown only
            once and cannot be retrieved later.
          </p>
          <div class="flex flex-wrap items-center gap-2">
            <label class="sr-only" for="created-webhook-ingest-url">
              Webhook ingest URL
            </label>
            <input
              id="created-webhook-ingest-url"
              type="text"
              readonly
              class="input glass-input min-w-0 flex-1 font-mono text-xs"
              value={createdWebhookResult.webhookUrl}
              onclick={(event) => event.currentTarget.select()}
            />
            <button
              type="button"
              class="btn preset-filled-primary-500 shrink-0 text-xs"
              onclick={() => void copyCreatedWebhookUrl()}
            >
              {copiedCreatedWebhookUrl ? 'Copied' : 'Copy URL'}
            </button>
            <a
              href="/feeds/{createdWebhookResult.feedId}"
              class="btn preset-tonal shrink-0 text-xs no-underline"
            >
              Open feed
            </a>
          </div>
          <p class="font-mono text-[11px] text-[var(--fmm-ink-muted)]">
            POST JSON with <code>title</code>, optional <code>url</code>,
            <code>content_html</code> or <code>content_text</code>,
            <code>author</code>, <code>published_at</code>, and
            <code>tags</code>.
          </p>
        </div>
      {:else}
        <form
          class="grid grid-cols-1 gap-3 md:grid-cols-[1fr_1fr_auto] md:items-end"
          onsubmit={(event) => void handleCreateWebhookFeed(event)}
        >
          <label class="label">
            <span class="mb-1 block text-xs font-medium">Feed Title</span>
            <input
              id="webhook-feed-title"
              type="text"
              class="input glass-input text-sm"
              bind:value={webhookFeedTitle}
              placeholder="e.g., Server Alerts"
              maxlength={200}
              required
              readonly={creatingWebhookFeed}
            />
          </label>
          <label class="label">
            <span class="mb-1 block text-xs font-medium">
              Category (optional)
            </span>
            <input
              id="webhook-feed-category"
              type="text"
              class="input glass-input text-sm"
              list="feeds-webhook-categories"
              bind:value={webhookFeedCategory}
              placeholder="e.g., Ops, Monitoring"
              readonly={creatingWebhookFeed}
            />
          </label>
          <datalist id="feeds-webhook-categories">
            {#each existingCategories as cat (cat)}
              <option value={cat}></option>
            {/each}
          </datalist>
          <SpinnerButton
            type="submit"
            baseClass="btn preset-filled-primary-500 min-h-10 px-4 text-sm"
            busy={creatingWebhookFeed}
            disabled={creatingWebhookFeed}
            label="Create webhook feed"
            busyLabel="Creating…"
          />
          {#if createWebhookError}
            <p
              class="text-xs text-[var(--fmm-error-fg)] md:col-span-3"
              role="alert"
            >
              {createWebhookError}
            </p>
          {/if}
        </form>
      {/if}
    </section>
  {/if}

  {#if urlListImportOpen}
    <BatchUrlImportPanel
      idPrefix="feeds"
      busy={importingOpml}
      class="glass-card mb-6"
      onPreview={async (text, opts) => {
        await opmlImport.importUrlList(text, {
          label: opts?.label,
          trigger: () => opts?.trigger ?? importUrlListButtonEl,
        });
      }}
      onClose={() => {
        urlListImportOpen = false;
      }}
    />
  {/if}

  <OpmlImportSummary
    result={opmlImportResult}
    errorMessage={opmlImportError}
    bind:errorsOpen={opmlErrorsOpen}
    bind:detailsEl={opmlErrorsDetailsEl}
    onDismiss={(trigger) => void opmlImport.dismissSummary(trigger)}
    class="glass-card mb-6"
  />

  {#if effectiveOpmlSubscriptions.length > 0}
    <section
      class="glass-card mb-6 p-4"
      aria-labelledby="followed-opml-lists-heading"
    >
      <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2
            id="followed-opml-lists-heading"
            class="text-sm font-semibold text-[var(--fmm-ink)]"
          >
            Followed OPML lists ({effectiveOpmlSubscriptions.length})
          </h2>
          <p class="text-xs text-[var(--fmm-ink-secondary)]">
            Follow-only daily sync adds newly listed feeds without removing or
            overwriting your existing subscriptions.
          </p>
        </div>
      </div>
      <div class="divide-y divide-[var(--fmm-rule)]">
        {#each effectiveOpmlSubscriptions as sub (sub.id)}
          {const isSyncing = $derived(syncingOpmlSubId === sub.id)}
          {const isToggling = $derived(togglingOpmlSubId === sub.id)}
          {const isDeleting = $derived(deletingOpmlSubId === sub.id)}
          {const rowBusy = $derived(isSyncing || isToggling || isDeleting)}
          {const statusNote = $derived(opmlSubStatusMessages[sub.id])}
          <div
            class="flex flex-col gap-2 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
          >
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <span
                  class="truncate text-sm font-medium text-[var(--fmm-ink)]"
                >
                  {sub.title || sub.url}
                </span>
                {#if !sub.enabled}
                  <span
                    class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--fmm-ink-secondary)]"
                  >
                    Paused
                  </span>
                {:else if sub.last_error}
                  <span
                    class="rounded-none border border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--fmm-error-fg)]"
                  >
                    Sync error
                  </span>
                {:else}
                  <span
                    class="rounded-none border border-[var(--fmm-success-border)] bg-[var(--fmm-success-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--fmm-success-fg)]"
                  >
                    Active
                  </span>
                {/if}
                <span class="text-xs text-[var(--fmm-ink-muted)]">
                  {formatOpmlSyncTime(sub.last_synced_at)}
                </span>
              </div>
              {#if sub.title}
                <p
                  class="truncate text-xs text-[var(--fmm-ink-muted)]"
                  title={sub.url}
                >
                  {sub.url}
                </p>
              {/if}
              {#if sub.last_error}
                <p
                  class="mt-0.5 text-xs text-[var(--fmm-error-fg)]"
                  role="alert"
                >
                  {sub.last_error}
                </p>
              {:else if statusNote}
                <p
                  class="mt-0.5 text-xs text-[var(--fmm-accent-fg)]"
                  role="status"
                >
                  {statusNote}
                </p>
              {/if}
            </div>
            <div class="flex flex-wrap items-center gap-1.5 shrink-0">
              <button
                type="button"
                class="btn preset-tonal min-h-8 px-2.5 py-1 text-xs"
                aria-disabled={rowBusy}
                aria-busy={isSyncing}
                onclick={(event) => {
                  if (guardAriaDisabledClick(event, rowBusy)) return;
                  void handleSyncOpmlSubscription(
                    sub,
                    event.currentTarget as HTMLElement | null,
                  );
                }}
                onkeydown={(event) => guardAriaDisabledKeydown(event, rowBusy)}
              >
                {isSyncing ? 'Syncing…' : 'Sync now'}
              </button>
              <button
                type="button"
                class="btn preset-tonal min-h-8 px-2.5 py-1 text-xs"
                aria-disabled={rowBusy}
                aria-busy={isToggling}
                onclick={(event) => {
                  if (guardAriaDisabledClick(event, rowBusy)) return;
                  void handleToggleOpmlSubscription(
                    sub,
                    event.currentTarget as HTMLElement | null,
                  );
                }}
                onkeydown={(event) => guardAriaDisabledKeydown(event, rowBusy)}
              >
                {isToggling ? 'Saving…' : sub.enabled ? 'Pause' : 'Resume'}
              </button>
              <button
                type="button"
                class="btn preset-tonal min-h-8 px-2.5 py-1 text-xs text-[var(--fmm-error-fg)] hover:bg-[var(--fmm-error-bg)]"
                aria-disabled={rowBusy}
                aria-busy={isDeleting}
                onclick={(event) => {
                  if (guardAriaDisabledClick(event, rowBusy)) return;
                  void handleDeleteOpmlSubscription(
                    sub,
                    event.currentTarget as HTMLElement | null,
                  );
                }}
                onkeydown={(event) => guardAriaDisabledKeydown(event, rowBusy)}
              >
                {isDeleting ? 'Unfollowing…' : 'Unfollow'}
              </button>
            </div>
          </div>
        {/each}
      </div>
    </section>
  {/if}

  {#if effectiveFeeds.length > 0}
    <div class="mb-6 flex flex-wrap items-center justify-between gap-3">
      <div
        class="flex flex-wrap items-center gap-2"
        role="group"
        aria-label="Filter feeds by status"
      >
        {#each [{ key: 'all', label: 'All', count: statusCounts.all }, { key: 'active', label: 'Active', count: statusCounts.active }, { key: 'dormant', label: 'Dormant', count: statusCounts.dormant }, { key: 'suspended', label: 'Suspended', count: statusCounts.suspended }, { key: 'paused', label: 'Paused', count: statusCounts.paused }, { key: 'errored', label: 'Errored', count: statusCounts.errored }] as tab (tab.key)}
          <button
            type="button"
            class="btn px-3 py-1.5 text-xs {statusFilter === tab.key
              ? 'preset-filled-primary-500'
              : 'preset-tonal'}"
            aria-pressed={statusFilter === tab.key}
            onclick={() => (statusFilter = tab.key as StatusFilter)}
          >
            {tab.label} ({tab.count})
          </button>
        {/each}
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <div
          class="flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label="Sort feeds"
        >
          <span class="mr-1 text-xs text-[var(--fmm-ink-muted)]">Sort:</span>
          {#each SORT_OPTIONS as option (option.value)}
            <button
              type="button"
              class="btn px-2.5 py-1.5 text-xs {sortBy === option.value
                ? 'preset-filled-primary-500'
                : 'preset-tonal'}"
              aria-pressed={sortBy === option.value}
              onclick={() => (sortBy = option.value)}
            >
              {option.label}
            </button>
          {/each}
        </div>

        {#if filteredFeeds.length > 0}
          <button
            bind:this={selectShownButtonEl}
            type="button"
            class="btn preset-tonal px-3 py-1.5 text-xs"
            onclick={toggleSelectAllFiltered}
          >
            {allFilteredSelected ? 'Deselect shown' : 'Select shown'}
          </button>
        {/if}
      </div>
    </div>
  {/if}

  {#if selectedIds.length > 0}
    <div
      bind:this={bulkActionsEl}
      class="glass-card sticky top-3 z-20 mb-6 flex flex-col gap-3 p-4 shadow-lg lg:flex-row lg:items-center lg:justify-between"
      role="region"
      aria-label="Bulk feed actions"
      in:fly={{ y: -8, duration: 180 }}
    >
      <div class="flex flex-wrap items-center gap-3">
        <span class="text-sm font-semibold text-[var(--fmm-ink)]">
          {selectedIds.length}
          {selectedIds.length === 1 ? 'feed' : 'feeds'} selected
        </span>
        <button
          type="button"
          class="text-xs text-[var(--fmm-ink-muted)] underline underline-offset-2 hover:text-[var(--fmm-ink)]"
          aria-disabled={batchPending}
          onclick={(event) => {
            if (guardAriaDisabledClick(event, batchPending)) return;
            void clearSelection(event.currentTarget);
          }}
          onkeydown={(event) => guardAriaDisabledKeydown(event, batchPending)}
        >
          Clear
        </button>
        {#if selectedInactiveCount > 0}
          <span
            class="inline-flex items-center gap-1.5 rounded-none border border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] px-2.5 py-1 text-xs text-[var(--fmm-warning-fg)]"
          >
            <svg
              class="h-3.5 w-3.5 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="10" />
              <path d="M12 16v-4" />
              <path d="M12 8h.01" />
            </svg>
            <span>Includes {selectedInactiveCount} inactive in export</span>
          </span>
        {/if}
        {#if selectedConfigSuspendedCount > 0}
          <span class="text-xs text-[var(--fmm-warning-fg)]">
            {#if selectedConfigSuspendedFeeds.length === 1}
              1 feed needs settings recovery ·
              <a
                class="font-medium underline underline-offset-2 hover:text-warning-200"
                href="/feeds/{selectedConfigSuspendedFeeds[0].id}?settings=1"
              >
                Open settings
              </a>
            {:else}
              {selectedConfigSuspendedCount} feeds need settings recovery before retrying
            {/if}
          </span>
        {/if}
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="btn preset-filled-primary-500 px-3 py-1.5 text-xs"
          aria-disabled={batchPending ||
            selectedActiveCount + selectedRetryableSuspendedCount === 0}
          aria-busy={batchPending}
          onclick={(event) => {
            if (
              guardAriaDisabledClick(
                event,
                batchPending ||
                  selectedActiveCount + selectedRetryableSuspendedCount === 0,
              )
            ) {
              return;
            }
            void runBatchAction('retry', event.currentTarget);
          }}
          onkeydown={(event) =>
            guardAriaDisabledKeydown(
              event,
              batchPending ||
                selectedActiveCount + selectedRetryableSuspendedCount === 0,
            )}
        >
          Retry
        </button>
        <button
          type="button"
          class="btn preset-tonal px-3 py-1.5 text-xs"
          aria-disabled={batchPending || selectedPausedCount === 0}
          aria-busy={batchPending}
          onclick={(event) => {
            if (
              guardAriaDisabledClick(
                event,
                batchPending || selectedPausedCount === 0,
              )
            ) {
              return;
            }
            void runBatchAction('enable', event.currentTarget);
          }}
          onkeydown={(event) =>
            guardAriaDisabledKeydown(
              event,
              batchPending || selectedPausedCount === 0,
            )}
        >
          Enable
        </button>
        <button
          type="button"
          class="btn preset-tonal px-3 py-1.5 text-xs"
          aria-disabled={batchPending || selectedPausableCount === 0}
          aria-busy={batchPending}
          onclick={(event) => {
            if (
              guardAriaDisabledClick(
                event,
                batchPending || selectedPausableCount === 0,
              )
            ) {
              return;
            }
            void runBatchAction('disable', event.currentTarget);
          }}
          onkeydown={(event) =>
            guardAriaDisabledKeydown(
              event,
              batchPending || selectedPausableCount === 0,
            )}
        >
          Pause
        </button>
        <a
          href={bulkExportHref}
          aria-disabled={batchPending ? 'true' : undefined}
          class="btn preset-tonal border border-[var(--fmm-accent-border)] px-3 py-1.5 text-xs font-semibold no-underline {batchPending
            ? 'cursor-not-allowed opacity-60'
            : ''}"
          onclick={(event) => {
            if (guardAriaDisabledClick(event, batchPending)) return;
          }}
          onkeydown={(event) => guardAriaDisabledKeydown(event, batchPending)}
        >
          Export OPML ({selectedIds.length})
        </a>
        <span
          aria-hidden="true"
          class="mx-0.5 hidden h-4 w-px bg-[var(--fmm-surface-hover)] sm:inline-block"
        ></span>
        <form
          class="flex items-center gap-2"
          onsubmit={(event) => {
            event.preventDefault();
            if (setCategoryDisabled) return;
            const submitter =
              'submitter' in event && event.submitter instanceof HTMLElement
                ? event.submitter
                : event.currentTarget;
            void runBatchAction(
              'set_category',
              submitter,
              normalizedBatchCategory,
            );
          }}
        >
          <input
            type="text"
            class="input glass-input w-40 py-1.5 text-xs"
            list="feed-categories"
            bind:value={batchCategory}
            placeholder="Category name"
            aria-label="Category for selected feeds"
            readonly={batchPending}
            aria-disabled={batchPending ? 'true' : undefined}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, setCategoryDisabled, {
                keys: ['Enter'],
              })}
          />
          <button
            type="submit"
            class="btn preset-tonal px-3 py-1.5 text-xs"
            aria-disabled={setCategoryDisabled}
            aria-busy={batchPending}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, setCategoryDisabled)) return;
            }}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, setCategoryDisabled)}
          >
            Set category
          </button>
        </form>
        <button
          type="button"
          class="btn preset-tonal px-3 py-1.5 text-xs"
          aria-disabled={clearCategoryDisabled}
          aria-busy={batchPending}
          onclick={(event) => {
            if (guardAriaDisabledClick(event, clearCategoryDisabled)) return;
            void runBatchAction('set_category', event.currentTarget, '');
          }}
          onkeydown={(event) =>
            guardAriaDisabledKeydown(event, clearCategoryDisabled)}
        >
          Clear category
        </button>
        <button
          type="button"
          class="btn preset-tonal-error px-3 py-1.5 text-xs"
          bind:this={batchDeleteButtonEl}
          aria-disabled={batchPending}
          aria-busy={batchPending}
          onclick={(event) => {
            if (guardAriaDisabledClick(event, batchPending)) return;
            requestBatchDelete();
          }}
          onkeydown={(event) => guardAriaDisabledKeydown(event, batchPending)}
        >
          Delete
        </button>
      </div>
    </div>

    {#if confirmingBatchDelete}
      <FeedConfirmDialog
        bind:element={batchConfirmDialogEl}
        idPrefix="confirm-batch-delete"
        tone="danger"
        heading="Confirm feed deletion"
        description={`Delete ${selectedIds.length} selected ${selectedIds.length === 1 ? 'feed' : 'feeds'}? All of their articles will be removed.`}
        warning={formatSavedBookmarkDeleteWarning(
          selectedSavedCount,
          selectedIds.length,
        )}
        confirmLabel="Confirm delete"
        busy={batchPending}
        onConfirm={(triggerEl) => void runBatchAction('delete', triggerEl)}
        onCancel={cancelBatchDelete}
      />
    {/if}
  {/if}

  {#if confirmingUngroupCategory}
    <FeedConfirmDialog
      bind:element={ungroupConfirmDialogEl}
      idPrefix="confirm-ungroup-category"
      tone="warning"
      heading={`Confirm ungrouping ${confirmingUngroupCategory.category}`}
      description={formatUngroupDescription(confirmingUngroupCategory)}
      warning={formatUngroupWarning(confirmingUngroupCategory)}
      confirmLabel="Confirm ungroup"
      busyLabel="Ungrouping…"
      busy={groupActionPending === confirmingUngroupCategory.category}
      onConfirm={(triggerEl) => {
        if (!confirmingUngroupCategory) return;
        void ungroupCategory(confirmingUngroupCategory.category, triggerEl);
      }}
      onCancel={cancelUngroupCategory}
    />
  {/if}

  {#snippet categoryRenameForm(
    category: string,
    formClass = 'flex flex-wrap items-center gap-2',
  )}
    {const pending = $derived(groupActionPending === category)}
    <form
      class={formClass}
      onsubmit={(event) => void saveGroupRename(category, event)}
    >
      <input
        id="feed-group-rename-input-{groupDomKey(category)}"
        type="text"
        class="input glass-input w-56 max-w-full py-1.5 text-sm"
        list="feed-categories"
        bind:value={renamingGroupValue}
        placeholder="Category name"
        aria-label="Category name for {category}"
        readonly={pending}
        aria-disabled={pending ? 'true' : undefined}
        onkeydown={(event) =>
          guardAriaDisabledKeydown(event, pending, { keys: ['Enter'] })}
      />
      <button
        type="submit"
        class="btn preset-filled-primary-500 px-3 py-1.5 text-xs"
        aria-disabled={pending}
        aria-busy={pending}
        onclick={(event) => guardAriaDisabledClick(event, pending)}
        onkeydown={(event) => guardAriaDisabledKeydown(event, pending)}
      >
        Save
      </button>
      <button
        type="button"
        class="btn preset-tonal px-3 py-1.5 text-xs"
        aria-disabled={pending}
        onclick={(event) => {
          if (guardAriaDisabledClick(event, pending)) return;
          void cancelGroupRename();
        }}
        onkeydown={(event) => guardAriaDisabledKeydown(event, pending)}
      >
        Cancel
      </button>
    </form>
  {/snippet}

  {#snippet categoryFeedCount(
    visibleCount: number,
    totalCount: number,
    extraClass = '',
  )}
    <span
      class="{extraClass
        ? `${extraClass} `
        : ''}text-xs uppercase tracking-[0.18em] text-[var(--fmm-ink-muted)]"
    >
      {#if totalCount > visibleCount}
        {visibleCount} of {totalCount} feeds
      {:else}
        {visibleCount} {visibleCount === 1 ? 'feed' : 'feeds'}
      {/if}
    </span>
  {/snippet}

  {#snippet categoryActionButtons(
    category: string,
    feeds: Feed[],
    isNamedCategory: boolean,
    allInGroupSelected: boolean,
    totalInCategory = feeds.length,
  )}
    {const pending = $derived(groupActionPending === category)}
    {const isFilteredCategory = $derived(totalInCategory > feeds.length)}
    {const selectLabel = $derived(
      isFilteredCategory
        ? allInGroupSelected
          ? 'Deselect shown'
          : 'Select shown'
        : allInGroupSelected
          ? 'Deselect all'
          : 'Select all',
    )}
    <button
      type="button"
      class="btn preset-tonal px-2.5 py-1 text-xs"
      onclick={() => toggleSelectCategoryFeeds(feeds)}
      aria-label="{selectLabel} in {category}"
    >
      {selectLabel}
    </button>
    {#if isNamedCategory && renamingGroupCategory !== category}
      <span
        aria-hidden="true"
        data-category-action-divider
        class="mx-0.5 h-4 w-px bg-[var(--fmm-surface-hover)]"
      ></span>
      <button
        id="feed-group-rename-btn-{groupDomKey(category)}"
        type="button"
        class="btn preset-tonal px-2.5 py-1 text-xs"
        aria-disabled={pending}
        onclick={(event) => {
          if (guardAriaDisabledClick(event, pending)) return;
          void startGroupRename(category);
        }}
        onkeydown={(event) => guardAriaDisabledKeydown(event, pending)}
        aria-label="Rename {category}"
      >
        Rename
      </button>
      <button
        id="feed-group-ungroup-btn-{groupDomKey(category)}"
        type="button"
        class="btn preset-tonal-warning border border-[var(--fmm-warning-border)] px-2.5 py-1 text-xs"
        aria-disabled={pending}
        aria-busy={pending}
        onclick={(event) => {
          if (guardAriaDisabledClick(event, pending)) return;
          requestUngroupCategory(category, feeds.length);
        }}
        onkeydown={(event) => guardAriaDisabledKeydown(event, pending)}
        aria-label="Ungroup {category}"
      >
        Ungroup
      </button>
    {/if}
  {/snippet}

  {#snippet feedCard(feed: Feed, index: number)}
    {const isEnabled = $derived(Boolean(feed.enabled))}
    {const snoozedUntil = $derived(
      typeof feed.snoozed_until === 'number' &&
        Number.isFinite(feed.snoozed_until)
        ? feed.snoozed_until
        : null,
    )}
    {const isSnoozed = $derived(isFeedSnoozed(snoozedUntil))}
    {const isRefreshing = $derived(refreshingFeedId === feed.id)}
    {const isToggling = $derived(togglingFeedId === feed.id)}
    {const isSnoozing = $derived(snoozingFeedId === feed.id)}
    {const snoozeMenuOpen = $derived(
      snoozeMenuFeedId === feed.id && !isSnoozed,
    )}
    {const refreshDisabled = $derived(
      !isEnabled ||
        isConfigSuspendedFeed(feed) ||
        refreshingFeedId !== null ||
        refreshingAllFeeds ||
        isFeedMutationBusy(),
    )}
    {const toggleDisabled = $derived(isFeedMutationBusy())}
    {const snoozeDisabled = $derived(isFeedMutationBusy())}
    <div
      class="glass-card glass-card-hover group flex min-h-44 min-w-0 flex-col p-4"
      in:fly={{
        y: 8,
        duration: 260,
        delay: Math.min(index * 25, 160),
      }}
    >
      <div class="flex items-start justify-between gap-2">
        <div class="flex min-w-0 items-start gap-2.5">
          <input
            type="checkbox"
            class="checkbox mt-2 shrink-0"
            checked={selectedSet.has(feed.id)}
            onchange={() => toggleSelect(feed.id)}
            aria-label="Select {feedLabel(feed)}"
          />
          <a
            id="feed-card-link-{feed.id}"
            href="/feeds/{feed.id}"
            class="flex min-w-0 items-center gap-3 no-underline"
          >
            <FeedIcon src={feed.icon_url} variant="card" />
            <div class="min-w-0">
              <h3
                class="truncate font-semibold text-[var(--fmm-ink)] transition-colors group-hover:text-primary-300"
              >
                {feedLabel(feed)}
              </h3>
              {#if feedHostname(feed)}
                <p class="truncate text-xs text-[var(--fmm-ink-muted)]">
                  {feedHostname(feed)}
                </p>
              {/if}
              {#if feed.redirected_from_url}
                <p
                  class="truncate text-[11px] text-[var(--fmm-ink-muted)]"
                  title="Migrated from {feed.redirected_from_url}"
                >
                  Migrated from {safeHostname(feed.redirected_from_url)}
                </p>
              {/if}
            </div>
          </a>
        </div>
        <span
          class="shrink-0 rounded-none px-2 py-1 text-[10px] font-semibold uppercase tracking-wider {statusClass(
            feed,
          )}"
        >
          {statusLabel(feed)}
        </span>
      </div>

      {#if isSnoozed || feed.auth_password_unreadable || feed.cookie_header_unreadable || feed.custom_headers_unreadable}
        <div class="mt-2.5 flex flex-wrap items-center gap-1.5">
          {#if isSnoozed && snoozedUntil !== null}
            <span
              data-snooze-badge
              class="inline-flex items-center px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--fmm-warning-fg); border-radius: 0;"
            >
              Snoozed until {formatSnoozedUntil(snoozedUntil)}
            </span>
          {/if}
          {#if feed.auth_password_unreadable}
            <span
              class="inline-flex items-center px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--fmm-warning-fg); border-radius: 0;"
            >
              Password unreadable
            </span>
          {/if}
          {#if feed.cookie_header_unreadable}
            <span
              class="inline-flex items-center px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--fmm-warning-fg); border-radius: 0;"
            >
              Cookie unreadable
            </span>
          {/if}
          {#if feed.custom_headers_unreadable}
            <span
              class="inline-flex items-center px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--fmm-warning-fg); border-radius: 0;"
            >
              Headers unreadable
            </span>
          {/if}
        </div>
      {/if}

      <div class="my-3">
        {#if editingCategoryFeedId === feed.id}
          <form
            class="flex items-center gap-2"
            onsubmit={(event) => void saveCategoryEdit(feed.id, event)}
          >
            <input
              id="feed-category-input-{feed.id}"
              type="text"
              class="input glass-input min-w-0 flex-1 py-1 text-xs"
              list="feed-categories"
              bind:value={editingCategoryValue}
              placeholder="Category (empty for Unsorted)"
              aria-label="Category for {feedLabel(feed)}"
              readonly={savingCategory}
              aria-disabled={savingCategory ? 'true' : undefined}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, savingCategory, {
                  keys: ['Enter'],
                })}
            />
            <button
              type="submit"
              class="btn preset-filled-primary-500 min-h-6 min-w-6 px-2.5 py-1 text-xs"
              aria-disabled={savingCategory}
              aria-busy={savingCategory}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, savingCategory)) return;
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, savingCategory)}
            >
              Save
            </button>
            <button
              type="button"
              class="btn preset-tonal min-h-6 min-w-6 px-2.5 py-1 text-xs"
              aria-disabled={savingCategory}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, savingCategory)) return;
                void cancelCategoryEdit();
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, savingCategory)}
            >
              Cancel
            </button>
          </form>
        {:else}
          <div class="flex items-center justify-between gap-2 text-xs">
            <span class="min-w-0 truncate text-[var(--fmm-ink-muted)]">
              Category: {normalizeCategory(feed.category) ||
                'Unsorted'}{#if Number(feed.saved_count || 0) > 0}
                · {feed.saved_count} saved{/if}
            </span>
            <button
              id="feed-edit-category-{feed.id}"
              type="button"
              class="btn preset-tonal inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center px-2.5 py-1 text-xs"
              onclick={() => void startCategoryEdit(feed)}
            >
              Edit category
            </button>
          </div>
          <p
            class="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[var(--fmm-ink-muted)]"
          >
            <span>Last post: {formatLastPostLabel(feed)}</span>
            {#if feed.posts_per_week !== undefined || feed.read_count_30d !== undefined || feed.read_rate_30d != null || feed.hidden_rate_30d !== undefined}
              <span class="text-[var(--fmm-ink-muted)]">
                · 30d: {formatWeeklyCadence(feed.posts_per_week)} · {formatRead30dLabel(
                  feed,
                )} · {Number(feed.hidden_rate_30d ?? 0)}% hidden
              </span>
            {/if}
            {#if Boolean(feed.enabled) && !isSuspendedFeed(feed) && Number(feed.quiet_backoff_multiplier ?? 1) > 1}
              <span
                class="inline-flex items-center rounded-none bg-surface-200/10 px-1.5 py-0.5 text-[10px] font-medium text-[var(--fmm-ink-muted)]"
                title={feed.effective_poll_interval_mins
                  ? `Quiet-poll backoff: every ${feed.effective_poll_interval_mins}m`
                  : `Quiet-poll backoff: ${feed.quiet_backoff_multiplier}x interval`}
              >
                {feed.quiet_backoff_multiplier}x quiet backoff
              </span>
            {/if}
          </p>
        {/if}
      </div>

      <a
        href="/feeds/{feed.id}"
        class="mt-auto grid grid-cols-3 gap-2 border-t border-[var(--fmm-rule)] pt-4 text-center no-underline"
      >
        <div>
          <p class="text-lg font-semibold text-[var(--fmm-accent-fg)]">
            {feed.unread_count}
          </p>
          <p class="text-[10px] uppercase tracking-wider text-surface-500">
            Unread
          </p>
        </div>
        <div>
          <p class="text-lg font-semibold text-[var(--fmm-ink-secondary)]">
            {feed.visible_count}
          </p>
          <p class="text-[10px] uppercase tracking-wider text-surface-500">
            Visible
          </p>
        </div>
        <div>
          <p class="text-sm font-semibold text-[var(--fmm-ink-muted)]">
            {relativeTime(lastSuccessTime(feed))}
          </p>
          <p class="text-[10px] uppercase tracking-wider text-surface-500">
            Updated
          </p>
        </div>
      </a>

      {#if Boolean(feed.enabled) && feed.last_error}
        <p class="mt-3 line-clamp-2 text-xs text-[var(--fmm-error-fg)]">
          {#if Number(feed.error_count || 0) > 0}
            {feed.error_count}
            {feed.error_count === 1 ? 'error' : 'errors'} ·
          {/if}{feed.last_error}
        </p>
      {/if}

      {#if Number(feed.crawl_failure_count || 0) > 0}
        <div class="mt-3 flex items-center justify-between gap-2 text-xs">
          <p class="min-w-0 line-clamp-2 text-[var(--fmm-warning-fg)]">
            {feed.crawl_failure_count} failed {feed.crawl_failure_count === 1
              ? 'crawl'
              : 'crawls'}{feed.last_crawl_error
              ? ` · ${feed.last_crawl_error}`
              : ''}
          </p>
          <button
            type="button"
            class="btn preset-tonal min-h-6 min-w-6 shrink-0 px-2.5 py-1 text-xs"
            aria-label={retryingCrawlFeedId === feed.id
              ? `Retrying crawls for ${feedLabel(feed)}`
              : `Retry crawls for ${feedLabel(feed)}`}
            aria-disabled={retryingCrawlFeedId !== null}
            aria-busy={retryingCrawlFeedId === feed.id}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, retryingCrawlFeedId !== null)) {
                return;
              }
              void handleRetryFeedCrawls(feed.id, event.currentTarget);
            }}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, retryingCrawlFeedId !== null)}
          >
            {retryingCrawlFeedId === feed.id
              ? 'Retrying crawls'
              : 'Retry crawls'}
          </button>
        </div>
      {/if}

      <div
        class="mt-3 flex flex-wrap items-center justify-end gap-1.5 border-t border-[var(--fmm-rule)] pt-3"
      >
        {#if feed.source_type !== 'webhook'}
          <button
            id="feed-refresh-{feed.id}"
            type="button"
            class="btn preset-tonal inline-flex min-h-6 min-w-6 items-center justify-center gap-1.5 px-2.5 py-1 text-xs {isRefreshing
              ? 'text-[var(--fmm-accent-fg)]'
              : ''}"
            aria-label={isRefreshing
              ? `Refreshing ${feedLabel(feed)}`
              : `Refresh ${feedLabel(feed)}`}
            aria-disabled={refreshDisabled}
            aria-busy={isRefreshing}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, refreshDisabled)) return;
              void handleRefreshFeed(feed, event.currentTarget);
            }}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, refreshDisabled)}
          >
            {#if isRefreshing}
              <svg
                class="h-3.5 w-3.5 shrink-0 animate-spin"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                aria-hidden="true"
              >
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <polyline points="21 3 21 9 15 9" />
              </svg>
              <span>Refreshing…</span>
            {:else}
              Refresh
            {/if}
          </button>
        {/if}
        <button
          id="feed-toggle-enabled-{feed.id}"
          type="button"
          class="btn inline-flex min-h-6 min-w-6 items-center justify-center px-2.5 py-1 text-xs {isEnabled
            ? 'preset-tonal'
            : 'border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)] hover:bg-primary-500/30'}"
          aria-label={isEnabled
            ? isToggling
              ? `Pausing ${feedLabel(feed)}`
              : `Pause ${feedLabel(feed)}`
            : isToggling
              ? `Resuming ${feedLabel(feed)}`
              : `Resume ${feedLabel(feed)}`}
          aria-disabled={toggleDisabled}
          aria-busy={isToggling}
          onclick={(event) => {
            if (guardAriaDisabledClick(event, toggleDisabled)) return;
            void handleToggleFeedEnabled(feed, event.currentTarget);
          }}
          onkeydown={(event) => guardAriaDisabledKeydown(event, toggleDisabled)}
        >
          {#if isEnabled}
            {isToggling ? 'Pausing…' : 'Pause'}
          {:else}
            {isToggling ? 'Resuming…' : 'Resume'}
          {/if}
        </button>
        {#if isSnoozed}
          <button
            id="feed-unsnooze-{feed.id}"
            type="button"
            class="btn preset-tonal-warning border border-[var(--fmm-warning-border)] inline-flex min-h-6 min-w-6 items-center justify-center px-2.5 py-1 text-xs"
            aria-label={isSnoozing
              ? `Unsnoozing ${feedLabel(feed)}`
              : `Unsnooze ${feedLabel(feed)}`}
            aria-disabled={snoozeDisabled}
            aria-busy={isSnoozing}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, snoozeDisabled)) return;
              void handleSnoozeFeed(feed, null, undefined, event.currentTarget);
            }}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, snoozeDisabled)}
          >
            {isSnoozing ? 'Unsnoozing…' : 'Unsnooze'}
          </button>
        {:else}
          <button
            id="feed-snooze-{feed.id}"
            type="button"
            class="btn preset-tonal inline-flex min-h-6 min-w-6 items-center justify-center px-2.5 py-1 text-xs"
            aria-label={isSnoozing
              ? `Snoozing ${feedLabel(feed)}`
              : `Snooze ${feedLabel(feed)}`}
            aria-expanded={snoozeMenuOpen}
            aria-disabled={snoozeDisabled}
            aria-busy={isSnoozing}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, snoozeDisabled)) return;
              snoozeMenuFeedId = snoozeMenuOpen ? null : feed.id;
            }}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, snoozeDisabled)}
          >
            {isSnoozing ? 'Snoozing…' : 'Snooze'}
          </button>
        {/if}
        <a
          id="feed-settings-{feed.id}"
          href="/feeds/{feed.id}?settings=1"
          class="btn preset-tonal inline-flex min-h-6 min-w-6 items-center justify-center px-2.5 py-1 text-xs no-underline"
          aria-label="Settings for {feedLabel(feed)}"
        >
          Settings
        </a>
      </div>
      {#if snoozeMenuOpen}
        <div
          class="mt-2 flex flex-wrap items-center justify-end gap-1.5"
          role="group"
          aria-label="Snooze duration for {feedLabel(feed)}"
        >
          {#each FEED_SNOOZE_PRESETS as preset (preset.id)}
            <button
              type="button"
              class="btn preset-tonal min-h-6 px-2 py-0.5 text-xs"
              aria-label="Snooze {feedLabel(feed)} for {preset.label}"
              aria-disabled={snoozeDisabled}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, snoozeDisabled)) return;
                void handleSnoozeFeed(
                  feed,
                  preset.durationMs,
                  preset.label,
                  event.currentTarget,
                );
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, snoozeDisabled)}
            >
              {preset.label}
            </button>
          {/each}
        </div>
      {/if}
    </div>
  {/snippet}

  {#if effectiveFeeds.length === 0}
    <div class="glass-card p-10 text-center" in:fade={{ duration: 260 }}>
      <p class="text-lg font-semibold text-[var(--fmm-ink)]">No feeds yet</p>
      <p class="section-subtitle mt-2">Add a feed to start reading.</p>
    </div>
  {:else if sortedFeeds.length === 0}
    <div class="glass-card p-10 text-center" in:fade={{ duration: 260 }}>
      <p class="text-lg font-semibold text-[var(--fmm-ink)]" role="status">
        No feeds match your current filter.
      </p>
      <button
        class="btn preset-tonal mt-5"
        type="button"
        onclick={(event) => void clearFilters(event.currentTarget)}
      >
        Clear filters
      </button>
    </div>
  {:else if sortBy === 'category'}
    <div class="space-y-10">
      {#each groupedFeeds as [category, feeds], groupIndex (category)}
        {const isNamedCategory = $derived(
          feeds.some((feed) => Boolean(normalizeCategory(feed.category))),
        )}
        {const allInGroupSelected = $derived(areAllGroupFeedsSelected(feeds))}
        {const totalInCategory = $derived(
          totalCategoryCounts[category] ?? feeds.length,
        )}
        <section
          data-feed-category-section={category}
          in:fly={{
            y: 10,
            duration: 320,
            delay: Math.min(groupIndex * 45, 240),
          }}
        >
          <div
            class="mb-3 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between"
          >
            <div class="min-w-0 flex-1">
              <p class="eyebrow text-[var(--fmm-ink-muted)]">Category</p>
              {#if isNamedCategory && renamingGroupCategory === category}
                {@render categoryRenameForm(
                  category,
                  'mt-1 flex flex-wrap items-center gap-2',
                )}
              {:else}
                <h2 class="text-xl font-semibold text-[var(--fmm-ink)]">
                  {#if isNamedCategory}
                    <a href="/?category={encodeURIComponent(category)}">
                      {category}
                    </a>
                  {:else}
                    {category}
                  {/if}
                </h2>
              {/if}
            </div>
            <div class="flex flex-wrap items-center gap-2">
              {@render categoryFeedCount(feeds.length, totalInCategory, 'mr-1')}
              {@render categoryActionButtons(
                category,
                feeds,
                isNamedCategory,
                allInGroupSelected,
                totalInCategory,
              )}
            </div>
          </div>

          <div class="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {#each feeds as feed, index (feed.id)}
              {@render feedCard(feed, index)}
            {/each}
          </div>
        </section>
      {/each}
    </div>
  {:else}
    {#if visibleNamedCategories.length > 0}
      <section aria-label="Categories" class="glass-card mb-6 p-4">
        <p class="eyebrow mb-3 text-[var(--fmm-ink-muted)]">Categories</p>
        <div class="flex flex-col gap-3">
          {#each visibleNamedCategories as [category, feeds] (category)}
            {const allInGroupSelected = $derived(
              areAllGroupFeedsSelected(feeds),
            )}
            {const totalInCategory = $derived(
              totalCategoryCounts[category] ?? feeds.length,
            )}
            <div
              data-feed-category-section={category}
              class="flex flex-col gap-2 border-b border-[var(--fmm-rule)] pb-3 last:border-b-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
            >
              <div class="min-w-0 flex-1">
                {#if renamingGroupCategory === category}
                  {@render categoryRenameForm(category)}
                {:else}
                  <div class="flex flex-wrap items-baseline gap-2">
                    <a
                      href="/?category={encodeURIComponent(category)}"
                      class="text-sm font-semibold text-[var(--fmm-ink)] hover:text-primary-300"
                    >
                      {category}
                    </a>
                    {@render categoryFeedCount(feeds.length, totalInCategory)}
                  </div>
                {/if}
              </div>
              <div class="flex flex-wrap items-center gap-2">
                {@render categoryActionButtons(
                  category,
                  feeds,
                  true,
                  allInGroupSelected,
                  totalInCategory,
                )}
              </div>
            </div>
          {/each}
        </div>
      </section>
    {/if}
    <div class="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      {#each sortedFeeds as feed, index (feed.id)}
        {@render feedCard(feed, index)}
      {/each}
    </div>
  {/if}

  <OpmlImportPreviewModal
    open={opmlPreview !== null}
    preview={opmlPreview?.preview ?? null}
    busy={opmlPreviewBusy}
    sourceLabel={opmlPreview?.sourceLabel ?? ''}
    title={opmlPreview?.title}
    allExistingMessage={opmlPreview?.allExistingMessage}
    invalidHeading={opmlPreview?.invalidHeading}
    duplicateBadgeLabel={opmlPreview?.duplicateBadgeLabel}
    emptyMessage={opmlPreview?.emptyMessage}
    onConfirm={async (selectedFeedUrls) => {
      await opmlPreview?.confirm(selectedFeedUrls);
    }}
    onCancel={() => {
      opmlPreview?.cancel();
    }}
  />
</div>
