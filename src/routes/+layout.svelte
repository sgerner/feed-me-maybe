<script lang="ts">
  import { fromAction } from 'svelte/attachments';
  import '../app.css';
  import { onMount, setContext, tick, untrack } from 'svelte';
  import { SvelteURLSearchParams } from 'svelte/reactivity';
  import {
    DEFAULT_READER_TYPOGRAPHY,
    isReaderTypographyStorageEvent,
    READER_TYPOGRAPHY_CHANGED_EVENT,
    readReaderTypography,
    resolveReaderTypographyCssVars,
    type ReaderTypographyPreferences,
  } from '#lib/reader-typography.ts';
  import {
    deferElementImageSources,
    extractArticleHeadings,
    parseSrcsetCandidates,
    renderContent,
    resolveReaderAnchorFocusTarget,
    restoreElementImageSources,
    stripHtmlToText,
    type ReaderHeading,
  } from '#lib/utils/format.ts';
  import {
    isImageTargetUrl,
    normalizeArticleImageUrl,
    normalizeImageTitleText,
    resolveArticleImageCaption,
    shouldShowArticleHero,
  } from '#lib/utils/article-images.ts';
  import {
    computeActiveHeadingId,
    createReadingProgressCache,
    createScrollFrameCoalescer,
    extractReaderLinkFragment,
    filterReaderOutlineHeadings,
    findReaderFragmentTarget,
    focusOutlineHeadingLink,
    getUnmodifiedPrimaryClickTarget,
    hasNonCollapsedTextSelection,
    hasReachedSavedReadThreshold,
    isUnmodifiedPrimaryClick,
    openClosedDetailsAncestors,
    READING_CHECKPOINT_DEBOUNCE_MS,
    resolveHeadingElements,
    scrollElementIntoContainer,
    type CachedHeadingEntry,
  } from '#lib/client/reader-scroll.ts';
  import {
    clampSpeechRate,
    clearActiveSpeechBlockState,
    clearReaderMediaSession,
    createReaderSpeechUtterance,
    DEFAULT_SPEECH_AUTO_ADVANCE,
    DEFAULT_SPEECH_RATE,
    extractReaderSpeechBlocks,
    findClickedSpeechBlockIndex,
    findInitialSpeechBlockIndex,
    formatSpeechRate,
    formatSpokenBlockDescription,
    getAvailableSpeechVoices,
    groupSpeechVoicesByLanguage,
    isSpeechPreferenceStorageEvent,
    MAX_SPEECH_RATE,
    MIN_SPEECH_RATE,
    readStoredSpeechAutoAdvance,
    readStoredSpeechPreferences,
    readStoredSpeechRate,
    readStoredSpeechVoice,
    resolveReaderSpeechShortcut,
    setActiveSpeechBlockState,
    SPEECH_PREFERENCES_CHANGED_EVENT,
    SPEECH_RATE_STEP,
    syncReaderMediaSession,
    syncSelectElementValue,
    writeStoredSpeechAutoAdvance,
    writeStoredSpeechRate,
    writeStoredSpeechVoice,
    type ReaderSpeechBlock,
    type SpeechPlaybackState,
  } from '#lib/utils/reader-tts.ts';
  import {
    cancelReaderSpeech,
    configureReaderSpeech,
    getActiveSpeechEngine,
    getReaderSpeech,
    getSpeechChunkOptions,
    isReaderSpeechSupported,
    prepareReaderSpeech,
    readStoredEnhancedVoice,
    type ReaderUtterance,
  } from '#lib/client/reader-speech.ts';
  import { findSpeechVoice, type SpeechEngine } from '#lib/speech-engine.ts';
  import {
    notifyPlaybackStarted,
    registerPlaybackSource,
  } from '#lib/utils/media-session.ts';
  import { resolveArticlePrimaryExternalUrl } from '#lib/utils/article-links.ts';
  import {
    formatEnclosureSize,
    resolveReaderEnclosure,
  } from '#lib/utils/enclosure.ts';
  import { page } from '$app/state';
  import { navigating } from '$app/state';
  import {
    addToast,
    getToasts,
    pauseToast,
    removeToast,
    resumeToast,
  } from '#lib/stores/toast.svelte.ts';
  import { themeStore } from '#lib/stores/theme.svelte.ts';
  import { fade, fly } from 'svelte/transition';
  import { afterNavigate, goto, invalidate, refreshAll } from '$app/navigation';
  import AudioMiniPlayer from '#lib/components/AudioMiniPlayer.svelte';
  import PWABanner from '#lib/components/PWABanner.svelte';
  import BrandMark from '#lib/components/BrandMark.svelte';
  import FeedIcon from '#lib/components/FeedIcon.svelte';
  import FeedSubscriptionForm, {
    type FeedSubscriptionSuccessMeta,
  } from '#lib/components/FeedSubscriptionForm.svelte';
  import KeyboardShortcuts from '#lib/components/KeyboardShortcuts.svelte';
  import ModalHeader from '#lib/components/ModalHeader.svelte';
  import OpmlImportPreviewModal from '#lib/components/OpmlImportPreviewModal.svelte';
  import QuickJumpModal from '#lib/components/QuickJumpModal.svelte';
  import {
    createOpmlImportController,
    type OpmlImportPreviewState,
  } from '#lib/client/opml-import.ts';
  import {
    formatEmptyPickMessage,
    type ArticlePickerScope,
  } from '#lib/article-picker.ts';
  import { pickRandomArticle } from '#lib/client/article-picker.ts';
  import type { QuickJumpCommandInput } from '#lib/utils/quick-jump.ts';
  import SpinnerButton from '#lib/components/SpinnerButton.svelte';
  import ToggleButton from '#lib/components/ToggleButton.svelte';
  import { attachFocusTrap } from '#lib/utils/focus-trap.ts';
  import {
    createFocusGuard,
    focusFirstAvailable,
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
    isBodyOrMissingFocus,
    isFocusWithin,
    runWithFocusHandoff,
  } from '#lib/utils/focus.ts';
  import {
    createShortcutDispatcher,
    isModalTargetOrOpen,
    isQuickJumpShortcut,
    SHORTCUT_SHELL_CONTEXT_KEY,
    type ShortcutShellContext,
  } from '#lib/utils/keyboard-shortcuts.ts';
  import {
    applyFeedStateMutationToCategories,
    applyFeedStateMutationToFeeds,
    applyFeedStateMutationToSearches,
    buildCategoryStreamHref,
    buildFeedStreamHref,
    FEED_STATE_SYNC_EVENT,
    type FeedStateMutation,
    type FeedStateSyncEventDetail,
    filterSidebarFeedGroups,
    getActiveArticleSort,
    getOpenSidebarCategories,
    getReaderFocusMode,
    getSidebarUnreadOnly,
    getUnreadToggleHref,
    isArticleStreamPathname,
    READER_FOCUS_CONTEXT_KEY,
    type ReaderFocusContext,
    resolveAutoExpandedSidebarTargets,
    setReaderFocusMode,
    setSessionArticleSort,
    setSidebarUnreadOnly,
    SHELL_FEED_STATE_CONTEXT_KEY,
    buildScopedSearchHref,
    type ShellFeedStateContext,
    SIDEBAR_STATE_CHANGE_EVENT,
    toggleSidebarCategoryOpen,
    withPreservedArticleSort,
  } from '#lib/utils/sidebar-state.ts';
  import { normalizeCategory } from '#lib/category.ts';
  import { hasFeedHandoffParam } from '#lib/share-target.ts';
  import {
    buildPinnedSearchQuery,
    findActiveSavedSearchId,
    resolveEffectiveSearchSort,
  } from '#lib/search-query.ts';

  import {
    buildSignInHref,
    clearSessionExpired,
    isSessionExpired,
    isSignedInShellActive,
    markSessionExpired,
    performLogout,
    subscribeSessionAuth,
  } from '#lib/client/auth.ts';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import {
    isServiceWorkerRegistrationAllowed,
    registerAuthenticatedServiceWorker,
  } from '#lib/client/pwa.ts';
  import { syncFeeds } from '#lib/feeds.ts';
  import {
    parseArticleUpdatedPayload,
    type ArticleUpdatedEventDetail,
  } from '#lib/client/reader-crawl.ts';
  import {
    safeExternalArticleUrl,
    shouldRecordArticleOpen,
  } from '#lib/client/open-article.ts';
  import {
    dispatchOfflineSyncReconciled,
    invalidateReaderCounts,
  } from '#lib/client/triage.ts';
  import {
    clearReaderSessionState,
    getQueueDismissalChange,
    isActiveArticleReaderPage,
    READER_QUEUE_STORAGE_KEY,
    resolveOfflineQueueNeighbors,
    serializeReaderQueue,
    validateStreamOrigin,
  } from '#lib/reader-queue.ts';
  import type { LayoutProps } from './$types';
  import {
    activateOfflineUser,
    applyMutationToArticle,
    cacheLayoutFeedSummary,
    cacheArticles,
    getClearGeneration,
    cancelScheduledOfflineArticleBodyRefresh,
    dismissBlockedOfflineMutations,
    enqueueOfflineMutation,
    getOfflineSyncStatus,
    getCachedArticleById,
    getCachedArticles,
    getCachedLayoutFeedSummary,
    hasSyntheticOfflineFallback,
    isOfflineQueueDrained,
    type CachedLayoutFeedItem,
    type CachedLayoutFeedSummary,
    type OfflineArticle,
    type OfflineMutationType,
    type OfflineOutboxChangeDetail,
    type OfflineReadingCheckpoint,
    installOfflineSync,
    OFFLINE_OUTBOX_CHANGE_EVENT,
    OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
    persistOfflineGlobalSettings,
    retryBlockedOfflineMutations,
    scheduleOfflineArticleBodyRefresh,
  } from '#lib/offline/index.ts';

  let sidebarOpen = $state(false);
  let isMobileViewport = $state(false);
  let readerFocusMode = $state(false);
  let sidebarEl = $state<HTMLElement | null>(null);
  let mainContentEl = $state<HTMLElement | null>(null);
  let mobileMoreButtonEl = $state<HTMLButtonElement | null>(null);
  let desktopSyncStatusEl = $state<HTMLDivElement | null>(null);
  let mobileSyncStatusEl = $state<HTMLDivElement | null>(null);
  let sidebarOpener: HTMLElement | null = null;
  let showShortcuts = $state(false);
  let shortcutsPreviouslyFocused = $state<HTMLElement | null>(null);
  let showQuickJump = $state(false);
  let quickJumpPreviouslyFocused = $state<HTMLElement | null>(null);
  let pendingQuickJumpFocus = false;
  let suppressQuickJumpCleanupFocus = $state(false);
  let sidebarStateHydrated = $state(false);
  let openCategories = $state<string[]>([]);
  let sessionOpenedCategories = $state<string[]>([]);
  let sidebarUnreadOnly = $state(false);
  let lastAutoExpandedRouteKey = '';
  let syncing = $state(false);
  let browserOffline = $state(
    typeof navigator !== 'undefined' && navigator.onLine === false,
  );
  let offlineState = $state<
    'online' | 'offline' | 'queued' | 'blocked' | 'syncing'
  >('online');
  let queuedActions = $state(0);
  let syncNeedsAttention = $state(false);
  let syncNeedsSignIn = $state(isSessionExpired());
  let coordinatorNeedsSignIn = $state(isSessionExpired());
  let liveStreamNeedsSignIn = $state(false);
  let showAddFeedModal = $state(false);
  let addFeedInitialUrl = $state('');
  let addFeedAutoPreview = $state(false);
  let addFeedBusy = $state(false);
  let addFeedBlogrollBusy = $state(false);
  let addFeedBlogrollPreviewOpen = $state(false);
  let addFeedBlogrollOpmlPreview = $state<OpmlImportPreviewState | null>(null);
  let addFeedBlogrollOpmlPreviewBusy = $state(false);
  let addFeedBlogrollTriggerEl: HTMLElement | null = null;
  let addFeedDialogEl = $state<HTMLDivElement | null>(null);
  let addFeedPreviouslyFocused: HTMLElement | null = null;
  let suppressAddFeedCleanupFocus = false;
  let stopOfflineSync: (() => void) | null = null;
  let loggingOut = $state(false);
  let logoutButtonEl = $state<HTMLButtonElement | null>(null);
  let signedOut = $state(false);
  let signedOutSessionId = $state<string | null>(null);
  let {
    children,
    data,
  }: {
    children: LayoutProps['children'];
    data: Omit<
      LayoutProps['data'],
      'savedSearches' | 'globalSettings' | 'setupComplete' | 'proxyAvailable'
    > & {
      savedSearches?: LayoutProps['data']['savedSearches'];
      setupComplete?: LayoutProps['data']['setupComplete'];
      proxyAvailable?: LayoutProps['data']['proxyAvailable'];
      globalSettings?: Omit<
        NonNullable<LayoutProps['data']['globalSettings']>,
        | 'defaultArticleSort'
        | 'defaultFeedFilter'
        | 'markReadOnScroll'
        | 'keywordSpotlights'
      > & {
        markReadOnScroll?: NonNullable<
          LayoutProps['data']['globalSettings']
        >['markReadOnScroll'];
        defaultArticleSort?: NonNullable<
          LayoutProps['data']['globalSettings']
        >['defaultArticleSort'];
        defaultFeedFilter?: NonNullable<
          LayoutProps['data']['globalSettings']
        >['defaultFeedFilter'];
        keywordSpotlights?: NonNullable<
          LayoutProps['data']['globalSettings']
        >['keywordSpotlights'];
      };
    };
  } = $props();
  const toasts = getToasts();
  const sessionId = $derived(data.sessionId);
  const isFallbackLayout = $derived(hasSyntheticOfflineFallback(data));
  const isSignedOutPendingLogin = $derived(
    signedOut &&
      (!sessionId || isFallbackLayout || sessionId === signedOutSessionId),
  );
  const effectiveSessionId = $derived(
    isSignedOutPendingLogin ? undefined : sessionId,
  );
  const isLoginRoute = $derived(
    page.url.pathname === '/login' || page.url.pathname.startsWith('/login/'),
  );
  const showAppShell = $derived(
    isSignedInShellActive(
      effectiveSessionId,
      page.url.pathname,
      data.setupComplete,
      isFallbackLayout && !signedOut,
    ),
  );
  const userId = $derived(String(data.userId || 'admin'));
  const addFeedModalBusy = $derived(
    addFeedBusy ||
      addFeedBlogrollBusy ||
      addFeedBlogrollOpmlPreviewBusy ||
      addFeedBlogrollPreviewOpen,
  );

  function resetAddFeedBlogrollPreview() {
    addFeedBlogrollOpmlPreview = null;
    addFeedBlogrollOpmlPreviewBusy = false;
    addFeedBlogrollBusy = false;
    addFeedBlogrollPreviewOpen = false;
    addFeedBlogrollTriggerEl = null;
  }

  const addFeedBlogrollOpmlImport = createOpmlImportController({
    getUserScope: () => userId,
    isBusy: () =>
      addFeedBusy || addFeedBlogrollBusy || addFeedBlogrollOpmlPreviewBusy,
    setBusy: (busy) => {
      addFeedBlogrollBusy = busy;
    },
    setResult: () => {},
    setError: () => {},
    setErrorsOpen: () => {},
    getErrorsDetailsEl: () => null,
    getRemoteUrl: () => '',
    setRemoteUrl: () => {},
    getFileTriggerEl: () => addFeedBlogrollTriggerEl,
    getRemoteInputEl: () => addFeedBlogrollTriggerEl,
    getRemoteSubmitEl: () => addFeedBlogrollTriggerEl,
    setPreview: (state) => {
      if (state !== null && (!showAddFeedModal || !showAppShell)) {
        addFeedBlogrollOpmlPreview = null;
        addFeedBlogrollPreviewOpen = false;
        return;
      }
      addFeedBlogrollOpmlPreview = state;
      addFeedBlogrollPreviewOpen = state !== null;
    },
    setPreviewBusy: (busy) => {
      addFeedBlogrollOpmlPreviewBusy = busy;
    },
    fallbackFocus: [
      () => addFeedBlogrollTriggerEl,
      () => addFeedDialogEl,
      () => mainContentEl,
    ],
    refresh: async () => {
      await refreshAll();
    },
  });

  async function handleInspectAddFeedBlogroll(
    blogrollUrl: string,
    trigger?: HTMLElement | null,
  ) {
    addFeedBlogrollTriggerEl = trigger ?? null;
    await addFeedBlogrollOpmlImport.previewRemoteUrl(blogrollUrl, {
      trigger: () => trigger ?? addFeedBlogrollTriggerEl ?? addFeedDialogEl,
    });
  }
  let cachedLayoutSummary = $state<CachedLayoutFeedSummary | null>(null);
  let cachedPinnedSearches = $state<NonNullable<typeof data.pinnedSearches>>(
    [],
  );

  $effect(() => {
    if (
      signedOut &&
      !isFallbackLayout &&
      sessionId &&
      sessionId !== 'offline' &&
      sessionId !== signedOutSessionId
    ) {
      signedOut = false;
      signedOutSessionId = null;
    }
  });

  let lastObservedSessionId: string | undefined = undefined;
  $effect(() => {
    const currentSessionId = effectiveSessionId;
    if (isFallbackLayout || currentSessionId === 'offline') {
      return;
    }
    if (
      currentSessionId &&
      lastObservedSessionId !== undefined &&
      currentSessionId !== lastObservedSessionId
    ) {
      liveStreamNeedsSignIn = false;
      clearSessionExpired();
      void refreshOfflineStatus(userId);
    }
    lastObservedSessionId = currentSessionId;
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    coordinatorNeedsSignIn = isSessionExpired();
    return subscribeSessionAuth((expired) => {
      coordinatorNeedsSignIn = expired;
      if (expired) {
        syncNeedsSignIn = true;
        if (!isOffline()) {
          applyOfflineStatus(queuedActions, true);
        }
      } else {
        liveStreamNeedsSignIn = false;
      }
      void refreshOfflineStatus(userId);
    });
  });

  let invalidatedLoginSessionId: string | null = null;
  $effect(() => {
    if (!isLoginRoute) {
      invalidatedLoginSessionId = null;
      return;
    }
    if (sessionId && invalidatedLoginSessionId !== sessionId) {
      invalidatedLoginSessionId = sessionId;
      void invalidate('app:reader-counts');
    }
  });

  let lastLiveFeeds = $state<CachedLayoutFeedItem[]>([]);
  let lastLiveFeedCategories = $state<string[] | undefined>(undefined);
  let lastLivePinnedSearches = $state<NonNullable<typeof data.pinnedSearches>>(
    [],
  );
  let lastLiveSavedSearches = $state<NonNullable<typeof data.savedSearches>>(
    [],
  );
  let lastLiveUserId = $state('admin');
  let lastLiveTotalFeeds = $state(0);
  let lastLivePausedFeeds = $state(0);
  type PendingShellFeedMutation = {
    id: number;
    mutation: FeedStateMutation;
    baseFeedsRef: unknown;
    pruneOnNextServerData: boolean;
  };
  let pendingShellFeedMutations = $state.raw<PendingShellFeedMutation[]>([]);
  let lastServerFeedsRef: unknown = undefined;

  const baseShellFeeds = $derived.by(() => {
    if (
      isFallbackLayout &&
      (!Array.isArray(data.feeds) || data.feeds.length === 0)
    ) {
      return lastLiveFeeds.length > 0
        ? lastLiveFeeds
        : (cachedLayoutSummary?.feeds ?? []);
    }
    return data.feeds || [];
  });
  const baseShellFeedCategories = $derived.by(() => {
    if (
      isFallbackLayout &&
      (!Array.isArray(data.feedCategories) || data.feedCategories.length === 0)
    ) {
      return lastLiveFeedCategories ?? cachedLayoutSummary?.feedCategories;
    }
    return data.feedCategories;
  });
  const shellFeeds = $derived.by(() => {
    let current = baseShellFeeds;
    for (const entry of pendingShellFeedMutations) {
      current = applyFeedStateMutationToFeeds(current, entry.mutation, {
        activeOnly: false,
      });
    }
    return current;
  });
  const activeShellFeeds = $derived(
    shellFeeds.filter((feed) => feed.enabled !== false && feed.enabled !== 0),
  );
  const shellPausedFeedCount = $derived(
    shellFeeds.filter((feed) => feed.enabled === false || feed.enabled === 0)
      .length,
  );
  const shellFeedCategories = $derived.by(() => {
    let current = baseShellFeedCategories;
    for (const entry of pendingShellFeedMutations) {
      current = applyFeedStateMutationToCategories(current, entry.mutation);
    }
    return current;
  });
  const effectivePausedFeeds = $derived(
    shellFeeds.length > 0
      ? Math.max(
          shellPausedFeedCount,
          pendingShellFeedMutations.length === 0
            ? isFallbackLayout
              ? Number(
                  data.pausedFeeds ||
                    cachedLayoutSummary?.pausedFeeds ||
                    lastLivePausedFeeds ||
                    0,
                )
              : Number(data.pausedFeeds ?? 0)
            : 0,
        )
      : isFallbackLayout
        ? Number(
            data.pausedFeeds ||
              cachedLayoutSummary?.pausedFeeds ||
              lastLivePausedFeeds ||
              0,
          )
        : Number(data.pausedFeeds ?? 0),
  );
  const effectiveTotalFeeds = $derived(
    shellFeeds.length > 0 && pendingShellFeedMutations.length > 0
      ? shellFeeds.length
      : isFallbackLayout
        ? Number(
            data.totalFeeds ||
              cachedLayoutSummary?.totalFeeds ||
              lastLiveTotalFeeds ||
              shellFeeds.length,
          )
        : Number(data.totalFeeds ?? shellFeeds.length),
  );

  $effect(() => {
    if (!effectiveSessionId && (!isFallbackLayout || signedOut)) {
      lastLiveFeeds = [];
      lastLiveFeedCategories = undefined;
      lastLivePinnedSearches = [];
      lastLiveSavedSearches = [];
      lastLiveUserId = 'admin';
      lastLiveTotalFeeds = 0;
      lastLivePausedFeeds = 0;
      pendingShellFeedMutations = [];
      lastServerFeedsRef = undefined;
      sessionOpenedCategories = [];
      lastAutoExpandedRouteKey = '';
      return;
    }
    if (!isFallbackLayout) {
      const serverFeedsChanged = data.feeds !== lastServerFeedsRef;
      lastServerFeedsRef = data.feeds;
      if (serverFeedsChanged && pendingShellFeedMutations.length > 0) {
        const remaining = pendingShellFeedMutations
          .filter((entry) => !entry.pruneOnNextServerData)
          .map((entry) =>
            entry.baseFeedsRef === data.feeds
              ? entry
              : { ...entry, baseFeedsRef: data.feeds },
          );
        if (remaining.length !== pendingShellFeedMutations.length) {
          pendingShellFeedMutations = remaining;
          return;
        }
      }
      lastLiveFeeds = shellFeeds;
      lastLiveFeedCategories = Array.isArray(shellFeedCategories)
        ? shellFeedCategories
        : undefined;
      lastLivePinnedSearches = pinnedSearches;
      lastLiveSavedSearches = shellSavedSearches;
      lastLiveUserId = String(data.userId || 'admin');
      lastLivePausedFeeds = effectivePausedFeeds;
      lastLiveTotalFeeds = Number(data.totalFeeds ?? shellFeeds.length);
    }
  });
  const sidebarFilteredSources = $derived(
    filterSidebarFeedGroups(activeShellFeeds, sidebarUnreadOnly),
  );
  const openCategorySet = $derived(new Set(openCategories));
  let sessionSortRevision = $state(0);
  let optimisticDefaultSort = $state<'ranked' | 'newest' | 'oldest' | null>(
    null,
  );
  let optimisticDefaultFeedFilter = $state<'all' | 'unread' | null>(null);
  const effectiveGlobalSettings = $derived(
    isFallbackLayout && !data.globalSettings
      ? cachedLayoutSummary?.globalSettings
      : (data.globalSettings ?? cachedLayoutSummary?.globalSettings),
  );
  const serverDefaultArticleSort = $derived<'ranked' | 'newest' | 'oldest'>(
    effectiveGlobalSettings?.defaultArticleSort === 'newest' ||
      effectiveGlobalSettings?.defaultArticleSort === 'oldest'
      ? effectiveGlobalSettings.defaultArticleSort
      : 'ranked',
  );
  const serverDefaultFeedFilter = $derived<'all' | 'unread'>(
    effectiveGlobalSettings?.defaultFeedFilter === 'unread' ? 'unread' : 'all',
  );
  $effect(() => {
    void serverDefaultArticleSort;
    void serverDefaultFeedFilter;
    optimisticDefaultSort = null;
    optimisticDefaultFeedFilter = null;
  });
  const defaultArticleSort = $derived<'ranked' | 'newest' | 'oldest'>(
    optimisticDefaultSort ?? serverDefaultArticleSort,
  );
  const defaultFeedFilter = $derived<'all' | 'unread'>(
    optimisticDefaultFeedFilter ?? serverDefaultFeedFilter,
  );
  let lastObservedDefaultSort: 'ranked' | 'newest' | 'oldest' | null = null;
  $effect(() => {
    const nextDefault = defaultArticleSort;
    if (
      lastObservedDefaultSort !== null &&
      nextDefault !== lastObservedDefaultSort &&
      !isArticleStreamPathname(page.url.pathname)
    ) {
      setSessionArticleSort(nextDefault);
      sessionSortRevision += 1;
    }
    lastObservedDefaultSort = nextDefault;
  });
  const activeArticleSort = $derived.by(() => {
    void sessionSortRevision;
    return getActiveArticleSort(page.url, {
      defaultSort: defaultArticleSort,
    });
  });
  const sessionOpenedCategorySet = $derived(new Set(sessionOpenedCategories));
  const canLoadSidebarIcons = $derived(
    sidebarStateHydrated && (!isMobileViewport || sidebarOpen),
  );

  function rememberSessionOpenedCategories(categories: Iterable<string>) {
    const additions: string[] = [];
    for (const entry of categories) {
      const normalized = normalizeCategory(entry);
      if (
        normalized &&
        !sessionOpenedCategorySet.has(normalized) &&
        !additions.includes(normalized)
      ) {
        additions.push(normalized);
      }
    }
    if (additions.length > 0) {
      sessionOpenedCategories = [...sessionOpenedCategories, ...additions];
    }
  }
  const ssrAutoExpand = $derived(
    resolveAutoExpandedSidebarTargets(
      page.url.pathname,
      page.url.searchParams,
      activeShellFeeds,
    ),
  );
  const modalCategories = $derived.by(() => {
    if (
      Array.isArray(shellFeedCategories) &&
      (!isFallbackLayout || shellFeedCategories.length > 0)
    ) {
      return shellFeedCategories;
    }
    if (cachedLayoutSummary?.feedCategories?.length) {
      return cachedLayoutSummary.feedCategories;
    }
    const allGroups = filterSidebarFeedGroups(shellFeeds, false).groups;
    return allGroups
      .map((group) => group.category)
      .filter((category) => category.length > 0);
  });
  setContext<ShellFeedStateContext>(SHELL_FEED_STATE_CONTEXT_KEY, {
    getFeeds: () => shellFeeds,
    getFeedCategories: () => modalCategories,
    getSavedSearches: () => shellSavedSearches,
    getUserId: () =>
      isFallbackLayout && !data.userId ? lastLiveUserId : userId,
    getTotalFeeds: () => effectiveTotalFeeds,
    getPausedFeeds: () => effectivePausedFeeds,
  });
  const signInHref = $derived(
    buildSignInHref(page.url.pathname, page.url.search, page.url.hash),
  );

  setContext('layoutFeedSummary', (): CachedLayoutFeedSummary => ({
    totalFeeds: effectiveTotalFeeds,
    pausedFeeds: effectivePausedFeeds,
    feedCategories: modalCategories,
    feeds: shellFeeds,
    globalSettings: effectiveGlobalSettings,
  }));

  $effect(() => {
    if (typeof window === 'undefined' || !showAppShell) return;
    const scope = userId;
    if (!isFallbackLayout) {
      const summary: CachedLayoutFeedSummary = {
        totalFeeds: Number(data.totalFeeds ?? (data.feeds?.length || 0)),
        pausedFeeds: Number(data.pausedFeeds ?? 0),
        feedCategories: Array.isArray(data.feedCategories)
          ? data.feedCategories
          : [],
        feeds: Array.isArray(data.feeds) ? data.feeds : [],
        globalSettings: data.globalSettings,
      };
      cachedLayoutSummary = summary;
      cachedPinnedSearches = Array.isArray(data.pinnedSearches)
        ? data.pinnedSearches
        : [];
      void cacheLayoutFeedSummary(scope, summary).catch(() => undefined);
      return;
    }
    if (!cachedLayoutSummary) {
      void getCachedLayoutFeedSummary(scope)
        .then((summary) => {
          if (summary) cachedLayoutSummary = summary;
        })
        .catch(() => undefined);
    }
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    const handlePrivateDataCleared = () => {
      clearReaderSessionState();
      setSessionArticleSort(null);
      sessionSortRevision += 1;
      openCategories = [];
      sessionOpenedCategories = [];
      lastAutoExpandedRouteKey = '';
      cachedLayoutSummary = null;
      cachedPinnedSearches = [];
      if (cachedReader?.open) {
        cachedReader.close();
      }
      clearCachedProgrammaticScroll();
      stopCachedSpeech({ restoreFocus: false });
      cachedArticle = null;
      cachedReaderOrigin = null;
      cachedReaderOpener = null;
      cachedAvailableArticles = [];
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

  const CACHED_READER_SPEECH_DESCRIPTION_ID =
    'cached-reader-tts-active-block-state';
  type CachedImagePreview = {
    src: string;
    fallbackSrc?: string;
    alt: string;
    title?: string;
    caption: string;
    linkHref?: string;
  };

  let cachedReader = $state<HTMLDialogElement>();
  let cachedArticle = $state<OfflineArticle | null>(null);
  let cachedReaderOrigin = $state<string | null>(null);
  let cachedReaderOpener: HTMLElement | null = null;
  let cachedAvailableArticles = $state<OfflineArticle[]>([]);
  let cachedQueueVersion = $state(0);
  let cachedQueuePrevBtnEl = $state<HTMLButtonElement | null>(null);
  let cachedQueueNextBtnEl = $state<HTMLButtonElement | null>(null);
  let cachedReaderCloseBtnEl = $state<HTMLButtonElement | null>(null);
  let cachedSpeechControlsEl = $state<HTMLDivElement | null>(null);
  let cachedSpeechToggleBtnEl = $state<HTMLButtonElement | null>(null);
  let cachedArticleTitleEl = $state<HTMLHeadingElement | null>(null);
  let cachedArticleBodyEl = $state<HTMLDivElement | null>(null);
  let cachedOutlineHeadings = $state<ReaderHeading[]>([]);
  let cachedOutlineOpen = $state(false);
  let cachedSpeechState = $state<SpeechPlaybackState>('idle');
  let cachedSpeechLoading = $state(false);
  let cachedSpeechFallbackShown = false;
  let cachedSpeechEngine = $state<SpeechEngine>('device');
  let cachedSpeechBlocks = $state<ReaderSpeechBlock[]>([]);
  let cachedSpeechBlockIndex = $state(0);
  let cachedReaderTypography = $state<ReaderTypographyPreferences>(
    typeof window !== 'undefined'
      ? readReaderTypography()
      : { ...DEFAULT_READER_TYPOGRAPHY },
  );
  let cachedRevealedImageKeys = $state<Record<string, boolean>>({});
  let cachedHeroRevealed = $state(false);
  let cachedHeroEl = $state<HTMLImageElement | null>(null);
  let cachedPendingRevealFocusKey: string | null = null;
  const cachedReaderTypographyVars = $derived(
    resolveReaderTypographyCssVars(cachedReaderTypography),
  );
  const cachedRenderedBody = $derived.by(() => {
    const article = cachedArticle;
    if (!article) return '';
    const offlineBody =
      article.content?.trim() || article.summary?.trim() || '';
    if (!offlineBody) return '';
    const sourceHref =
      resolveArticlePrimaryExternalUrl(article) || article.url || undefined;
    return renderContent(offlineBody, sourceHref, undefined, {
      hideImages: untrack(() => cachedReaderTypography.hideImages),
    });
  });
  let cachedSpeechRate = $state(DEFAULT_SPEECH_RATE);
  let cachedSpeechVoices = $state<SpeechSynthesisVoice[]>([]);
  let cachedPreferredVoiceURI = $state('');
  let cachedSpeechAutoAdvance = $state(DEFAULT_SPEECH_AUTO_ADVANCE);
  let cachedSpeechSessionToken = 0;
  let cachedSpeechResumeTimer: ReturnType<typeof setTimeout> | null = null;
  let cachedActiveSpeechEl: HTMLElement | null = null;

  const hasCachedOutline = $derived(cachedOutlineHeadings.length >= 2);
  const minCachedOutlineLevel = $derived(
    cachedOutlineHeadings.length > 0
      ? Math.min(...cachedOutlineHeadings.map((heading) => heading.level))
      : 2,
  );
  const cachedGroupedSpeechVoices = $derived(
    groupSpeechVoicesByLanguage(
      cachedSpeechVoices,
      typeof document !== 'undefined' ? document.documentElement.lang : null,
    ),
  );
  const cachedSelectedVoiceValue = $derived.by(() => {
    if (!cachedPreferredVoiceURI) return '';
    if (cachedSpeechVoices.length === 0) return cachedPreferredVoiceURI;
    const matched = cachedSpeechVoices.find(
      (voice) =>
        voice.voiceURI === cachedPreferredVoiceURI ||
        voice.name === cachedPreferredVoiceURI,
    );
    return matched ? matched.voiceURI || matched.name : '';
  });
  const cachedSpeechDescription = $derived(
    formatSpokenBlockDescription(
      cachedSpeechState,
      cachedSpeechBlockIndex,
      cachedSpeechBlocks.length,
    ),
  );
  const cachedFormattedSpeechRate = $derived(
    formatSpeechRate(cachedSpeechRate),
  );
  const cachedEnhancedVoiceLabel = $derived.by(() => {
    if (cachedSpeechEngine === 'browser') {
      const voice =
        findSpeechVoice('kokoro', readStoredEnhancedVoice())?.name ??
        findSpeechVoice('kokoro', 'af_heart')?.name ??
        'Heart';
      return `Downloaded voice (${voice})`;
    }
    if (cachedSpeechEngine === 'server') {
      const voice = findSpeechVoice(
        data.speech?.model ?? '',
        readStoredEnhancedVoice(),
      )?.name;
      return voice ? `Server voice (${voice})` : 'Server voice';
    }
    return '';
  });
  let cachedHeroBroken = $state(false);
  let cachedPreviewImage = $state<CachedImagePreview | null>(null);
  let cachedPreviewUseFallback = $state(false);
  let cachedPreviewEl = $state<HTMLDivElement | null>(null);
  let cachedPreviewCloseBtn = $state<HTMLButtonElement | null>(null);
  let cachedPreviewOpener: HTMLElement | null = null;
  let lastCachedHeroKey = '';

  $effect(() => {
    const nextKey = cachedArticle
      ? `${cachedArticle.id}\u0000${cachedArticle.image_url ?? ''}`
      : '';
    if (nextKey !== lastCachedHeroKey) {
      const articleChanged =
        nextKey.split('\u0000', 1)[0] !==
        lastCachedHeroKey.split('\u0000', 1)[0];
      lastCachedHeroKey = nextKey;
      cachedHeroBroken = false;
      cachedHeroRevealed = false;
      if (articleChanged) {
        cachedRevealedImageKeys = {};
        cachedPendingRevealFocusKey = null;
        cachedPreviewImage = null;
        cachedPreviewUseFallback = false;
        cachedPreviewOpener = null;
      }
    }
  });

  function openCachedImagePreview(
    preview: CachedImagePreview,
    opener: HTMLElement,
  ): void {
    cachedPreviewOpener = opener;
    cachedPreviewUseFallback = false;
    cachedPreviewImage = preview;
    void tick().then(() => {
      cachedPreviewCloseBtn?.focus({ preventScroll: true });
    });
  }

  function closeCachedImagePreview(restoreFocus = true): void {
    const opener = cachedPreviewOpener;
    cachedPreviewImage = null;
    cachedPreviewUseFallback = false;
    cachedPreviewOpener = null;
    if (restoreFocus && opener && opener.isConnected) {
      opener.focus({ preventScroll: true });
      void tick().then(() => {
        if (
          !cachedPreviewImage &&
          opener.isConnected &&
          document.activeElement !== opener
        ) {
          opener.focus({ preventScroll: true });
        }
      });
    }
  }

  function handleCachedPreviewImageError(): void {
    if (!cachedPreviewImage || cachedPreviewUseFallback) return;
    const fallback = cachedPreviewImage.fallbackSrc;
    if (!fallback || fallback === cachedPreviewImage.src) return;
    cachedPreviewUseFallback = true;
  }

  $effect(() => {
    if (!cachedPreviewImage) return;
    const detachTrap = attachFocusTrap({
      container: () => cachedPreviewEl,
      initialFocus: false,
      restoreFocus: false,
    });
    const onPreviewKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeCachedImagePreview(true);
      }
    };
    document.addEventListener('keydown', onPreviewKeydown, true);
    return () => {
      document.removeEventListener('keydown', onPreviewKeydown, true);
      detachTrap();
    };
  });
  const cachedArticleSourceHref = $derived(
    safeExternalArticleUrl(
      cachedArticle
        ? resolveArticlePrimaryExternalUrl(cachedArticle) || cachedArticle.url
        : null,
    ),
  );

  function clearCachedSpeechResumeTimer(): void {
    if (cachedSpeechResumeTimer !== null) {
      clearTimeout(cachedSpeechResumeTimer);
      cachedSpeechResumeTimer = null;
    }
  }

  function clearCachedSpeechHighlight(): void {
    if (cachedActiveSpeechEl) {
      clearActiveSpeechBlockState(
        cachedActiveSpeechEl,
        CACHED_READER_SPEECH_DESCRIPTION_ID,
      );
      cachedActiveSpeechEl = null;
    }
    if (cachedReader) {
      for (const el of cachedReader.querySelectorAll(
        '[data-tts-active], [aria-current="step"]',
      )) {
        clearActiveSpeechBlockState(el, CACHED_READER_SPEECH_DESCRIPTION_ID);
      }
    }
  }

  function stopCachedSpeech(options: { restoreFocus?: boolean } = {}): void {
    const shouldRestoreFocus =
      options.restoreFocus !== false && Boolean(cachedReader?.open);
    const speechControlsGuard = shouldRestoreFocus
      ? createFocusGuard(cachedSpeechControlsEl)
      : null;
    const stoppedArticleId = cachedArticle?.id ?? null;

    cachedSpeechSessionToken += 1;
    clearCachedSpeechResumeTimer();
    cancelReaderSpeech();
    const wasActive = cachedSpeechState !== 'idle';
    cachedSpeechState = 'idle';
    cachedSpeechLoading = false;
    cachedSpeechFallbackShown = false;
    cachedSpeechBlocks = [];
    cachedSpeechBlockIndex = 0;
    clearCachedSpeechHighlight();
    if (wasActive) {
      clearReaderMediaSession();
    }

    if (shouldRestoreFocus && speechControlsGuard?.hadFocus) {
      void tick().then(() => {
        if (
          !cachedReader?.open ||
          (stoppedArticleId && cachedArticle?.id !== stoppedArticleId) ||
          cachedSpeechState !== 'idle'
        ) {
          return;
        }
        if (
          speechControlsGuard.shouldRestore() &&
          isBodyOrMissingFocus(document.activeElement)
        ) {
          speechControlsGuard.restore(
            [() => cachedSpeechToggleBtnEl, () => cachedReaderCloseBtnEl],
            { preventScroll: true },
          );
        }
      });
    }
  }

  function highlightCachedSpeechBlock(
    index: number,
    scrollIntoDialog = true,
  ): void {
    const candidate = cachedSpeechBlocks[index]?.element ?? null;
    const nextEl =
      candidate && candidate.isConnected !== false ? candidate : null;
    if (cachedActiveSpeechEl && cachedActiveSpeechEl !== nextEl) {
      clearActiveSpeechBlockState(
        cachedActiveSpeechEl,
        CACHED_READER_SPEECH_DESCRIPTION_ID,
      );
    }
    cachedActiveSpeechEl = nextEl;
    if (nextEl) {
      setActiveSpeechBlockState(nextEl, CACHED_READER_SPEECH_DESCRIPTION_ID);
      if (scrollIntoDialog && cachedReader) {
        openClosedDetailsAncestors(nextEl, cachedReader);
        const dialogEl = cachedReader;
        scrollElementIntoContainer(dialogEl, nextEl, {
          getTopOffset: () =>
            (dialogEl.querySelector<HTMLElement>('form')?.offsetHeight ?? 48) +
            16,
        });
      }
    }
  }

  function speakCachedBlockAt(
    index: number,
    options: { scroll?: boolean } = {},
  ): void {
    if (
      !isReaderSpeechSupported() ||
      !cachedArticle ||
      index < 0 ||
      index >= cachedSpeechBlocks.length
    ) {
      stopCachedSpeech();
      return;
    }

    clearCachedSpeechResumeTimer();
    const token = ++cachedSpeechSessionToken;
    const block = cachedSpeechBlocks[index];
    const prevEl = cachedActiveSpeechEl;
    cachedSpeechBlockIndex = index;
    cachedSpeechState = 'speaking';
    cachedSpeechLoading = false;
    cachedSpeechEngine = getActiveSpeechEngine();

    highlightCachedSpeechBlock(
      index,
      options.scroll ?? block.element !== prevEl,
    );

    const { utterance, voices } = createReaderSpeechUtterance({
      text: block.text,
      rate: cachedSpeechRate,
      voices: cachedSpeechVoices,
      preferredVoiceURI: cachedPreferredVoiceURI,
      blockElement: block.element,
      articleLang: cachedArticleBodyEl?.getAttribute('lang') ?? null,
    });
    if (voices.length > 0 && cachedSpeechVoices.length === 0) {
      cachedSpeechVoices = voices;
    }

    const readerUtterance: ReaderUtterance = utterance;
    readerUtterance.onloading = () => {
      if (token === cachedSpeechSessionToken) cachedSpeechLoading = true;
    };
    readerUtterance.onfallback = () => {
      if (token !== cachedSpeechSessionToken) return;
      cachedSpeechLoading = false;
      if (cachedSpeechFallbackShown) return;
      cachedSpeechFallbackShown = true;
      addToast('Enhanced voice unavailable. Using the device voice.', 'info');
    };
    utterance.onstart = () => {
      if (token !== cachedSpeechSessionToken) return;
      cachedSpeechLoading = false;
      cachedSpeechState = 'speaking';
    };
    utterance.onpause = () => {
      if (token !== cachedSpeechSessionToken) return;
      if (cachedSpeechState === 'speaking') {
        cachedSpeechState = 'paused';
      }
    };
    utterance.onresume = () => {
      if (token !== cachedSpeechSessionToken) return;
      if (cachedSpeechState === 'paused') {
        cachedSpeechState = 'speaking';
      }
    };
    utterance.onend = () => {
      if (token !== cachedSpeechSessionToken) return;
      const nextIndex = index + 1;
      if (nextIndex < cachedSpeechBlocks.length) {
        speakCachedBlockAt(nextIndex);
      } else if (cachedSpeechAutoAdvance && cachedQueueNeighbors.next) {
        void openCachedQueueNeighbor(cachedQueueNeighbors.next, {
          autoStartSpeech: true,
        });
      } else {
        stopCachedSpeech();
      }
    };
    utterance.onerror = (event) => {
      if (token !== cachedSpeechSessionToken) return;
      const code = (event as SpeechSynthesisErrorEvent | undefined)?.error;
      if (code === 'canceled' || code === 'interrupted') {
        return;
      }
      stopCachedSpeech();
      addToast('Text-to-speech playback stopped unexpectedly', 'info');
    };

    cancelReaderSpeech();
    getReaderSpeech()?.speak(utterance);
    void prepareReaderSpeech(
      cachedSpeechBlocks.slice(index).map(({ text }) => text),
    );
  }

  function startCachedSpeech(options: { fromTop?: boolean } = {}): void {
    if (!isReaderSpeechSupported()) {
      addToast('Text-to-speech is not available in this browser', 'info');
      return;
    }
    if (!cachedArticle || !cachedArticleBodyEl) return;

    cachedSpeechVoices = getAvailableSpeechVoices();
    const blocks = extractReaderSpeechBlocks(cachedArticleBodyEl, {
      title: cachedArticle.title,
      titleElement: cachedArticleTitleEl,
      ...getSpeechChunkOptions(),
    });
    const hasProse = blocks.some((block) => !block.isTitle);
    if (!hasProse || blocks.length === 0) {
      addToast('There is no readable text for this article', 'info');
      return;
    }

    if (options.fromTop && cachedReader) {
      cachedReader.scrollTop = 0;
    }
    cachedSpeechBlocks = blocks;
    const initialIndex = options.fromTop
      ? 0
      : findInitialSpeechBlockIndex(blocks, cachedReader);
    notifyPlaybackStarted('tts');
    speakCachedBlockAt(initialIndex);
  }

  function pauseCachedSpeech(): void {
    if (cachedSpeechState !== 'speaking') return;
    clearCachedSpeechResumeTimer();
    cachedSpeechState = 'paused';
    try {
      getReaderSpeech()?.pause();
    } catch {
      // Keep paused state so resume restarts current block.
    }
  }

  function resumeCachedSpeech(): void {
    if (cachedSpeechState !== 'paused') return;
    if (!isReaderSpeechSupported() || cachedSpeechBlocks.length === 0) {
      stopCachedSpeech();
      return;
    }
    notifyPlaybackStarted('tts');
    const synth = getReaderSpeech();
    if (!synth) return;
    if (!synth.paused && !synth.speaking && !synth.pending) {
      speakCachedBlockAt(cachedSpeechBlockIndex);
      return;
    }
    try {
      synth.resume();
      cachedSpeechState = 'speaking';
    } catch {
      speakCachedBlockAt(cachedSpeechBlockIndex);
      return;
    }
    clearCachedSpeechResumeTimer();
    const expectedToken = cachedSpeechSessionToken;
    cachedSpeechResumeTimer = setTimeout(() => {
      cachedSpeechResumeTimer = null;
      if (
        expectedToken !== cachedSpeechSessionToken ||
        cachedSpeechState !== 'speaking'
      ) {
        return;
      }
      if (synth.paused || (!synth.speaking && !synth.pending)) {
        speakCachedBlockAt(cachedSpeechBlockIndex);
      }
    }, 150);
  }

  function toggleCachedSpeech(): void {
    if (cachedSpeechState === 'idle') {
      startCachedSpeech();
    } else if (cachedSpeechState === 'speaking') {
      pauseCachedSpeech();
    } else {
      resumeCachedSpeech();
    }
  }

  function skipCachedSpeechBlock(delta: number): void {
    if (cachedSpeechState === 'idle' || cachedSpeechBlocks.length === 0) return;
    const targetIndex = Math.max(
      0,
      Math.min(cachedSpeechBlocks.length - 1, cachedSpeechBlockIndex + delta),
    );
    if (cachedSpeechState === 'speaking') {
      speakCachedBlockAt(targetIndex);
    } else {
      clearCachedSpeechResumeTimer();
      cachedSpeechSessionToken += 1;
      cancelReaderSpeech();
      cachedSpeechBlockIndex = targetIndex;
      highlightCachedSpeechBlock(targetIndex, true);
    }
  }

  function adjustCachedSpeechRate(delta: number): void {
    const nextRate = clampSpeechRate(cachedSpeechRate + delta);
    const changed = nextRate !== cachedSpeechRate;
    cachedSpeechRate = writeStoredSpeechRate(nextRate);
    if (
      !changed ||
      cachedSpeechState === 'idle' ||
      !cachedSpeechBlocks.length
    ) {
      return;
    }
    if (cachedSpeechState === 'speaking') {
      speakCachedBlockAt(cachedSpeechBlockIndex, { scroll: false });
    } else {
      clearCachedSpeechResumeTimer();
      cachedSpeechSessionToken += 1;
      cancelReaderSpeech();
    }
  }

  function handleCachedVoiceChange(event: Event): void {
    const selectEl = event.currentTarget as HTMLSelectElement | null;
    if (!selectEl) return;
    const normalized = writeStoredSpeechVoice(selectEl.value);
    const changed = normalized !== cachedPreferredVoiceURI;
    cachedPreferredVoiceURI = normalized;
    if (
      !changed ||
      cachedSpeechState === 'idle' ||
      !cachedSpeechBlocks.length
    ) {
      return;
    }
    if (cachedSpeechState === 'speaking') {
      speakCachedBlockAt(cachedSpeechBlockIndex, { scroll: false });
    } else {
      clearCachedSpeechResumeTimer();
      cachedSpeechSessionToken += 1;
      cancelReaderSpeech();
    }
  }

  function toggleCachedSpeechAutoAdvance(): void {
    cachedSpeechAutoAdvance = writeStoredSpeechAutoAdvance(
      !cachedSpeechAutoAdvance,
    );
  }

  function handleCachedOutlineLinkClick(
    event: MouseEvent,
    headingId: string,
  ): void {
    if (!isUnmodifiedPrimaryClick(event) || !cachedReader) {
      return;
    }
    event.preventDefault();
    const targetEl = findReaderFragmentTarget(cachedReader, headingId);
    if (!targetEl) return;
    openClosedDetailsAncestors(targetEl, cachedReader);
    const focusEl = resolveReaderAnchorFocusTarget(targetEl, cachedReader);
    if (focusEl !== targetEl) {
      openClosedDetailsAncestors(focusEl, cachedReader);
    }
    const readerDialog = cachedReader;
    scrollElementIntoContainer(readerDialog, focusEl, {
      getTopOffset: () =>
        (readerDialog.querySelector<HTMLElement>('form')?.offsetHeight ?? 48) +
        12,
    });
    focusEl.focus({ preventScroll: true });
  }

  function handleCachedReaderKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || !cachedReader?.open || !cachedArticle) return;
    const previewOpen = Boolean(cachedPreviewImage);
    const speechAction = resolveReaderSpeechShortcut(event, {
      isReaderMode: true,
      lightboxOpen: previewOpen,
      speechState: cachedSpeechState,
    });
    if (speechAction) {
      event.preventDefault();
      if (speechAction === 'toggle') toggleCachedSpeech();
      else if (speechAction === 'stop') stopCachedSpeech();
      else if (speechAction === 'rate-down')
        adjustCachedSpeechRate(-SPEECH_RATE_STEP);
      else if (speechAction === 'rate-up')
        adjustCachedSpeechRate(SPEECH_RATE_STEP);
      else if (speechAction === 'skip-prev') skipCachedSpeechBlock(-1);
      else if (speechAction === 'skip-next') skipCachedSpeechBlock(1);
      return;
    }
    if (
      !previewOpen &&
      event.key === '[' &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey &&
      hasCachedOutline
    ) {
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
      event.preventDefault();
      const nextOpen = !cachedOutlineOpen;
      if (
        !nextOpen &&
        typeof document !== 'undefined' &&
        document.activeElement &&
        cachedReader
          .querySelector('#cached-reader-outline-list')
          ?.contains(document.activeElement)
      ) {
        cachedReader
          .querySelector<HTMLElement>(
            'button[aria-controls="cached-reader-outline-list"]',
          )
          ?.focus({ preventScroll: true });
      }
      cachedOutlineOpen = nextOpen;
      if (nextOpen) {
        const openedArticleId = cachedArticle?.id ?? null;
        void tick().then(() => {
          if (
            !cachedOutlineOpen ||
            !cachedReader?.open ||
            (openedArticleId && cachedArticle?.id !== openedArticleId)
          ) {
            return;
          }
          const listEl =
            cachedReader.querySelector<HTMLElement>(
              '#cached-reader-outline-list',
            ) ??
            (typeof document !== 'undefined'
              ? document.getElementById('cached-reader-outline-list')
              : null);
          focusOutlineHeadingLink(listEl);
        });
      }
    }
  }

  $effect(() => {
    const article = cachedArticle;
    const bodyEl = cachedArticleBodyEl;
    const renderedBody = cachedRenderedBody;
    const hideImages = cachedReaderTypography.hideImages;
    const revealedKeys = cachedRevealedImageKeys;
    void renderedBody;
    if (!article || !bodyEl || !renderedBody) {
      cachedOutlineHeadings = [];
      cachedHeadingElements = [];
      return;
    }
    const extracted = extractArticleHeadings(bodyEl);
    const filtered = filterReaderOutlineHeadings(
      bodyEl,
      extracted,
      article.title,
    );
    cachedOutlineHeadings = filtered;
    cachedHeadingElements = resolveHeadingElements(bodyEl, filtered);

    const titleCaptions: HTMLElement[] = [];
    const placeholders: HTMLButtonElement[] = [];
    const inlineImages = Array.from(bodyEl.querySelectorAll('img'));
    for (let ordinal = 0; ordinal < inlineImages.length; ordinal += 1) {
      const image = inlineImages[ordinal];
      const anchor = image.closest<HTMLAnchorElement>('a[href]');
      const picture = image.closest('picture');
      const wrapperTarget = picture ?? image;
      const effectiveSrc =
        image.getAttribute('src') ??
        image.getAttribute('data-deferred-src') ??
        '';
      const imageKey = `${ordinal}:${effectiveSrc}`;

      if (hideImages && !revealedKeys[imageKey]) {
        deferElementImageSources(image);
        const figure = image.closest('figure');
        const figureHasSingleImage =
          figure !== null && figure.querySelectorAll('img').length === 1;
        const insertAnchor: Element = anchor ?? wrapperTarget;
        if (insertAnchor.parentNode) {
          const captionText =
            normalizeImageTitleText(image.getAttribute('alt')) ||
            normalizeImageTitleText(image.getAttribute('title')) ||
            (figureHasSingleImage
              ? normalizeImageTitleText(
                  figure.querySelector('figcaption')?.textContent,
                )
              : '');
          const placeholder = document.createElement('button');
          placeholder.type = 'button';
          placeholder.className = 'article-image-placeholder';
          placeholder.setAttribute('data-reader-image-placeholder', 'true');
          placeholder.setAttribute('data-tts-ignore', '');

          const labelEl = document.createElement('span');
          labelEl.className = 'article-image-placeholder-label';
          labelEl.textContent = 'Show image';
          placeholder.append(labelEl);

          if (captionText) {
            const captionEl = document.createElement('span');
            captionEl.className = 'article-image-placeholder-caption';
            captionEl.textContent = captionText;
            placeholder.append(captionEl);
          }

          placeholder.onclick = (event) => {
            event.preventDefault();
            event.stopPropagation();
            cachedPendingRevealFocusKey = imageKey;
            cachedRevealedImageKeys = {
              ...cachedRevealedImageKeys,
              [imageKey]: true,
            };
          };

          insertAnchor.after(placeholder);
          placeholders.push(placeholder);
          continue;
        }
      }

      restoreElementImageSources(image, hideImages);

      const titleText = normalizeImageTitleText(image.getAttribute('title'));
      if (titleText) {
        const figCaptionText = normalizeImageTitleText(
          image.closest('figure')?.querySelector('figcaption')?.textContent,
        );
        if (titleText.toLowerCase() !== figCaptionText.toLowerCase()) {
          const captionAnchor =
            wrapperTarget.closest('a[href], button') ?? wrapperTarget;
          if (captionAnchor.parentNode) {
            const captionEl = document.createElement('span');
            captionEl.className = 'article-image-title-caption';
            captionEl.setAttribute('data-image-title-caption', 'true');
            captionEl.setAttribute('data-tts-ignore', '');
            captionEl.textContent = titleText;
            captionAnchor.after(captionEl);
            titleCaptions.push(captionEl);
          }
        }
      }

      if (cachedPendingRevealFocusKey === imageKey) {
        cachedPendingRevealFocusKey = null;
        const focusTarget: HTMLElement | null =
          anchor ??
          wrapperTarget.closest<HTMLElement>('button, a[href]') ??
          image;
        if (focusTarget) {
          if (focusTarget === image && !focusTarget.hasAttribute('tabindex')) {
            focusTarget.setAttribute('tabindex', '-1');
          }
          focusTarget.focus({ preventScroll: true });
        }
      }
    }

    return () => {
      for (const captionEl of titleCaptions) captionEl.remove();
      for (const placeholder of placeholders) placeholder.remove();
    };
  });

  function syncCachedSpeechMediaSession(
    mediaSessionOverride?: MediaSession | null,
  ): void {
    const state = cachedSpeechState;
    const article = cachedArticle;
    if (state === 'idle' || !article) {
      return;
    }
    const prevTarget = cachedQueueNeighbors.previous;
    const nextTarget = cachedQueueNeighbors.next;
    syncReaderMediaSession(
      {
        title: article.title,
        author: article.author,
        feedTitle: article.feed_title,
        artworkUrl: article.image_url,
      },
      state,
      {
        onPlay: () => {
          if (cachedSpeechState === 'paused') resumeCachedSpeech();
          else if (cachedSpeechState === 'idle') startCachedSpeech();
        },
        onPause: () => pauseCachedSpeech(),
        onStop: () => stopCachedSpeech(),
        onSeekBackward: () => skipCachedSpeechBlock(-1),
        onSeekForward: () => skipCachedSpeechBlock(1),
        onPreviousTrack: prevTarget
          ? () => {
              void openCachedQueueNeighbor(prevTarget, {
                autoStartSpeech: cachedSpeechState !== 'idle',
              });
            }
          : null,
        onNextTrack: nextTarget
          ? () => {
              void openCachedQueueNeighbor(nextTarget, {
                autoStartSpeech: cachedSpeechState !== 'idle',
              });
            }
          : null,
      },
      mediaSessionOverride,
    );
  }

  $effect(() => {
    if (typeof window === 'undefined') return;
    return registerPlaybackSource('tts', {
      pause: () => {
        if (cachedSpeechState === 'speaking') {
          pauseCachedSpeech();
        }
      },
      restoreMediaSession: (session) => {
        if (cachedSpeechState === 'paused') {
          syncCachedSpeechMediaSession(session);
        }
      },
    });
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    syncCachedSpeechMediaSession();
  });

  onMount(() => {
    const media = window.matchMedia('(max-width: 767px)');
    const updateViewport = () => {
      isMobileViewport = media.matches;
      if (!media.matches) sidebarOpen = false;
    };
    updateViewport();
    media.addEventListener('change', updateViewport);

    const syncSidebarPreferences = () => {
      openCategories = getOpenSidebarCategories();
      sidebarUnreadOnly = getSidebarUnreadOnly();
    };
    syncSidebarPreferences();
    readerFocusMode = getReaderFocusMode();
    sidebarStateHydrated = true;
    cachedReaderTypography = readReaderTypography();
    const syncCachedReaderTypography = (event?: Event) => {
      if (!isReaderTypographyStorageEvent(event)) {
        return;
      }
      const prevHideImages = cachedReaderTypography.hideImages;
      cachedReaderTypography = readReaderTypography();
      if (!prevHideImages && cachedReaderTypography.hideImages) {
        cachedRevealedImageKeys = {};
        cachedHeroRevealed = false;
        cachedPendingRevealFocusKey = null;
      }
    };
    cachedSpeechRate = readStoredSpeechRate();
    cachedPreferredVoiceURI = readStoredSpeechVoice();
    cachedSpeechAutoAdvance = readStoredSpeechAutoAdvance();
    cachedSpeechVoices = getAvailableSpeechVoices();

    const refreshCachedSpeechVoices = () => {
      cachedSpeechVoices = getAvailableSpeechVoices();
    };
    const syncCachedSpeechPreferences = (event?: Event) => {
      if (!isSpeechPreferenceStorageEvent(event)) {
        return;
      }
      const nextPrefs = readStoredSpeechPreferences();
      const rateOrVoiceChanged =
        nextPrefs.rate !== cachedSpeechRate ||
        nextPrefs.preferredVoiceURI !== cachedPreferredVoiceURI;
      cachedSpeechRate = nextPrefs.rate;
      cachedPreferredVoiceURI = nextPrefs.preferredVoiceURI;
      cachedSpeechAutoAdvance = nextPrefs.autoAdvance;
      if (
        !rateOrVoiceChanged ||
        cachedSpeechState === 'idle' ||
        cachedSpeechBlocks.length === 0
      ) {
        return;
      }
      if (cachedSpeechState === 'speaking') {
        speakCachedBlockAt(cachedSpeechBlockIndex, { scroll: false });
      } else if (cachedSpeechState === 'paused') {
        clearCachedSpeechResumeTimer();
        cachedSpeechSessionToken += 1;
        cancelReaderSpeech();
      }
    };
    const synthTarget =
      'speechSynthesis' in window ? window.speechSynthesis : null;
    if (synthTarget && typeof synthTarget.addEventListener === 'function') {
      synthTarget.addEventListener('voiceschanged', refreshCachedSpeechVoices);
    }
    window.addEventListener('storage', syncCachedSpeechPreferences);
    window.addEventListener(
      SPEECH_PREFERENCES_CHANGED_EVENT,
      syncCachedSpeechPreferences,
    );
    window.addEventListener('storage', syncCachedReaderTypography);
    window.addEventListener(
      READER_TYPOGRAPHY_CHANGED_EVENT,
      syncCachedReaderTypography,
    );
    window.addEventListener(SIDEBAR_STATE_CHANGE_EVENT, syncSidebarPreferences);
    const handleFeedStateSync = (event: Event) => {
      const detail = (event as CustomEvent<FeedStateSyncEventDetail>).detail;
      if (!detail) return;
      if (detail.phase === 'apply') {
        if (detail.mutation.type === 'rename_category') {
          const fromTrimmed = normalizeCategory(detail.mutation.category);
          const toTrimmed = normalizeCategory(detail.mutation.nextCategory);
          if (fromTrimmed && sessionOpenedCategorySet.has(fromTrimmed)) {
            const remaining = sessionOpenedCategories.filter(
              (item) => item !== fromTrimmed && item !== toTrimmed,
            );
            sessionOpenedCategories = toTrimmed
              ? [...remaining, toTrimmed]
              : remaining;
          }
        } else if (detail.mutation.type === 'clear_category') {
          const fromTrimmed = normalizeCategory(detail.mutation.category);
          if (fromTrimmed && sessionOpenedCategorySet.has(fromTrimmed)) {
            sessionOpenedCategories = sessionOpenedCategories.filter(
              (item) => item !== fromTrimmed,
            );
          }
        }
        pendingShellFeedMutations = [
          ...pendingShellFeedMutations,
          {
            id: detail.id,
            mutation: detail.mutation,
            baseFeedsRef: data.feeds,
            pruneOnNextServerData: false,
          },
        ];
        lastLiveFeeds = applyFeedStateMutationToFeeds(
          lastLiveFeeds,
          detail.mutation,
          { activeOnly: true },
        );
        lastLiveFeedCategories = applyFeedStateMutationToCategories(
          lastLiveFeedCategories,
          detail.mutation,
        );
        lastLivePinnedSearches = applyFeedStateMutationToSearches(
          lastLivePinnedSearches,
          detail.mutation,
        );
        lastLiveSavedSearches = applyFeedStateMutationToSearches(
          lastLiveSavedSearches,
          detail.mutation,
        );
      } else if (detail.phase === 'complete') {
        pendingShellFeedMutations = pendingShellFeedMutations.flatMap(
          (entry) => {
            if (entry.id !== detail.id) return [entry];
            if (
              detail.refreshSucceeded &&
              !isFallbackLayout &&
              data.feeds !== entry.baseFeedsRef
            ) {
              return [];
            }
            return [{ ...entry, pruneOnNextServerData: true }];
          },
        );
      }
    };
    const handleStreamDefaultsSaved = (event: Event) => {
      const detail = (
        event as CustomEvent<
          | {
              sort?: 'ranked' | 'newest' | 'oldest';
              feedFilter?: 'all' | 'unread';
              markReadOnScroll?: boolean;
            }
          | undefined
        >
      ).detail;
      if (
        detail?.sort === 'ranked' ||
        detail?.sort === 'newest' ||
        detail?.sort === 'oldest'
      ) {
        optimisticDefaultSort = detail.sort;
        setSessionArticleSort(detail.sort);
        sessionSortRevision += 1;
      }
      if (detail?.feedFilter === 'all' || detail?.feedFilter === 'unread') {
        optimisticDefaultFeedFilter = detail.feedFilter;
      }
      if (
        detail?.sort ||
        detail?.feedFilter ||
        typeof detail?.markReadOnScroll === 'boolean'
      ) {
        void persistOfflineGlobalSettings(userId, {
          ...(detail.sort ? { defaultArticleSort: detail.sort } : {}),
          ...(detail.feedFilter
            ? { defaultFeedFilter: detail.feedFilter }
            : {}),
          ...(typeof detail.markReadOnScroll === 'boolean'
            ? { markReadOnScroll: detail.markReadOnScroll }
            : {}),
        }).catch(() => undefined);
      }
    };
    const handleCachedReaderPageHide = () => {
      flushCachedReaderProgress();
    };
    const handleCachedReaderVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushCachedReaderProgress();
      }
    };
    window.addEventListener(
      'feed-me-maybe:stream-defaults-saved',
      handleStreamDefaultsSaved,
    );
    window.addEventListener(FEED_STATE_SYNC_EVENT, handleFeedStateSync);
    window.addEventListener('pagehide', handleCachedReaderPageHide);
    document.addEventListener(
      'visibilitychange',
      handleCachedReaderVisibilityChange,
    );

    return () => {
      window.removeEventListener(
        SIDEBAR_STATE_CHANGE_EVENT,
        syncSidebarPreferences,
      );
      window.removeEventListener(
        'feed-me-maybe:stream-defaults-saved',
        handleStreamDefaultsSaved,
      );
      window.removeEventListener(FEED_STATE_SYNC_EVENT, handleFeedStateSync);
      window.removeEventListener('pagehide', handleCachedReaderPageHide);
      document.removeEventListener(
        'visibilitychange',
        handleCachedReaderVisibilityChange,
      );
      flushCachedReaderProgress();
      window.removeEventListener('storage', syncCachedSpeechPreferences);
      window.removeEventListener(
        SPEECH_PREFERENCES_CHANGED_EVENT,
        syncCachedSpeechPreferences,
      );
      window.removeEventListener('storage', syncCachedReaderTypography);
      window.removeEventListener(
        READER_TYPOGRAPHY_CHANGED_EVENT,
        syncCachedReaderTypography,
      );
      if (
        synthTarget &&
        typeof synthTarget.removeEventListener === 'function'
      ) {
        synthTarget.removeEventListener(
          'voiceschanged',
          refreshCachedSpeechVoices,
        );
      }
      stopCachedSpeech({ restoreFocus: false });
      media.removeEventListener('change', updateViewport);
    };
  });

  $effect(() => {
    if (!canLoadSidebarIcons || openCategories.length === 0) return;
    rememberSessionOpenedCategories(openCategories);
  });

  $effect(() => {
    if (!sidebarStateHydrated) return;
    const targets = resolveAutoExpandedSidebarTargets(
      page.url.pathname,
      page.url.searchParams,
      activeShellFeeds,
    );
    const routeKey = `${page.url.pathname}?category=${normalizeCategory(page.url.searchParams.get('category'))}&feedId=${(page.url.searchParams.get('feedId') ?? '').trim()}:${targets.expandCategory || ''}`;
    if (routeKey === lastAutoExpandedRouteKey) return;
    lastAutoExpandedRouteKey = routeKey;

    if (
      targets.expandCategory &&
      !openCategories.includes(targets.expandCategory)
    ) {
      openCategories = toggleSidebarCategoryOpen(targets.expandCategory, true);
    }
  });

  $effect(() => {
    if (
      !isMobileViewport ||
      !sidebarOpen ||
      showAddFeedModal ||
      showShortcuts ||
      showQuickJump
    )
      return;

    const sidebar = sidebarEl;
    if (!sidebar) return;

    return attachFocusTrap({
      container: sidebar,
      includeSummary: true,
      initialFocus: sidebar.contains(document.activeElement) ? false : 'first',
      initialFocusTiming: 'tick',
      wrapContainerBackward: false,
      wrapContainerForward: false,
      restoreFocus: false,
      onEscape: () => closeSidebar(true),
    });
  });

  function focusMainContent() {
    mainContentEl?.focus({ preventScroll: true });
  }

  afterNavigate((navigation) => {
    shortcutDispatcher.reset();
    const keepSubscribeHandoffModal =
      showAddFeedModal &&
      addFeedInitialUrl.length > 0 &&
      navigation?.to?.url.pathname === '/feeds' &&
      hasFeedHandoffParam(navigation.to.url.searchParams);
    if (showAddFeedModal && !keepSubscribeHandoffModal) {
      suppressAddFeedCleanupFocus = true;
    }
    const shouldFocusFromQuickJump = showQuickJump || pendingQuickJumpFocus;
    if (showQuickJump) {
      suppressQuickJumpCleanupFocus = true;
    }
    pendingQuickJumpFocus = false;
    if (!keepSubscribeHandoffModal) {
      addFeedBusy = false;
      resetAddFeedBlogrollPreview();
      showAddFeedModal = false;
    }
    showShortcuts = false;
    showQuickJump = false;
    if (cachedReader?.open) {
      cachedReader.close();
    }
    stopCachedSpeech({ restoreFocus: false });
    const shouldFocusFromMobileSidebar = sidebarOpen && isMobileViewport;
    sidebarOpen = false;
    if (shouldFocusFromMobileSidebar || shouldFocusFromQuickJump) {
      void tick().then(() => focusMainContent());
      return;
    }
    if (isActiveArticleReaderPage(page)) {
      void tick().then(() => {
        if (!isActiveArticleReaderPage(page)) return;
        const active = document.activeElement;
        if (
          !active ||
          active === document.body ||
          active === document.documentElement ||
          !active.isConnected
        ) {
          focusMainContent();
        }
      });
    }
  });

  const cachedReadingProgressCache = createReadingProgressCache();
  let cachedRestoringScroll = false;
  let cachedProgrammaticScroll = false;
  let cachedProgrammaticScrollTarget: number | null = null;
  let cachedProgrammaticScrollTimer: ReturnType<typeof setTimeout> | null =
    null;
  let cachedHeadingElements: CachedHeadingEntry[] = [];
  let cachedAutoMarkedReadForId: string | null = null;
  let lastQueuedCachedCheckpointSignature = '';
  let cachedPendingCheckpoint: {
    articleId: string;
    scope: string;
    ratio: number;
    headingId: string | null;
    headingText: string | null;
    articleSnapshot: OfflineArticle;
  } | null = null;
  let cachedCheckpointTimer: ReturnType<typeof setTimeout> | null = null;

  function clearCachedProgrammaticScroll(): void {
    cachedProgrammaticScroll = false;
    cachedProgrammaticScrollTarget = null;
    if (cachedProgrammaticScrollTimer !== null) {
      clearTimeout(cachedProgrammaticScrollTimer);
      cachedProgrammaticScrollTimer = null;
    }
  }

  function beginCachedProgrammaticScroll(
    targetTop: number | null = null,
  ): void {
    clearCachedProgrammaticScroll();
    cachedProgrammaticScroll = true;
    cachedProgrammaticScrollTarget =
      targetTop !== null && Number.isFinite(targetTop)
        ? Math.round(targetTop)
        : null;
    cachedProgrammaticScrollTimer = setTimeout(() => {
      cachedProgrammaticScroll = false;
      cachedProgrammaticScrollTarget = null;
      cachedProgrammaticScrollTimer = null;
    }, 80);
  }

  function resolveCachedCheckpointHeading(
    readerEl: HTMLElement | null,
  ): { id: string; text: string } | null {
    if (cachedHeadingElements.length >= 2 && cachedArticleBodyEl) {
      const maxScrollTop = readerEl
        ? Math.max(0, readerEl.scrollHeight - readerEl.clientHeight)
        : 0;
      const activeId = computeActiveHeadingId({
        isReaderMode: true,
        articleContentEl: cachedArticleBodyEl,
        mainEl: readerEl,
        cachedHeadings: cachedHeadingElements,
        scrollTop: readerEl?.scrollTop ?? 0,
        maxScrollTop,
      });
      if (activeId) {
        const matched = cachedOutlineHeadings.find(
          (heading) => heading.id === activeId,
        );
        if (matched) {
          return { id: matched.id, text: matched.text };
        }
      }
    }
    if (
      cachedHeadingElements.length === 1 &&
      cachedOutlineHeadings.length === 1
    ) {
      const singleEl = cachedHeadingElements[0]?.element;
      const singleHeading = cachedOutlineHeadings[0];
      if (singleEl && singleHeading) {
        const readerTop = readerEl?.getBoundingClientRect().top ?? 0;
        if (singleEl.getBoundingClientRect().top <= readerTop + 96) {
          return { id: singleHeading.id, text: singleHeading.text };
        }
      }
    }
    return null;
  }

  function flushCachedReadingCheckpoint(): void {
    const payload = cachedPendingCheckpoint;
    cachedPendingCheckpoint = null;
    if (cachedCheckpointTimer !== null) {
      clearTimeout(cachedCheckpointTimer);
      cachedCheckpointTimer = null;
    }
    if (!payload || !showAppShell) return;
    const signature = `${payload.articleId}:${payload.ratio.toFixed(3)}:${payload.headingId ?? ''}`;
    if (signature === lastQueuedCachedCheckpointSignature) return;
    lastQueuedCachedCheckpointSignature = signature;

    const checkpoint: OfflineReadingCheckpoint = {
      ratio: payload.ratio,
      headingId: payload.headingId,
      headingText: payload.headingText,
      updatedAt: Date.now(),
    };
    const currentSnapshot =
      cachedArticle?.id === payload.articleId
        ? cachedArticle
        : payload.articleSnapshot;
    const updated = applyMutationToArticle(
      currentSnapshot,
      'reading_checkpoint',
      { checkpoint },
    );
    if (cachedArticle?.id === payload.articleId) {
      cachedArticle = updated;
    }
    cachedAvailableArticles = cachedAvailableArticles.map((entry) =>
      entry.id === payload.articleId
        ? applyMutationToArticle(entry, 'reading_checkpoint', { checkpoint })
        : entry,
    );
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('feed-me-maybe:offline-article-updated', {
          detail: updated,
        }),
      );
    }
    void enqueueOfflineMutation(payload.scope, {
      articleId: payload.articleId,
      type: 'reading_checkpoint',
      checkpoint,
      queuedAt: checkpoint.updatedAt,
      articleSnapshot: currentSnapshot,
    })
      .then(() => {
        void refreshOfflineStatus(payload.scope);
      })
      .catch(() => undefined);
  }

  function scheduleCachedReadingCheckpoint(
    article: OfflineArticle,
    ratio: number,
    readerEl: HTMLElement,
  ): void {
    const normalizedRatio = Math.max(0, Math.min(1, Number(ratio.toFixed(4))));
    const heading = resolveCachedCheckpointHeading(readerEl);
    cachedPendingCheckpoint = {
      articleId: article.id,
      scope: userId,
      ratio: normalizedRatio,
      headingId: heading?.id ?? null,
      headingText: heading?.text ?? null,
      articleSnapshot: article,
    };
    if (cachedCheckpointTimer !== null) {
      clearTimeout(cachedCheckpointTimer);
    }
    cachedCheckpointTimer = setTimeout(() => {
      cachedCheckpointTimer = null;
      flushCachedReadingCheckpoint();
    }, READING_CHECKPOINT_DEBOUNCE_MS);
  }

  async function autoMarkCachedSavedArticleRead(
    article: OfflineArticle,
  ): Promise<void> {
    const scope = userId;
    try {
      await enqueueOfflineMutation(scope, {
        articleId: article.id,
        type: 'read',
        articleSnapshot: article,
      });
      const currentSnapshot =
        cachedArticle?.id === article.id ? cachedArticle : article;
      const updated = applyMutationToArticle(currentSnapshot, 'read');
      if (cachedArticle?.id === article.id) {
        cachedArticle = updated;
      }
      cachedAvailableArticles = cachedAvailableArticles.map((entry) =>
        entry.id === article.id ? applyMutationToArticle(entry, 'read') : entry,
      );
      syncOfflineQueueDismissal(article.id, 'read');
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('feed-me-maybe:offline-article-updated', {
            detail: updated,
          }),
        );
      }
      void refreshOfflineStatus(scope);
    } catch {
      // Ignore offline queue errors while scrolling.
    }
  }

  function updateCachedReaderProgress(): void {
    if (!cachedReader?.open || !cachedArticle || cachedRestoringScroll) return;
    const max = Math.max(
      0,
      cachedReader.scrollHeight - cachedReader.clientHeight,
    );
    if (max <= 0) return;
    const scrollTop = Math.max(0, cachedReader.scrollTop);
    if (cachedProgrammaticScroll) {
      const matchesTarget =
        cachedProgrammaticScrollTarget === null ||
        Math.abs(scrollTop - cachedProgrammaticScrollTarget) <= 2;
      clearCachedProgrammaticScroll();
      if (matchesTarget) return;
    }
    cachedReadingProgressCache.record(cachedArticle.id, scrollTop, max, {
      restoringScroll: cachedRestoringScroll,
    });
    const currentRatio = Math.max(0, Math.min(1, scrollTop / max));
    scheduleCachedReadingCheckpoint(cachedArticle, currentRatio, cachedReader);
    if (
      cachedArticle.saved &&
      !cachedArticle.read &&
      cachedAutoMarkedReadForId !== cachedArticle.id &&
      !cachedActionPending &&
      hasReachedSavedReadThreshold(scrollTop, max)
    ) {
      cachedAutoMarkedReadForId = cachedArticle.id;
      void autoMarkCachedSavedArticleRead(cachedArticle);
    }
  }

  const cachedScrollCoalescer = createScrollFrameCoalescer(
    updateCachedReaderProgress,
    {
      isRestoringScroll: () => cachedRestoringScroll,
    },
  );

  function flushCachedReaderProgress(): void {
    cachedScrollCoalescer.cancel();
    cachedReadingProgressCache.flush();
    flushCachedReadingCheckpoint();
  }

  function restoreCachedReaderScroll(
    article: OfflineArticle,
    options: { resetToTopIfMissing?: boolean } = {},
  ): boolean {
    cachedRestoringScroll = true;
    cachedScrollCoalescer.cancel();
    clearCachedProgrammaticScroll();
    try {
      if (!cachedReader) return false;
      const savedProgress = cachedReadingProgressCache.get(article.id);
      const max = Math.max(
        0,
        cachedReader.scrollHeight - cachedReader.clientHeight,
      );
      if (
        savedProgress &&
        (savedProgress.scrollTop > 0 || savedProgress.ratio > 0)
      ) {
        const targetTop =
          max > 0 && savedProgress.ratio > 0
            ? Math.round(savedProgress.ratio * max)
            : savedProgress.scrollTop;
        const nextTop = Math.max(
          0,
          Math.min(max > 0 ? max : targetTop, targetTop),
        );
        beginCachedProgrammaticScroll(nextTop);
        cachedReader.scrollTop = nextTop;
        return true;
      }
      if (cachedArticleBodyEl && article.reading_checkpoint_heading_id) {
        const target = findReaderFragmentTarget(
          cachedArticleBodyEl,
          article.reading_checkpoint_heading_id,
        );
        if (target) {
          openClosedDetailsAncestors(target, cachedArticleBodyEl);
          scrollElementIntoContainer(cachedReader, target, {
            behavior: 'auto',
            clampToMax: 'when-positive',
            beforeContainerScroll: (_container, nextTop) => {
              beginCachedProgrammaticScroll(nextTop);
            },
            beforeFallbackScroll: () => {
              beginCachedProgrammaticScroll(null);
            },
          });
          return true;
        }
      }
      if (
        typeof article.reading_progress_ratio === 'number' &&
        Number.isFinite(article.reading_progress_ratio) &&
        article.reading_progress_ratio > 0 &&
        max > 0
      ) {
        const ratio = Math.min(1, Math.max(0, article.reading_progress_ratio));
        const nextTop = Math.max(0, Math.min(max, Math.round(ratio * max)));
        beginCachedProgrammaticScroll(nextTop);
        cachedReader.scrollTop = nextTop;
        return true;
      }
      if (options.resetToTopIfMissing) {
        beginCachedProgrammaticScroll(0);
        cachedReader.scrollTop = 0;
      }
      return false;
    } finally {
      cachedRestoringScroll = false;
    }
  }

  $effect(() => {
    const dialog = cachedReader;
    if (!dialog) return;
    dialog.addEventListener('scroll', cachedScrollCoalescer.onScroll, {
      passive: true,
    });
    return () => {
      dialog.removeEventListener('scroll', cachedScrollCoalescer.onScroll);
      clearCachedProgrammaticScroll();
    };
  });

  setContext(
    'openCachedArticle',
    async (
      article: OfflineArticle,
      options?: { origin?: string | null; autoStartSpeech?: boolean },
    ) => {
      if (!showAppShell || !cachedReader) return;
      const wasAlreadyOpen = cachedReader.open;
      if (wasAlreadyOpen) {
        flushCachedReaderProgress();
      }
      if (!wasAlreadyOpen && typeof document !== 'undefined') {
        const active = document.activeElement;
        cachedReaderOpener =
          active instanceof HTMLElement && !cachedReader.contains(active)
            ? active
            : null;
      }
      stopCachedSpeech({ restoreFocus: false });
      cachedOutlineOpen = false;
      cachedSpeechVoices = getAvailableSpeechVoices();
      cachedReaderOrigin = validateStreamOrigin(
        options?.origin ?? `${page.url.pathname}${page.url.search}`,
      );
      lastQueuedCachedCheckpointSignature = '';
      cachedAutoMarkedReadForId = null;
      const normalizedUrl = safeExternalArticleUrl(article.url) ?? '';
      const initialArticle: OfflineArticle = {
        ...article,
        url: normalizedUrl,
      };
      cachedRestoringScroll = true;
      cachedScrollCoalescer.cancel();
      cachedArticle = initialArticle;
      await tick();
      if (!cachedReader.open) {
        cachedReader.showModal();
      }
      const restoredInitial = restoreCachedReaderScroll(initialArticle, {
        resetToTopIfMissing: wasAlreadyOpen,
      });
      const scope = userId;
      const cached = await getCachedArticles(scope).catch(() => []);
      if (cachedReader?.open && showAppShell && scope === userId) {
        cachedAvailableArticles = cached;
        if (cachedArticle?.id === article.id) {
          const matched = cached.find((entry) => entry.id === article.id);
          if (matched) {
            cachedArticle = {
              ...matched,
              url: safeExternalArticleUrl(matched.url) ?? normalizedUrl,
              archive_url: matched.archive_url ?? article.archive_url ?? null,
              author: matched.author || article.author || null,
              summary: matched.summary || article.summary || null,
              image_url: matched.image_url || article.image_url || null,
              feed_id: matched.feed_id || article.feed_id || null,
              feed_title: matched.feed_title || article.feed_title || null,
              note:
                matched.note !== undefined
                  ? matched.note
                  : (article.note ?? null),
              read: Boolean(cachedArticle.read || article.read || matched.read),
              hidden: Boolean(
                cachedArticle.hidden || article.hidden || matched.hidden,
              ),
            };
            if (
              !restoredInitial &&
              cachedReader.scrollTop === 0 &&
              (cachedArticle.reading_checkpoint_heading_id ||
                (typeof cachedArticle.reading_progress_ratio === 'number' &&
                  Number.isFinite(cachedArticle.reading_progress_ratio) &&
                  cachedArticle.reading_progress_ratio > 0))
            ) {
              await tick();
              if (cachedReader?.open && cachedArticle?.id === article.id) {
                restoreCachedReaderScroll(cachedArticle);
              }
            }
          }
        }
        if (options?.autoStartSpeech && cachedArticle?.id === article.id) {
          await tick();
          startCachedSpeech({ fromTop: true });
        }
      }
    },
  );

  let cachedActionPending = $state(false);

  const cachedQueueNeighbors = $derived.by(() => {
    void cachedQueueVersion;
    if (
      !cachedArticle ||
      !cachedReaderOrigin ||
      typeof window === 'undefined'
    ) {
      return { previous: null as string | null, next: null as string | null };
    }
    try {
      const resolved = resolveOfflineQueueNeighbors(
        sessionStorage.getItem(READER_QUEUE_STORAGE_KEY),
        {
          articleId: cachedArticle.id,
          origin: cachedReaderOrigin,
          scope: userId,
          cachedArticleIds: cachedAvailableArticles.map((item) => item.id),
        },
      );
      return { previous: resolved.previous, next: resolved.next };
    } catch {
      return { previous: null as string | null, next: null as string | null };
    }
  });

  function syncOfflineQueueDismissal(
    articleId: string,
    type: OfflineMutationType,
  ): void {
    if (!cachedReaderOrigin || typeof window === 'undefined') return;
    const dismissal = getQueueDismissalChange(cachedReaderOrigin, type);
    if (dismissal === null) return;
    try {
      const resolved = resolveOfflineQueueNeighbors(
        sessionStorage.getItem(READER_QUEUE_STORAGE_KEY),
        {
          articleId,
          origin: cachedReaderOrigin,
          scope: userId,
        },
      );
      if (!resolved.queue) return;
      const currentDismissed = resolved.queue.dismissedIds ?? [];
      const nextDismissed = dismissal
        ? currentDismissed.includes(articleId)
          ? currentDismissed
          : [...currentDismissed, articleId]
        : currentDismissed.filter((id) => id !== articleId);
      const serialized = serializeReaderQueue({
        ...resolved.queue,
        dismissedIds: nextDismissed,
      });
      if (serialized) {
        sessionStorage.setItem(READER_QUEUE_STORAGE_KEY, serialized);
        cachedQueueVersion += 1;
      }
    } catch {
      // Ignore restricted sessionStorage errors.
    }
  }

  async function openCachedQueueNeighbor(
    targetId: string | null,
    options: { bypassPending?: boolean; autoStartSpeech?: boolean } = {},
  ) {
    if (
      !targetId ||
      (cachedActionPending && !options.bypassPending) ||
      !showAppShell
    ) {
      return;
    }
    const activeBeforeNav =
      typeof document !== 'undefined' &&
      cachedReader &&
      document.activeElement instanceof HTMLElement &&
      cachedReader.contains(document.activeElement)
        ? document.activeElement
        : null;
    const focusGuard = createFocusGuard(activeBeforeNav ?? cachedReader);
    const scope = userId;
    const latestCached = await getCachedArticles(scope).catch(
      () => cachedAvailableArticles,
    );
    if (scope !== userId) return;
    cachedAvailableArticles = latestCached;
    const target = latestCached.find((entry) => entry.id === targetId);
    if (!target) {
      if (options?.autoStartSpeech) {
        stopCachedSpeech();
      }
      return;
    }
    flushCachedReaderProgress();
    stopCachedSpeech({ restoreFocus: false });
    cachedOutlineOpen = false;
    lastQueuedCachedCheckpointSignature = '';
    cachedAutoMarkedReadForId = null;
    const normalizedUrl = safeExternalArticleUrl(target.url) ?? '';
    const hideOnOpen =
      data.globalSettings?.hideOnOpen !== undefined
        ? Boolean(data.globalSettings.hideOnOpen)
        : Boolean(cachedLayoutSummary?.globalSettings?.hideOnOpen);
    const shouldRecordOpen = shouldRecordArticleOpen(target);
    const nextRead = shouldRecordOpen
      ? applyMutationToArticle({ ...target, url: normalizedUrl }, 'open', {
          hideOnOpen,
        })
      : { ...target, url: normalizedUrl };
    cachedRestoringScroll = true;
    cachedScrollCoalescer.cancel();
    cachedArticle = nextRead;
    await tick();
    restoreCachedReaderScroll(nextRead, { resetToTopIfMissing: true });
    if (options?.autoStartSpeech) {
      if (cachedReader?.open && cachedArticle?.id === target.id) {
        startCachedSpeech({ fromTop: true });
      }
    }
    if (cachedReader?.open && focusGuard.hadFocus) {
      const fallbacks = options?.autoStartSpeech
        ? [
            () => cachedSpeechToggleBtnEl,
            () => cachedQueueNextBtnEl,
            () => cachedQueuePrevBtnEl,
            () => cachedReaderCloseBtnEl,
          ]
        : [
            () => cachedQueueNextBtnEl,
            () => cachedQueuePrevBtnEl,
            () => cachedReaderCloseBtnEl,
          ];
      focusGuard.retain(fallbacks, { preventScroll: true });
    }
    if (shouldRecordOpen) {
      void enqueueOfflineMutation(scope, {
        articleId: target.id,
        type: 'open',
        hideOnOpen,
        articleSnapshot: target,
      })
        .then(() => {
          if (scope !== userId) return;
          cachedAvailableArticles = cachedAvailableArticles.map((entry) =>
            entry.id === target.id ? nextRead : entry,
          );
          window.dispatchEvent(
            new CustomEvent('feed-me-maybe:offline-article-updated', {
              detail: nextRead,
            }),
          );
          void refreshOfflineStatus(scope);
        })
        .catch(() => {
          // Ignore read queue errors while browsing offline.
        });
    }
  }

  async function updateCachedArticle(type: OfflineMutationType) {
    const article = cachedArticle;
    if (!article || cachedActionPending) return;
    const scope = userId;
    const activeBeforeAction =
      typeof document !== 'undefined' &&
      cachedReader &&
      document.activeElement instanceof HTMLElement &&
      cachedReader.contains(document.activeElement)
        ? document.activeElement
        : null;
    const openerToRestore = cachedReaderOpener;
    const focusGuard = createFocusGuard(activeBeforeAction ?? cachedReader);
    const shouldAdvanceOnDismiss =
      type === 'hide' ||
      type === 'thumbs_down' ||
      (cachedReaderOrigin !== null &&
        getQueueDismissalChange(cachedReaderOrigin, type) === true);
    const nextNeighborBeforeDismiss = cachedQueueNeighbors.next;
    cachedActionPending = true;
    try {
      await enqueueOfflineMutation(scope, {
        articleId: article.id,
        type,
        articleSnapshot: article,
      });
      if (scope !== userId) return;
      if (cachedArticle?.id === article.id) {
        const updated = applyMutationToArticle(cachedArticle, type);
        cachedArticle = updated;
        cachedAvailableArticles = cachedAvailableArticles.map((entry) =>
          entry.id === updated.id ? updated : entry,
        );
        syncOfflineQueueDismissal(article.id, type);
        window.dispatchEvent(
          new CustomEvent('feed-me-maybe:offline-article-updated', {
            detail: updated,
          }),
        );
        if (shouldAdvanceOnDismiss) {
          const candidateNext =
            cachedQueueNeighbors.next ?? nextNeighborBeforeDismiss;
          const nextTarget =
            candidateNext && candidateNext !== article.id
              ? candidateNext
              : null;
          if (nextTarget) {
            await openCachedQueueNeighbor(nextTarget, { bypassPending: true });
          } else {
            cachedReader?.close();
          }
        }
      }
      if (scope !== userId) return;
      addToast('Action queued for sync', 'info');
      void refreshOfflineStatus(scope);
    } catch {
      if (scope === userId) {
        addToast('Could not queue the article action', 'error');
      }
    } finally {
      cachedActionPending = false;
      await tick();
      if (focusGuard.hadFocus) {
        if (cachedReader?.open) {
          focusGuard.retain(
            [
              () => cachedQueueNextBtnEl,
              () => cachedQueuePrevBtnEl,
              () => cachedReaderCloseBtnEl,
            ],
            { preventScroll: true },
          );
        } else {
          focusGuard.restore([() => openerToRestore, () => mainContentEl], {
            preventScroll: true,
          });
        }
      }
    }
  }

  function handleCachedReaderClick(event: MouseEvent): void {
    const target = getUnmodifiedPrimaryClickTarget(event);
    if (!target || !cachedReader) return;
    const anchor = target.closest<HTMLAnchorElement>('a[href]');
    if (anchor) {
      if (anchor.closest('[aria-label="Table of contents"]')) return;

      const rawHref = anchor.getAttribute('href')?.trim();
      const cachedBaseUrl = cachedArticle
        ? resolveArticlePrimaryExternalUrl(cachedArticle) || cachedArticle.url
        : undefined;
      if (anchor.getAttribute('data-image-link') === 'true') {
        const img = anchor.querySelector('img');
        const base = cachedBaseUrl ?? '';
        const loadedSrc =
          img &&
          !(
            img.complete === true &&
            typeof img.naturalWidth === 'number' &&
            img.naturalWidth === 0
          )
            ? img.currentSrc
            : '';
        const inlineSrc =
          (loadedSrc ? normalizeArticleImageUrl(loadedSrc, base) : null) ??
          normalizeArticleImageUrl(img?.getAttribute('src') ?? '', base) ??
          parseSrcsetCandidates(img?.getAttribute('srcset') ?? '')
            .map((entry) => normalizeArticleImageUrl(entry.url, base))
            .find((url): url is string => Boolean(url)) ??
          null;
        const normalizedHref = rawHref
          ? normalizeArticleImageUrl(rawHref, base)
          : null;
        const upgradesToHref = Boolean(
          normalizedHref && isImageTargetUrl(normalizedHref),
        );
        const primarySrc = upgradesToHref ? normalizedHref : inlineSrc;
        if (primarySrc) {
          event.preventDefault();
          const fallbackSrc =
            upgradesToHref && inlineSrc && inlineSrc !== primarySrc
              ? inlineSrc
              : undefined;
          const alt = img?.getAttribute('alt')?.trim() ?? '';
          const title = normalizeImageTitleText(img?.getAttribute('title'));
          const figCaption = normalizeImageTitleText(
            anchor.closest('figure')?.querySelector('figcaption')?.textContent,
          );
          const caption = resolveArticleImageCaption({
            caption: figCaption,
            title,
            alt,
          });
          openCachedImagePreview(
            {
              src: primarySrc,
              ...(fallbackSrc ? { fallbackSrc } : {}),
              alt:
                alt ||
                title ||
                figCaption ||
                `Illustration for ${cachedArticle?.title || 'article'}`,
              ...(title ? { title } : {}),
              caption,
              ...(!upgradesToHref && normalizedHref
                ? { linkHref: normalizedHref }
                : {}),
            },
            anchor,
          );
          return;
        }
      }

      const fragment = extractReaderLinkFragment(anchor, {
        baseUrl: cachedBaseUrl,
        archiveUrl: cachedArticle?.archive_url,
      });
      if (fragment === null) {
        return;
      }

      event.preventDefault();
      if (!fragment) return;

      let targetEl = findReaderFragmentTarget(cachedReader, fragment);
      if (!targetEl) {
        extractArticleHeadings(cachedReader);
        targetEl = findReaderFragmentTarget(cachedReader, fragment);
      }
      if (!targetEl) return;

      openClosedDetailsAncestors(targetEl, cachedReader);

      const focusEl = resolveReaderAnchorFocusTarget(targetEl, cachedReader);
      if (focusEl !== targetEl) {
        openClosedDetailsAncestors(focusEl, cachedReader);
      }

      const readerDialog = cachedReader;
      scrollElementIntoContainer(readerDialog, focusEl, {
        getTopOffset: () =>
          (readerDialog.querySelector<HTMLElement>('form')?.offsetHeight ??
            48) + 12,
      });
      focusEl.focus({ preventScroll: true });
      return;
    }

    if (
      cachedSpeechState === 'idle' ||
      cachedSpeechBlocks.length === 0 ||
      hasNonCollapsedTextSelection()
    ) {
      return;
    }
    const clickedIndex = findClickedSpeechBlockIndex(
      cachedSpeechBlocks,
      target,
      { root: cachedReader },
    );
    if (clickedIndex >= 0) {
      speakCachedBlockAt(clickedIndex, { scroll: false });
    }
  }

  function openAddFeedModal(options?: {
    previouslyFocused?: HTMLElement | null;
    initialUrl?: string;
    autoPreview?: boolean;
  }) {
    suppressAddFeedCleanupFocus = false;
    addFeedBusy = false;
    resetAddFeedBlogrollPreview();
    addFeedInitialUrl =
      typeof options?.initialUrl === 'string' ? options.initialUrl.trim() : '';
    addFeedAutoPreview =
      Boolean(options?.autoPreview) && addFeedInitialUrl.length > 0;
    addFeedPreviouslyFocused =
      options?.previouslyFocused !== undefined
        ? options.previouslyFocused
        : isMobileViewport && sidebarOpen
          ? mobileMoreButtonEl
          : (document.activeElement as HTMLElement | null);
    if (isMobileViewport && sidebarOpen) closeSidebar(false);
    showAddFeedModal = true;
  }

  setContext(
    'openAddFeed',
    (initialUrl?: string, options?: { autoPreview?: boolean }) =>
      openAddFeedModal(
        typeof initialUrl === 'string'
          ? { initialUrl, autoPreview: Boolean(options?.autoPreview) }
          : undefined,
      ),
  );

  function guardSyncStatusFocus(mutate: () => void) {
    const hadStatusFocus =
      typeof document !== 'undefined' &&
      isFocusWithin([desktopSyncStatusEl, mobileSyncStatusEl]);
    mutate();
    if (!hadStatusFocus) return;
    void tick().then(() => {
      if (!isBodyOrMissingFocus(document.activeElement)) return;
      focusFirstAvailable(
        [
          () =>
            desktopSyncStatusEl?.querySelector<HTMLElement>(
              'a, button:not(:disabled)',
            ),
          () =>
            mobileSyncStatusEl?.querySelector<HTMLElement>(
              'a, button:not(:disabled)',
            ),
          () => mainContentEl,
        ],
        { preventScroll: true },
      );
    });
  }

  function applyOfflineStatus(pendingCount: number, blocked = false) {
    guardSyncStatusFocus(() => {
      queuedActions = pendingCount;
      syncNeedsAttention = blocked;

      if (syncing) {
        offlineState = 'syncing';
      } else if (blocked) {
        offlineState = 'blocked';
      } else if (
        typeof navigator !== 'undefined' &&
        navigator.onLine === false
      ) {
        offlineState = 'offline';
      } else if (pendingCount > 0) {
        offlineState = 'queued';
      } else {
        offlineState = 'online';
      }
    });
  }

  function isOffline(): boolean {
    void browserOffline;
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  }

  function hasExpiredSessionAttention(): boolean {
    return coordinatorNeedsSignIn || liveStreamNeedsSignIn;
  }

  async function refreshOfflineStatus(scope: string) {
    if (typeof window === 'undefined') return;

    try {
      const status = await getOfflineSyncStatus(scope);
      if (status.needsSignIn) {
        markSessionExpired();
      }
      const expired = status.needsSignIn || hasExpiredSessionAttention();
      syncNeedsSignIn = expired;
      applyOfflineStatus(
        status.pendingCount,
        status.state === 'blocked' || (!isOffline() && expired),
      );
    } catch {
      const expired = syncNeedsSignIn || hasExpiredSessionAttention();
      syncNeedsSignIn = expired;
      applyOfflineStatus(
        queuedActions,
        syncNeedsAttention || (!isOffline() && expired),
      );
    }
  }

  async function handleManualSync() {
    if (syncing) return;
    guardSyncStatusFocus(() => {
      syncing = true;
      offlineState = 'syncing';
    });
    try {
      const synced = await syncFeeds();
      if (synced || !isOffline()) {
        await refreshAll();
      }
    } finally {
      guardSyncStatusFocus(() => {
        syncing = false;
      });
      void refreshOfflineStatus(userId);
    }
  }

  async function restoreFocusIfStatusUnmounted(hadStatusFocus: boolean) {
    if (!hadStatusFocus) return;
    await tick();
    const active = document.activeElement;
    if (
      !active ||
      active === document.body ||
      active === document.documentElement ||
      !active.isConnected
    ) {
      focusMainContent();
    }
  }

  const offlineBrowserFetch: typeof fetch = (input, init) => {
    const method = init?.method?.toUpperCase() ?? 'GET';
    if (method === 'GET' || method === 'HEAD') {
      return fetch(input, init);
    }
    return fetchWithCsrf(input, { ...init, timeoutMs: null });
  };

  async function retryOfflineActions() {
    if (syncing || isOffline()) {
      return;
    }

    const hadStatusFocus = Boolean(
      document.activeElement?.closest('.sync-status, .mobile-status-strip'),
    );
    const scope = userId;
    guardSyncStatusFocus(() => {
      syncing = true;
      offlineState = 'syncing';
    });
    try {
      const result = await retryBlockedOfflineMutations(scope, {
        fetchImpl: offlineBrowserFetch,
      });
      if (result.needsSignIn) {
        markSessionExpired();
      } else if (result.synced > 0) {
        liveStreamNeedsSignIn = false;
        clearSessionExpired();
      }
      const expired = result.needsSignIn || hasExpiredSessionAttention();
      syncNeedsSignIn = expired;
      const queueDrained = isOfflineQueueDrained(result) && !expired;
      syncing = false;
      applyOfflineStatus(
        result.remaining,
        result.state === 'blocked' ||
          result.blocked > 0 ||
          result.conflicts > 0 ||
          (!isOffline() && expired),
      );
      const isSyntheticFallback = hasSyntheticOfflineFallback(page.data, data);
      const shouldRefreshFallback =
        queueDrained &&
        result.blocked === 0 &&
        result.conflicts === 0 &&
        isSyntheticFallback;
      if (
        result.conflicts > 0 ||
        result.rollbackDetected ||
        shouldRefreshFallback ||
        (result.synced > 0 && queueDrained && isSyntheticFallback)
      ) {
        void refreshAll();
      } else if (result.synced > 0 && queueDrained) {
        invalidateReaderCounts();
        dispatchOfflineSyncReconciled(scope);
      }
      if (result.synced > 0 && queueDrained) {
        addToast(
          `${result.synced} offline action${result.synced === 1 ? '' : 's'} synced`,
          'success',
        );
      }
      if (result.blocked > 0 || result.conflicts > 0) {
        addToast('An offline action still needs your attention', 'error');
      }
    } catch {
      addToast('Could not retry offline actions.', 'error');
    } finally {
      guardSyncStatusFocus(() => {
        syncing = false;
      });
      await refreshOfflineStatus(scope);
      await restoreFocusIfStatusUnmounted(hadStatusFocus);
    }
  }

  async function dismissOfflineActions() {
    if (syncing || isOffline()) return;

    const hadStatusFocus = Boolean(
      document.activeElement?.closest('.sync-status, .mobile-status-strip'),
    );
    const scope = userId;
    guardSyncStatusFocus(() => {
      syncing = true;
    });
    try {
      const result = await dismissBlockedOfflineMutations(scope);
      guardSyncStatusFocus(() => {
        syncing = false;
      });
      if (result.dismissed > 0) {
        if (!isOffline()) {
          void refreshAll();
        }
        addToast(
          `${result.dismissed} offline conflict${result.dismissed === 1 ? '' : 's'} dismissed`,
          'info',
        );
      }
    } catch {
      addToast('Could not dismiss offline conflicts.', 'error');
    } finally {
      guardSyncStatusFocus(() => {
        syncing = false;
      });
      await refreshOfflineStatus(scope);
      await restoreFocusIfStatusUnmounted(hadStatusFocus);
    }
  }

  // Trigger sync on open and visibility change
  $effect(() => {
    if (!showAppShell || syncNeedsSignIn) return;

    // Let the shell paint before starting the background refresh. This keeps
    // startup responsive and avoids waking the radio when the app is hidden.
    const initialSyncTimeout =
      document.visibilityState === 'visible'
        ? window.setTimeout(() => {
            void syncFeeds({ silent: true });
          }, 450)
        : null;

    // Sync on visibility change (re-opening the tab/app)
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void syncFeeds({ silent: true });
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      if (initialSyncTimeout !== null) {
        window.clearTimeout(initialSyncTimeout);
      }
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  });

  async function handleFeedSubscribed(
    createdFeed: Record<string, unknown>,
    meta?: FeedSubscriptionSuccessMeta,
  ) {
    addFeedBusy = false;
    const validFeeds = Array.isArray(meta?.feeds)
      ? meta.feeds.filter(
          (entry) => Boolean(entry) && Object.keys(entry).length > 0,
        )
      : createdFeed && Object.keys(createdFeed).length > 0
        ? [createdFeed]
        : [];
    if (validFeeds.length === 0) return;

    const addedCount = validFeeds.length;
    const keepOpen = Boolean(meta?.addAnother);

    addToast(
      addedCount > 1
        ? `${addedCount} feeds added successfully`
        : 'Feed added successfully',
      'success',
    );

    if (keepOpen) {
      await refreshAll();
      return;
    }

    const opener = addFeedPreviouslyFocused;
    let refreshError: unknown = null;
    await runWithFocusHandoff(
      async () => {
        try {
          await refreshAll();
          await tick();
        } catch (error) {
          refreshError = error;
        }
        if (!showAddFeedModal) {
          return;
        }
        suppressAddFeedCleanupFocus = true;
        addFeedPreviouslyFocused = null;
        addFeedBusy = false;
        showAddFeedModal = false;
      },
      [opener, () => mainContentEl],
      { flush: tick },
    );

    if (refreshError) {
      throw refreshError;
    }
  }

  function startOfflineSyncForScope(scope: string): () => void {
    let pendingSyncedCount = 0;
    let notifiedBlocked = false;
    return installOfflineSync(scope, {
      onReplay: (result) => {
        if (result.needsSignIn) {
          markSessionExpired();
        } else if (result.synced > 0) {
          liveStreamNeedsSignIn = false;
          clearSessionExpired();
        }
        const expired = result.needsSignIn || hasExpiredSessionAttention();
        syncNeedsSignIn = expired;
        const hasAttentionItems =
          result.state === 'blocked' ||
          result.blocked > 0 ||
          result.conflicts > 0 ||
          (!isOffline() && expired);
        pendingSyncedCount += result.synced;
        const queueDrained = isOfflineQueueDrained(result) && !expired;
        applyOfflineStatus(result.remaining, hasAttentionItems);
        if (result.synced > 0) {
          void refreshOfflineStatus(scope);
        }
        if (queueDrained) {
          const syncedCount = pendingSyncedCount;
          pendingSyncedCount = 0;
          const isSyntheticFallback = hasSyntheticOfflineFallback(
            page.data,
            data,
          );
          const shouldRefreshFallback =
            navigator.onLine !== false &&
            result.blocked === 0 &&
            result.conflicts === 0 &&
            isSyntheticFallback;
          if (
            result.conflicts > 0 ||
            result.rollbackDetected ||
            shouldRefreshFallback ||
            (syncedCount > 0 &&
              navigator.onLine !== false &&
              isSyntheticFallback)
          ) {
            void refreshAll();
          } else if (syncedCount > 0) {
            invalidateReaderCounts();
            dispatchOfflineSyncReconciled(scope);
          }
          if (syncedCount > 0) {
            addToast(
              `${syncedCount} offline action${syncedCount === 1 ? '' : 's'} synced`,
              'success',
            );
          }
        } else if (result.conflicts > 0 || result.rollbackDetected) {
          void refreshAll();
        }
        if (hasAttentionItems) {
          void refreshOfflineStatus(scope);
          if (
            (result.blocked > 0 || result.conflicts > 0) &&
            !notifiedBlocked
          ) {
            notifiedBlocked = true;
            addToast('An offline action needs your attention', 'error');
          }
        } else {
          notifiedBlocked = false;
        }
      },
    });
  }

  async function logout() {
    if (loggingOut) return;
    const focusGuard = createFocusGuard(() => logoutButtonEl);
    loggingOut = true;
    let loggedOut = false;
    try {
      const scope = userId;
      await performLogout({
        scope,
        onBeforeLogoutRequest: () => {
          stopOfflineSync?.();
          stopOfflineSync = null;
        },
        onServerLoggedOut: () => {
          loggedOut = true;
          clearReaderSessionState();
          setSessionArticleSort(null);
          sessionSortRevision += 1;
          signedOut = true;
          signedOutSessionId = sessionId ?? '__signed_out__';
          sidebarOpen = false;
          showAddFeedModal = false;
          showShortcuts = false;
          showQuickJump = false;
          openCategories = [];
          sessionOpenedCategories = [];
          lastAutoExpandedRouteKey = '';
          lastLiveFeeds = [];
          lastLiveFeedCategories = undefined;
          lastLivePinnedSearches = [];
          lastLiveSavedSearches = [];
          pendingShellFeedMutations = [];
          lastServerFeedsRef = undefined;
          if (cachedReader?.open) {
            cachedReader.close();
          }
          stopCachedSpeech({ restoreFocus: false });
          cachedArticle = null;
          cachedReaderOrigin = null;
          cachedReaderOpener = null;
          cachedAvailableArticles = [];
          cachedLayoutSummary = null;
          cachedPinnedSearches = [];
        },
        onAborted: () => {
          if (showAppShell && !stopOfflineSync) {
            stopOfflineSync = startOfflineSyncForScope(scope);
          }
          void refreshOfflineStatus(scope);
        },
      });
    } catch {
      addToast('Failed to log out. Please try again.', 'error');
    } finally {
      loggingOut = false;
      if (!loggedOut && focusGuard.hadFocus) {
        await tick();
        focusGuard.retain();
      }
    }
  }

  // Persist server-supplied global reader preferences for offline reloads and SW responses.
  $effect(() => {
    if (
      typeof window === 'undefined' ||
      !showAppShell ||
      isFallbackLayout ||
      sessionId === 'offline' ||
      !data.globalSettings
    ) {
      return;
    }
    void persistOfflineGlobalSettings(userId, {
      articleOpenMode: data.globalSettings.articleOpenMode || 'app',
      hideOnOpen: Boolean(data.globalSettings.hideOnOpen),
      markReadOnScroll: Boolean(data.globalSettings.markReadOnScroll),
      defaultArticleSort,
      defaultFeedFilter,
      ...(data.globalSettings.keywordSpotlights !== undefined
        ? { keywordSpotlights: data.globalSettings.keywordSpotlights }
        : {}),
    }).catch(() => undefined);
  });

  const serviceWorkerRegistrationAllowed = $derived(
    isServiceWorkerRegistrationAllowed(
      effectiveSessionId,
      page.url.pathname,
      data.setupComplete,
    ),
  );
  let updateToastId: number | null = null;
  let activeWaitingWorker: ServiceWorker | null = null;
  let dismissedUpdateWorker: ServiceWorker | null = null;
  let pendingUpdateApply: (() => boolean) | null = null;

  function clearUpdateToast() {
    if (updateToastId !== null) {
      removeToast(updateToastId);
      updateToastId = null;
    }
  }

  $effect(() => {
    if (browserOffline || offlineState === 'offline') {
      clearUpdateToast();
    }
  });

  $effect(() => {
    if (!serviceWorkerRegistrationAllowed) {
      pendingUpdateApply = null;
      activeWaitingWorker = null;
      if (!effectiveSessionId || effectiveSessionId === 'offline') {
        dismissedUpdateWorker = null;
      }
      clearUpdateToast();
      return;
    }
    return registerAuthenticatedServiceWorker({
      enabled: !import.meta.env.DEV,
      sessionId: effectiveSessionId,
      pathname: untrack(() => page.url.pathname),
      setupComplete: data.setupComplete,
      onWaitingUpdate: (applyUpdate, waitingWorker) => {
        if (dismissedUpdateWorker && dismissedUpdateWorker !== waitingWorker) {
          dismissedUpdateWorker = null;
        }
        activeWaitingWorker = waitingWorker;
        pendingUpdateApply = applyUpdate;
        if (
          dismissedUpdateWorker === waitingWorker ||
          browserOffline ||
          offlineState === 'offline' ||
          (typeof navigator !== 'undefined' && navigator.onLine === false)
        ) {
          return;
        }
        if (
          updateToastId !== null &&
          toasts.some((toast) => toast.id === updateToastId)
        ) {
          return;
        }
        updateToastId = addToast(
          'Update available',
          'info',
          0,
          {
            label: 'Reload',
            run: () => {
              pendingUpdateApply?.();
            },
          },
          { persistent: true },
        );
      },
      onWaitingCleared: (reason) => {
        pendingUpdateApply = null;
        activeWaitingWorker = null;
        if (reason === 'controllerchange') {
          dismissedUpdateWorker = null;
        }
        clearUpdateToast();
      },
    });
  });

  $effect.pre(() => {
    configureReaderSpeech(data.speech);
    void cachedArticle;
    void browserOffline;
    cachedSpeechEngine = getActiveSpeechEngine();
  });

  // Activate the account-scoped offline store in $effect.pre so user switches
  // queue private-store purging ahead of child-route snapshot cache effects.
  let activeScopeActivation: {
    scope: string;
    promise: Promise<string>;
  } | null = null;
  let lastSidebarScope: string | null = null;
  $effect.pre(() => {
    if (typeof window === 'undefined' || !showAppShell) {
      activeScopeActivation = null;
      return;
    }
    const scope = userId;
    if (lastSidebarScope !== null && lastSidebarScope !== scope) {
      openCategories = [];
      sessionOpenedCategories = [];
      lastAutoExpandedRouteKey = '';
    }
    lastSidebarScope = scope;
    if (activeScopeActivation && activeScopeActivation.scope === scope) {
      return;
    }
    if (activeScopeActivation && activeScopeActivation.scope !== scope) {
      clearReaderSessionState();
      setSessionArticleSort(null);
      sessionSortRevision += 1;
      queuedActions = 0;
      syncNeedsAttention = false;
      syncNeedsSignIn = false;
      liveStreamNeedsSignIn = false;
      cachedArticle = null;
      cachedReaderOrigin = null;
      cachedAvailableArticles = [];
      cachedLayoutSummary = null;
      cachedPinnedSearches = [];
      showQuickJump = false;
      openCategories = [];
      sessionOpenedCategories = [];
      lastAutoExpandedRouteKey = '';
      lastLiveFeeds = [];
      lastLiveFeedCategories = undefined;
      lastLivePinnedSearches = [];
      lastLiveSavedSearches = [];
      pendingShellFeedMutations = [];
      lastServerFeedsRef = undefined;
      if (cachedReader?.open) {
        cachedReader.close();
      }
      stopCachedSpeech({ restoreFocus: false });
    }
    const promise = activateOfflineUser(scope);
    promise.catch((error) =>
      console.debug('Offline user activation unavailable', error),
    );
    activeScopeActivation = { scope, promise };
  });

  // Start the small, account-scoped outbox only after the shell is painted.
  // It sleeps while offline/hidden and wakes on an explicit online event or
  // Background Sync, keeping the PWA responsive and battery-conscious.
  $effect(() => {
    if (typeof window === 'undefined' || !showAppShell) return;

    const scope = userId;
    let disposed = false;
    const activation =
      activeScopeActivation?.scope === scope
        ? activeScopeActivation.promise
        : activateOfflineUser(scope);
    void activation
      .then(() => {
        if (disposed) return;
        stopOfflineSync = startOfflineSyncForScope(scope);
      })
      .catch((error) => console.debug('Offline sync unavailable', error));

    return () => {
      disposed = true;
      stopOfflineSync?.();
      stopOfflineSync = null;
    };
  });

  // Keep the shell's small status indicator in sync with the existing local
  // outbox and browser connection without adding a network request.
  $effect(() => {
    if (typeof window === 'undefined' || !showAppShell) return;

    const scope = userId;
    const normalizedScope = scope.trim();
    const refresh = () => {
      browserOffline =
        typeof navigator !== 'undefined' && navigator.onLine === false;
      void refreshOfflineStatus(scope);
    };
    const handleOffline = () => {
      guardSyncStatusFocus(() => {
        offlineState = 'offline';
      });
      refresh();
    };
    const handleOutboxChange = (event: Event) => {
      const detail = (
        event as CustomEvent<Partial<OfflineOutboxChangeDetail> | undefined>
      ).detail;
      if (detail?.scope && detail.scope !== normalizedScope) return;
      if (typeof detail?.pendingCount === 'number') {
        if (detail.needsSignIn) {
          markSessionExpired();
        }
        const expired =
          Boolean(detail.needsSignIn) || hasExpiredSessionAttention();
        syncNeedsSignIn = expired;
        applyOfflineStatus(
          detail.pendingCount,
          Boolean(detail.blocked) || (!isOffline() && expired),
        );
        return;
      }
      refresh();
    };

    window.addEventListener('online', refresh);
    window.addEventListener('offline', handleOffline);
    window.addEventListener(OFFLINE_OUTBOX_CHANGE_EVENT, handleOutboxChange);
    const statusInterval = window.setInterval(refresh, 15_000);
    refresh();

    return () => {
      window.removeEventListener('online', refresh);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener(
        OFFLINE_OUTBOX_CHANGE_EVENT,
        handleOutboxChange,
      );
      window.clearInterval(statusInterval);
    };
  });

  $effect(() => {
    if (!showAddFeedModal) return;

    if (!addFeedPreviouslyFocused) {
      addFeedPreviouslyFocused = document.activeElement as HTMLElement | null;
    }

    const rafId = requestAnimationFrame(() => {
      if (!showAddFeedModal) return;
      const urlInput =
        addFeedDialogEl?.querySelector<HTMLInputElement>('#modal-feed-url') ??
        (document.getElementById('modal-feed-url') as HTMLInputElement | null);
      if (urlInput && !urlInput.disabled) {
        urlInput.focus();
      } else {
        addFeedDialogEl?.focus();
      }
    });

    return () => {
      cancelAnimationFrame(rafId);
      const opener = addFeedPreviouslyFocused;
      const suppressRestore = suppressAddFeedCleanupFocus;
      suppressAddFeedCleanupFocus = false;
      addFeedPreviouslyFocused = null;
      addFeedBusy = false;
      resetAddFeedBlogrollPreview();
      addFeedInitialUrl = '';
      addFeedAutoPreview = false;
      if (!suppressRestore) {
        focusFirstAvailable([opener, () => mainContentEl], {
          preventScroll: true,
        });
      }
    };
  });

  $effect(() => {
    if (!showAddFeedModal || addFeedBlogrollPreviewOpen) return;

    return attachFocusTrap({
      container: () => addFeedDialogEl,
      initialFocus: false,
      restoreFocus: false,
      onEscape: () => {
        if (!addFeedModalBusy) {
          showAddFeedModal = false;
        }
      },
    });
  });

  $effect(() => {
    if (!showQuickJump) {
      quickJumpPreviouslyFocused = null;
    }
  });

  $effect(() => {
    if (!showShortcuts) {
      shortcutsPreviouslyFocused = null;
    }
  });

  function openShortcutsModal(previouslyFocused?: HTMLElement | null) {
    shortcutsPreviouslyFocused =
      previouslyFocused !== undefined
        ? previouslyFocused
        : isMobileViewport && sidebarOpen
          ? mobileMoreButtonEl
          : (document.activeElement as HTMLElement | null);
    if (isMobileViewport && sidebarOpen) closeSidebar(false);
    showShortcuts = true;
  }

  function openQuickJumpModal() {
    suppressQuickJumpCleanupFocus = false;
    pendingQuickJumpFocus = false;
    quickJumpPreviouslyFocused =
      isMobileViewport && sidebarOpen
        ? mobileMoreButtonEl
        : (document.activeElement as HTMLElement | null);
    if (isMobileViewport && sidebarOpen) closeSidebar(false);
    showQuickJump = true;
  }
  setContext('openQuickJump', openQuickJumpModal);

  const quickJumpCommands = $derived<QuickJumpCommandInput[]>([
    {
      id: 'add-feed',
      label: 'Add feed',
      subtitle: 'Command · Subscribe to a new RSS or Atom feed',
      badge: isOffline() ? 'Offline' : '+',
      disabled: isOffline(),
      keywords: ['subscribe', 'new feed', 'rss', 'atom', 'url', 'add'],
    },
    {
      id: 'sync-feeds',
      label: 'Sync feeds',
      subtitle: 'Command · Refresh all RSS and web feeds',
      badge: syncing ? 'Syncing…' : isOffline() ? 'Offline' : 'R',
      disabled: syncing || isOffline(),
      keywords: ['refresh', 'update', 'fetch', 'pull', 'reload', 'sync'],
    },
    {
      id: 'toggle-unread-only',
      label: 'Toggle unread-only sources',
      subtitle: 'Command · Filter sidebar sources to unread',
      badge: sidebarUnreadOnly ? 'On' : 'Off',
      keywords: ['unread', 'filter', 'sidebar', 'sources', 'hide read'],
    },
    {
      id: 'shortcuts',
      label: 'Keyboard shortcuts',
      subtitle: 'Command · Open keyboard shortcut reference',
      badge: '?',
      keywords: ['help', 'hotkeys', 'keys', 'cheatsheet', 'shortcuts'],
    },
    {
      id: 'surprise-saved',
      label: 'Surprise me (Saved)',
      subtitle: 'Command · Open a random saved article',
      badge: 'Random',
      keywords: ['random', 'shuffle', 'surprise', 'saved', 'bookmark', 'pick'],
    },
    {
      id: 'surprise-unread',
      label: 'Surprise me (Unread)',
      subtitle: 'Command · Open a random unread article',
      badge: 'Random',
      keywords: ['random', 'shuffle', 'surprise', 'unread', 'inbox', 'pick'],
    },
    {
      id: 'quick-read-5m',
      label: 'Quick read (<= 5 min)',
      subtitle: 'Command · Open a saved article of 5 min or less',
      badge: '<= 5m',
      keywords: [
        'quick',
        'short',
        'fast',
        '5 min',
        'break',
        'saved',
        'pick',
        'reading time',
      ],
    },
  ]);

  function getCurrentArticleIdForExclude(): string | undefined {
    if (!isArticleView) return undefined;
    const paramId = page.params?.id;
    if (typeof paramId === 'string' && paramId.trim()) {
      return paramId.trim();
    }
    const dataId = (page.data.article as { id?: unknown } | undefined)?.id;
    if (typeof dataId === 'string' && dataId.trim()) {
      return dataId.trim();
    }
    const match = page.url.pathname.match(/^\/articles\/([^/]+)/);
    if (match?.[1]) {
      try {
        return decodeURIComponent(match[1]);
      } catch {
        return match[1];
      }
    }
    return undefined;
  }

  let articlePickRequest = 0;

  async function runQuickJumpArticlePicker(options: {
    scope: ArticlePickerScope;
    maxMinutes?: number;
  }): Promise<void> {
    const excludeId = getCurrentArticleIdForExclude();
    const request = ++articlePickRequest;
    const startedAt = page.url.href;
    const result = await pickRandomArticle({
      scope: options.scope,
      ...(options.maxMinutes !== undefined
        ? { maxMinutes: options.maxMinutes }
        : {}),
      ...(excludeId ? { excludeId } : {}),
      userScope: userId,
      offline: isOffline(),
    });
    // A slow pick must not override a newer pick or navigation.
    if (request !== articlePickRequest || page.url.href !== startedAt) return;
    if (result.article?.id) {
      pendingQuickJumpFocus = true;
      suppressQuickJumpCleanupFocus = true;
      await goto(`/articles/${encodeURIComponent(result.article.id)}`);
      return;
    }
    addToast(
      result.error ?? formatEmptyPickMessage(options),
      result.error ? 'error' : 'info',
    );
  }

  async function handleQuickJumpCommand(commandId: string): Promise<void> {
    if (isMobileViewport && sidebarOpen) closeSidebar(false);
    switch (commandId) {
      case 'add-feed': {
        if (!isOffline()) {
          const previouslyFocused = quickJumpPreviouslyFocused;
          suppressQuickJumpCleanupFocus = true;
          openAddFeedModal({ previouslyFocused });
        }
        break;
      }
      case 'sync-feeds':
        if (!syncing && !isOffline()) {
          void handleManualSync();
        }
        break;
      case 'toggle-unread-only':
        sidebarUnreadOnly = !sidebarUnreadOnly;
        setSidebarUnreadOnly(sidebarUnreadOnly);
        break;
      case 'shortcuts': {
        const previouslyFocused = quickJumpPreviouslyFocused;
        suppressQuickJumpCleanupFocus = true;
        openShortcutsModal(previouslyFocused);
        break;
      }
      case 'surprise-saved':
        await runQuickJumpArticlePicker({ scope: 'saved' });
        break;
      case 'surprise-unread':
        await runQuickJumpArticlePicker({ scope: 'unread' });
        break;
      case 'quick-read-5m':
        await runQuickJumpArticlePicker({ scope: 'saved', maxMinutes: 5 });
        break;
    }
  }

  function isIgnoredQuickJumpModalNode(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    if (
      sidebarEl &&
      (value === sidebarEl ||
        (typeof sidebarEl.contains === 'function' &&
          sidebarEl.contains(value as Node)))
    ) {
      return true;
    }
    const el = value as {
      hasAttribute?: (name: string) => boolean;
      closest?: (selector: string) => unknown;
    };
    return Boolean(
      el.hasAttribute?.('data-quick-jump-dialog') ||
      el.closest?.('[data-quick-jump-dialog]'),
    );
  }

  function hasBlockingNonSidebarModal(event: KeyboardEvent): boolean {
    if (showAddFeedModal || showShortcuts || Boolean(cachedReader?.open)) {
      return true;
    }
    return isModalTargetOrOpen(
      isIgnoredQuickJumpModalNode(event.target) ? null : event.target,
      {
        activeElement: isIgnoredQuickJumpModalNode(document.activeElement)
          ? null
          : document.activeElement,
        querySelector: (selector: string) => {
          for (const el of document.querySelectorAll(selector)) {
            if (isIgnoredQuickJumpModalNode(el)) continue;
            if (el.hasAttribute('inert') || el.closest('[inert]')) continue;
            return el;
          }
          return null;
        },
      },
    );
  }

  type GChordAction = { type: 'route'; href: string } | { type: 'quick-jump' };

  const G_CHORD_ACTIONS: Record<string, GChordAction> = {
    a: { type: 'route', href: '/' },
    b: { type: 'route', href: '/saved' },
    h: { type: 'route', href: '/history' },
    d: { type: 'route', href: '/digest' },
    f: { type: 'route', href: '/feeds' },
    s: { type: 'route', href: '/settings' },
    c: { type: 'quick-jump' },
  };

  function focusSearchInputElement(appendTrailingSpace: boolean): boolean {
    const searchInput = document.getElementById(
      'search-query',
    ) as HTMLInputElement | null;
    if (!searchInput) return false;
    if (
      appendTrailingSpace &&
      searchInput.value.length > 0 &&
      !/\s$/.test(searchInput.value)
    ) {
      searchInput.value = `${searchInput.value} `;
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    searchInput.focus();
    const end = searchInput.value.length;
    try {
      searchInput.setSelectionRange(end, end);
    } catch {
      // Ignore selection errors on unsupported input environments.
    }
    return true;
  }

  async function focusSearchFromShortcut() {
    let appendTrailingSpace = false;
    if (page.url.pathname !== '/search') {
      const targetHref = buildScopedSearchHref(page.url, {
        defaultFeedFilter,
      });
      appendTrailingSpace = targetHref.includes('?q=');
      await goto(targetHref);
      await tick();
    }
    if (!focusSearchInputElement(appendTrailingSpace)) {
      requestAnimationFrame(() => {
        focusSearchInputElement(appendTrailingSpace);
      });
    }
  }

  const shortcutDispatcher = createShortcutDispatcher({
    chordRoutes: G_CHORD_ACTIONS,
    onChordNavigate: (chordAction) => {
      if (chordAction.type === 'quick-jump') {
        openQuickJumpModal();
        return;
      }
      const targetHref = withPreservedArticleSort(chordAction.href, page.url, {
        defaultSort: defaultArticleSort,
      });
      const current = `${page.url.pathname}${page.url.search}`;
      if (current !== targetHref) {
        void goto(targetHref);
      }
    },
    onGlobalShortcut: (action) => {
      if (action === 'toggle-unread') {
        const toggleHref = getUnreadToggleHref(page.url, {
          defaultSort: defaultArticleSort,
          defaultFeedFilter,
        });
        if (!toggleHref) {
          return false;
        }
        const current = `${page.url.pathname}${page.url.search}`;
        if (toggleHref !== current) {
          void goto(toggleHref, { replace: true, reset: false });
        }
        return true;
      }
      if (action === 'help') {
        openShortcutsModal();
      } else if (action === 'add-feed') {
        openAddFeedModal();
      } else if (action === 'sync') {
        void handleManualSync();
      } else if (action === 'search') {
        void focusSearchFromShortcut();
      }
    },
    isModalOpen: () =>
      showAddFeedModal ||
      showShortcuts ||
      showQuickJump ||
      Boolean(cachedReader?.open) ||
      (isMobileViewport && sidebarOpen),
  });

  setContext<ShortcutShellContext>(SHORTCUT_SHELL_CONTEXT_KEY, {
    registerViewHandler: (handler) =>
      shortcutDispatcher.registerViewHandler(handler),
    focusMainContent,
  });

  function moveFocusOutOfCollapsedSidebar() {
    if (typeof document === 'undefined' || !sidebarEl) return;
    const active = document.activeElement;
    if (active && (active === sidebarEl || sidebarEl.contains(active))) {
      focusMainContent();
    }
  }

  function setReaderFocusModeState(enabled: boolean): boolean {
    const next = Boolean(enabled);
    readerFocusMode = next;
    setReaderFocusMode(next);
    if (!isMobileViewport && isArticleView && next) {
      moveFocusOutOfCollapsedSidebar();
    }
    return next;
  }

  setContext<ReaderFocusContext>(READER_FOCUS_CONTEXT_KEY, {
    get active() {
      return readerFocusMode;
    },
    setFocusMode: (enabled) => {
      setReaderFocusModeState(enabled);
    },
    toggleFocusMode: () => setReaderFocusModeState(!readerFocusMode),
  });

  $effect(() => {
    if (!showAppShell) {
      shortcutDispatcher.reset();
      showAddFeedModal = false;
      addFeedBusy = false;
      resetAddFeedBlogrollPreview();
      showQuickJump = false;
      showShortcuts = false;
      sidebarOpen = false;
      readerFocusMode = false;
      cachedArticle = null;
      cachedReaderOrigin = null;
      if (cachedReader?.open) {
        cachedReader.close();
      }
      return;
    }

    const handleGlobalShortcut = (event: KeyboardEvent) => {
      if (isQuickJumpShortcut(event)) {
        if (hasBlockingNonSidebarModal(event)) {
          return;
        }
        event.preventDefault();
        shortcutDispatcher.reset();
        if (showQuickJump) {
          showQuickJump = false;
        } else {
          openQuickJumpModal();
        }
        return;
      }

      shortcutDispatcher.handleKeydown(event);
    };

    document.addEventListener('keydown', handleGlobalShortcut);
    return () => {
      shortcutDispatcher.reset();
      document.removeEventListener('keydown', handleGlobalShortcut);
    };
  });

  const navItems = [
    { href: '/', label: 'All' },
    { href: '/search', label: 'Search' },
    { href: '/saved', label: 'Saved' },
    { href: '/snoozed', label: 'Snoozed' },
    { href: '/highlights', label: 'Highlights' },
    { href: '/history', label: 'History' },
    { href: '/digest', label: 'Briefing' },
    { href: '/feeds', label: 'Feeds' },
  ];

  const mobileCoreItems = navItems.filter((item) =>
    ['/', '/search', '/saved', '/snoozed'].includes(item.href),
  );
  const isArticleView = $derived(isActiveArticleReaderPage(page));
  const desktopSidebarCollapsed = $derived(
    !isMobileViewport && isArticleView && readerFocusMode,
  );

  $effect(() => {
    if (desktopSidebarCollapsed) {
      moveFocusOutOfCollapsedSidebar();
    }
  });
  const activeReaderMode = $derived.by<
    'app' | 'iframe' | 'proxy' | 'archive' | null
  >(() => {
    if (!isArticleView) return null;
    const urlMode = page.url.searchParams.get('mode');
    if (
      urlMode === 'app' ||
      urlMode === 'iframe' ||
      urlMode === 'proxy' ||
      urlMode === 'archive'
    ) {
      return urlMode;
    }
    const effective = page.data.effectiveMode;
    if (
      effective === 'app' ||
      effective === 'iframe' ||
      effective === 'proxy' ||
      effective === 'archive'
    ) {
      return effective;
    }
    const feedMode = (
      page.data.article as { feed_open_mode?: unknown } | undefined
    )?.feed_open_mode;
    if (
      feedMode === 'app' ||
      feedMode === 'iframe' ||
      feedMode === 'proxy' ||
      feedMode === 'archive'
    ) {
      return feedMode;
    }
    const globalMode = page.data.globalSettings?.articleOpenMode;
    if (
      globalMode === 'app' ||
      globalMode === 'iframe' ||
      globalMode === 'proxy' ||
      globalMode === 'archive'
    ) {
      return globalMode;
    }
    return 'app';
  });

  const basePinnedSearches = $derived(
    isFallbackLayout &&
      (!Array.isArray(data.pinnedSearches) || data.pinnedSearches.length === 0)
      ? lastLivePinnedSearches.length > 0
        ? lastLivePinnedSearches
        : cachedPinnedSearches || []
      : data.pinnedSearches || [],
  );
  const pinnedSearches = $derived.by(() => {
    let current = basePinnedSearches;
    for (const entry of pendingShellFeedMutations) {
      current = applyFeedStateMutationToSearches(current, entry.mutation);
    }
    return current;
  });
  const baseShellSavedSearches = $derived(
    isFallbackLayout &&
      (!Array.isArray(data.savedSearches) || data.savedSearches.length === 0)
      ? lastLiveSavedSearches.length > 0
        ? lastLiveSavedSearches
        : basePinnedSearches
      : data.savedSearches || basePinnedSearches,
  );
  const shellSavedSearches = $derived.by(() => {
    let current = baseShellSavedSearches;
    for (const entry of pendingShellFeedMutations) {
      current = applyFeedStateMutationToSearches(current, entry.mutation);
    }
    return current;
  });

  function savedSearchHref(search: {
    query: string;
    sort: 'relevance' | 'recent' | 'oldest';
  }): string {
    const normalizedQuery = buildPinnedSearchQuery(search.query);
    const params = new SvelteURLSearchParams();
    params.set('q', normalizedQuery);
    params.set(
      'sort',
      resolveEffectiveSearchSort(normalizedQuery, search.sort),
    );
    return `/search?${params.toString()}`;
  }

  const activePinnedSearchId = $derived.by(() => {
    if (page.url.pathname !== '/search') return null;
    return findActiveSavedSearchId(pinnedSearches, {
      query: page.url.searchParams.get('q') || '',
      sort: page.url.searchParams.get('sort'),
    });
  });

  function isCurrentNavItem(
    href: string,
    options: {
      ignorePinnedSearch?: boolean;
      allowCategoryScope?: boolean;
    } = {},
  ): boolean {
    const path = page.url.pathname;
    if (
      href === '/' &&
      !options.allowCategoryScope &&
      page.url.searchParams.has('category')
    ) {
      return false;
    }
    if (
      href === '/digest' &&
      (page.url.searchParams.has('category') ||
        page.url.searchParams.has('feedId'))
    ) {
      return false;
    }
    if (
      href === '/search' &&
      !options.ignorePinnedSearch &&
      activePinnedSearchId !== null
    ) {
      return false;
    }
    return href === '/'
      ? path === '/'
      : path === href || path.startsWith(`${href}/`);
  }

  const adminItems = [{ href: '/settings', label: 'Settings' }];

  let secondaryOpen = $state(false);

  function closeSidebar(restoreFocus = false) {
    const focusTarget = sidebarOpener || mobileMoreButtonEl;
    sidebarOpen = false;
    if (restoreFocus && focusTarget) {
      void tick().then(() => focusTarget.focus());
    }
  }

  function openMore() {
    sidebarOpener = document.activeElement as HTMLElement | null;
    secondaryOpen = true;
    sidebarOpen = true;
  }

  $effect(() => {
    const path = page.url.pathname;
    if (path.startsWith('/recovery') || path.startsWith('/settings')) {
      secondaryOpen = true;
    }
  });

  // Derived so that reloading layout data does not reconnect the event stream.
  const setupReady = $derived(data.setupComplete !== false);
  const sessionAuthAttention = $derived(
    syncNeedsSignIn || coordinatorNeedsSignIn || liveStreamNeedsSignIn,
  );
  let reconnectLiveStreamAfterAuthRecovery: (() => void) | null = null;

  $effect(() => {
    if (!sessionAuthAttention) {
      reconnectLiveStreamAfterAuthRecovery?.();
    }
  });

  // Real-time updates via SSE (with lightweight auth probe on Data Saver resume)
  $effect(() => {
    if (!showAppShell || !setupReady) return;

    type NetworkInformation = { saveData?: boolean };
    type NavigatorWithConnection = Navigator & {
      connection?: NetworkInformation;
    };

    let eventSource: EventSource | null = null;
    let reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
    let probeController: AbortController | null = null;
    let inFlightAuthProbe: Promise<void> | null = null;
    let lastAuthProbeCompletedAt = 0;
    let reconnectAttempt = 0;
    let authBlocked = untrack(
      () => syncNeedsSignIn || coordinatorNeedsSignIn || liveStreamNeedsSignIn,
    );
    let setupBlocked = false;
    let disposed = false;
    const reconnectBaseMs = 5000;
    const reconnectMaxMs = 60_000;
    const authProbeCoalesceMs = 250;

    function isSaveDataEnabled(): boolean {
      const connection = (navigator as NavigatorWithConnection).connection;
      return connection?.saveData === true;
    }

    function isSessionBlockedByAuth(): boolean {
      return (
        authBlocked ||
        untrack(
          () =>
            syncNeedsSignIn || coordinatorNeedsSignIn || liveStreamNeedsSignIn,
        )
      );
    }

    function canUseLiveUpdates() {
      return (
        !isSessionBlockedByAuth() &&
        !setupBlocked &&
        document.visibilityState === 'visible' &&
        navigator.onLine !== false &&
        !isSaveDataEnabled()
      );
    }

    function clearReconnect() {
      if (reconnectTimeout) {
        clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
      }
    }

    function abortProbe() {
      if (probeController) {
        probeController.abort();
        probeController = null;
      }
      inFlightAuthProbe = null;
    }

    function closeConnection() {
      clearReconnect();
      abortProbe();
      eventSource?.close();
      eventSource = null;
    }

    function scheduleReconnect() {
      if (disposed || !canUseLiveUpdates() || reconnectTimeout) return;

      const exponentialDelay = Math.min(
        reconnectBaseMs * 2 ** reconnectAttempt,
        reconnectMaxMs,
      );
      const jitter = Math.round(exponentialDelay * (0.1 + Math.random() * 0.2));
      reconnectAttempt = Math.min(reconnectAttempt + 1, 4);
      reconnectTimeout = setTimeout(() => {
        reconnectTimeout = null;
        connect();
      }, exponentialDelay + jitter);
    }

    function checkSessionAuthLightweight(
      options: { reconnectOnSuccess?: boolean; coalesce?: boolean } = {},
    ): Promise<void> {
      const { reconnectOnSuccess = false, coalesce = true } = options;
      if (
        disposed ||
        document.visibilityState !== 'visible' ||
        navigator.onLine === false
      ) {
        return Promise.resolve();
      }
      if (inFlightAuthProbe) {
        return inFlightAuthProbe;
      }
      if (
        coalesce &&
        lastAuthProbeCompletedAt > 0 &&
        Date.now() - lastAuthProbeCompletedAt < authProbeCoalesceMs
      ) {
        return Promise.resolve();
      }

      const controller = new AbortController();
      probeController = controller;
      let run: Promise<void> | null = null;
      run = (async () => {
        let shouldScheduleReconnect = reconnectOnSuccess;
        try {
          const res = await fetch('/api/events', {
            method: 'HEAD',
            cache: 'no-store',
            credentials: 'same-origin',
            signal: controller.signal,
          });
          if (probeController === controller) {
            probeController = null;
          }
          controller.abort();
          if (disposed) return;

          if (res.status === 401) {
            authBlocked = true;
            shouldScheduleReconnect = false;
            closeConnection();
            const alreadyExpired = untrack(
              () =>
                syncNeedsSignIn ||
                coordinatorNeedsSignIn ||
                liveStreamNeedsSignIn,
            );
            liveStreamNeedsSignIn = true;
            markSessionExpired();
            syncNeedsSignIn = true;
            applyOfflineStatus(
              untrack(() => queuedActions),
              true,
            );
            if (!alreadyExpired) {
              addToast(
                isSaveDataEnabled()
                  ? 'Session expired — sign in to sync'
                  : 'Session expired — sign in to resume live updates',
                'warning',
              );
            }
            return;
          }

          if (res.status === 409) {
            setupBlocked = true;
            shouldScheduleReconnect = false;
            closeConnection();
            return;
          }

          if (
            res.status === 204 ||
            res.headers.get('x-session-authenticated') === '1'
          ) {
            const wasBlocked = isSessionBlockedByAuth();
            authBlocked = false;
            if (wasBlocked) {
              liveStreamNeedsSignIn = false;
              clearSessionExpired();
              void refreshOfflineStatus(userId);
              window.dispatchEvent(
                new CustomEvent('feed-me-maybe:replay-outbox', {
                  detail: { resumeAuth: true, scope: userId },
                }),
              );
            }
            if (!isSaveDataEnabled()) {
              shouldScheduleReconnect = false;
              connect();
            }
            return;
          }
        } catch {
          if (probeController === controller) {
            probeController = null;
          }
          if (disposed) return;
        } finally {
          if (inFlightAuthProbe === run) {
            inFlightAuthProbe = null;
            lastAuthProbeCompletedAt = Date.now();
          }
        }

        if (shouldScheduleReconnect) {
          scheduleReconnect();
        }
      })();

      inFlightAuthProbe = run;
      return run;
    }

    async function probeAuthOrReconnect() {
      if (disposed || isSaveDataEnabled()) return;
      await checkSessionAuthLightweight({
        reconnectOnSuccess: true,
        coalesce: false,
      });
    }

    let hasConnectedOnce = false;
    let sawDisconnect =
      typeof navigator !== 'undefined' && navigator.onLine === false;

    function reconcileCachedReaderArticle(targetId: string) {
      const scope = userId;
      const generation = getClearGeneration();
      void fetchWithCsrf('/api/offline/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [targetId] }),
      })
        .then((res) => {
          if (res.status === 401) {
            markSessionExpired();
            return null;
          }
          return res.ok
            ? (res.json() as Promise<{
                articles?: Array<
                  OfflineArticle & {
                    crawl_status?: string | null;
                  }
                >;
              }>)
            : null;
        })
        .then((payload) => {
          if (
            disposed ||
            userId !== scope ||
            getClearGeneration() !== generation
          )
            return;
          const found = Array.isArray(payload?.articles)
            ? payload.articles.find((entry) => entry?.id === targetId)
            : null;
          if (!found || typeof found.content !== 'string' || !found.content) {
            return;
          }
          void cacheArticles(scope, [found]).catch(() => {});
          if (!cachedReader?.open || cachedArticle?.id !== targetId) {
            return;
          }
          const incomingCrawled = found.body_origin === 'crawled';
          const currentCrawled = cachedArticle.body_origin === 'crawled';
          const incomingLonger =
            !currentCrawled &&
            stripHtmlToText(found.content).length >
              stripHtmlToText(cachedArticle.content).length;
          if (!incomingCrawled && !incomingLonger) {
            return;
          }
          cachedArticle = {
            ...cachedArticle,
            content: found.content,
            body_origin:
              typeof found.body_origin === 'string'
                ? found.body_origin
                : cachedArticle.body_origin,
            ...(found.image_url && !cachedArticle.image_url
              ? { image_url: found.image_url }
              : {}),
          };
        })
        .catch(() => {});
    }

    function reconcileUpgradedOfflineArticle(
      detail: ArticleUpdatedEventDetail,
    ) {
      const scope = userId;
      const generation = getClearGeneration();
      if (detail.content) {
        void getCachedArticleById(scope, detail.articleId)
          .then((existing) => {
            if (
              disposed ||
              userId !== scope ||
              getClearGeneration() !== generation
            ) {
              return;
            }
            if (!existing) {
              reconcileCachedReaderArticle(detail.articleId);
              return;
            }
            const updated: OfflineArticle = {
              ...existing,
              content: detail.content,
              body_origin: detail.bodyOrigin ?? 'crawled',
              ...(detail.imageUrl && !existing.image_url
                ? { image_url: detail.imageUrl }
                : {}),
              ...(typeof detail.aiSummary === 'string'
                ? { ai_summary: detail.aiSummary }
                : {}),
            };
            void cacheArticles(scope, [updated]).catch(() => {});
          })
          .catch(() => {});
        return;
      }
      reconcileCachedReaderArticle(detail.articleId);
    }

    function connect() {
      if (disposed || eventSource || !canUseLiveUpdates()) return;
      clearReconnect();

      eventSource = new EventSource('/api/events');

      eventSource.onopen = () => {
        const isReconnect = hasConnectedOnce || sawDisconnect;
        hasConnectedOnce = true;
        sawDisconnect = false;
        reconnectAttempt = 0;
        authBlocked = false;
        if (
          liveStreamNeedsSignIn ||
          untrack(() => coordinatorNeedsSignIn || syncNeedsSignIn)
        ) {
          liveStreamNeedsSignIn = false;
          clearSessionExpired();
          void refreshOfflineStatus(userId);
        }
        if (isReconnect) {
          scheduleOfflineArticleBodyRefresh(userId);
          window.dispatchEvent(
            new CustomEvent('feed-me-maybe:sse-reconnected'),
          );
          if (cachedReader?.open && cachedArticle?.id) {
            reconcileCachedReaderArticle(cachedArticle.id);
          }
        }
      };

      eventSource.addEventListener('new_articles', (event) => {
        try {
          const payload = JSON.parse(event.data);

          if (Array.isArray(payload.articles)) {
            const ids = payload.articles.filter(
              (id: unknown): id is string =>
                typeof id === 'string' && id.length > 0 && id.length <= 128,
            );
            if (ids.length > 0) {
              void invalidate('app:reader-counts');
              window.dispatchEvent(
                new CustomEvent('feed-me-maybe:new-articles', {
                  detail: {
                    ids,
                    feedId:
                      typeof payload.feedId === 'string'
                        ? payload.feedId
                        : null,
                  },
                }),
              );
            }
          }
        } catch (err) {
          console.error('[sse] Error handling new_articles event:', err);
        }
      });

      eventSource.addEventListener('article_updated', (event) => {
        try {
          const detail = parseArticleUpdatedPayload(JSON.parse(event.data));
          if (!detail) return;

          let handledUpgradeInReader = false;
          if (
            cachedReader?.open &&
            cachedArticle?.id === detail.articleId &&
            (detail.upgraded || typeof detail.aiSummary === 'string')
          ) {
            if (detail.content || typeof detail.aiSummary === 'string') {
              const updatedCached: OfflineArticle = {
                ...cachedArticle,
                ...(detail.content
                  ? {
                      content: detail.content,
                      body_origin: detail.bodyOrigin ?? 'crawled',
                    }
                  : {}),
                ...(detail.imageUrl && !cachedArticle.image_url
                  ? { image_url: detail.imageUrl }
                  : {}),
                ...(typeof detail.aiSummary === 'string'
                  ? { ai_summary: detail.aiSummary }
                  : {}),
              };
              cachedArticle = updatedCached;
              void cacheArticles(userId, [updatedCached]).catch(() => {});
              if (detail.upgraded && detail.content) {
                handledUpgradeInReader = true;
              }
            }
            if (detail.upgraded && !detail.content) {
              reconcileCachedReaderArticle(detail.articleId);
              handledUpgradeInReader = true;
            }
          }

          window.dispatchEvent(
            new CustomEvent('feed-me-maybe:article-updated', { detail }),
          );

          if (detail.upgraded && !handledUpgradeInReader) {
            reconcileUpgradedOfflineArticle(detail);
          }
        } catch (err) {
          console.error('[sse] Error handling article_updated event:', err);
        }
      });

      eventSource.onerror = (err) => {
        console.error('[sse] EventSource error, probing auth...', err);
        sawDisconnect = true;
        closeConnection();
        void probeAuthOrReconnect();
      };
    }

    const handleShellResume = () => {
      if (disposed || document.visibilityState !== 'visible') return;
      if (navigator.onLine === false) return;
      if (isSaveDataEnabled()) {
        if (eventSource) {
          closeConnection();
        }
        void checkSessionAuthLightweight({
          reconnectOnSuccess: false,
          coalesce: true,
        });
        return;
      }
      if (isSessionBlockedByAuth()) {
        void checkSessionAuthLightweight({
          reconnectOnSuccess: true,
          coalesce: true,
        });
        return;
      }
      reconnectAttempt = 0;
      connect();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        handleShellResume();
      } else {
        closeConnection();
      }
    };
    const handleFocus = () => {
      if (document.visibilityState !== 'visible') return;
      if (isSaveDataEnabled() || isSessionBlockedByAuth() || !eventSource) {
        handleShellResume();
      }
    };
    const handleOnline = () => handleShellResume();
    const handleOffline = () => {
      sawDisconnect = true;
      cancelScheduledOfflineArticleBodyRefresh();
      closeConnection();
    };

    reconnectLiveStreamAfterAuthRecovery = () => {
      if (disposed || eventSource) return;
      if (!isSessionExpired()) {
        authBlocked = false;
      }
      reconnectAttempt = 0;
      connect();
    };

    const unsubscribeAuth = subscribeSessionAuth((expired) => {
      if (expired) {
        authBlocked = true;
        closeConnection();
      } else {
        authBlocked = false;
        reconnectAttempt = 0;
        connect();
      }
    });
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    if (document.visibilityState === 'visible' && navigator.onLine !== false) {
      if (isSaveDataEnabled()) {
        void checkSessionAuthLightweight({
          reconnectOnSuccess: false,
          coalesce: true,
        });
      } else if (isSessionBlockedByAuth()) {
        void checkSessionAuthLightweight({
          reconnectOnSuccess: true,
          coalesce: true,
        });
      } else {
        connect();
      }
    }

    return () => {
      disposed = true;
      reconnectLiveStreamAfterAuthRecovery = null;
      unsubscribeAuth();
      cancelScheduledOfflineArticleBodyRefresh();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      closeConnection();
    };
  });
</script>

{#snippet navIcon(href: string)}
  {#if href === '/'}
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <circle cx="12" cy="12" r="5" /><path
        d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"
      />
    </svg>
  {:else if href === '/search'}
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" />
    </svg>
  {:else if href === '/saved'}
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" />
    </svg>
  {:else if href === '/snoozed'}
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <circle cx="12" cy="13" r="8" />
      <path d="M12 9v4l2 2" />
      <path d="M5 3 2 6" />
      <path d="m22 6-3-3" />
    </svg>
  {:else if href === '/highlights'}
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="m9 11-6 6v3h9l3-3" />
      <path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4" />
    </svg>
  {:else if href === '/history'}
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 3" />
    </svg>
  {:else if href === '/digest'}
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="3" y="4" width="18" height="18" rx="2" ry="2" /><path
        d="M8 2v4"
      /><path d="M16 2v4" /><path d="M3 10h18" /><path d="M8 14h.01" /><path
        d="M12 14h.01"
      /><path d="M16 14h.01" /><path d="M8 18h.01" /><path d="M12 18h.01" />
    </svg>
  {:else if href === '/feeds'}
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path
        d="M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"
      /><path d="M8 7h8M8 11h8M8 15h5" />
    </svg>
  {:else if href === '/settings'}
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path
        d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.1a2 2 0 0 1-1-1.72v-.51a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"
      /><circle cx="12" cy="12" r="3" />
    </svg>
  {/if}
{/snippet}

<!-- Cinematic Background -->
<a class="skip-link" href="#main-content">Skip to content</a>

<div class="cinematic-bg" aria-hidden="true">
  <div class="cinematic-bg-orb cinematic-bg-orb-1"></div>
  <div class="cinematic-bg-orb cinematic-bg-orb-2"></div>
  <div class="cinematic-bg-orb cinematic-bg-orb-3"></div>
</div>
<div class="grain-overlay" aria-hidden="true"></div>
<div class="vignette" aria-hidden="true"></div>

{#if showAppShell}
  <div class="relative z-10 flex h-dvh flex-col">
    <div class="flex flex-1 overflow-hidden">
      <!-- Sidebar overlay (mobile) -->
      {#if sidebarOpen}
        <div
          class="fixed inset-0 z-40 bg-black/50 md:hidden"
          transition:fade={{ duration: 150 }}
          onclick={() => closeSidebar(true)}
          onkeydown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              closeSidebar(true);
            }
          }}
          role="button"
          tabindex="0"
          aria-label="Close navigation"
        ></div>
      {/if}

      <!-- Sidebar -->
      <aside
        id="app-sidebar"
        bind:this={sidebarEl}
        data-desktop-collapsed={desktopSidebarCollapsed ? 'true' : undefined}
        class={[
          [
            'glass-sidebar fixed left-0 top-0 z-50 h-dvh w-56 shrink-0 transform transition-transform duration-300 ease-out max-md:pt-[env(safe-area-inset-top)] md:static md:top-0 md:h-dvh md:translate-x-0 ',
            sidebarOpen ? '' : 'max-md:invisible',
          ].join(''),
          { 'translate-x-0': sidebarOpen, '-translate-x-full': !sidebarOpen },
        ]}
        inert={desktopSidebarCollapsed ||
          (isMobileViewport && !sidebarOpen) ||
          showQuickJump}
        role={isMobileViewport && sidebarOpen ? 'dialog' : undefined}
        aria-modal={isMobileViewport && sidebarOpen ? 'true' : undefined}
        aria-label="Application navigation"
      >
        <div
          class="flex items-center justify-between gap-2 border-b border-[var(--fmm-rule)] px-3 py-2.5"
        >
          <a
            href={withPreservedArticleSort('/', page.url, {
              defaultSort: defaultArticleSort,
            })}
            data-sveltekit-preload-data
            class="hidden min-w-0 items-center gap-2 no-underline md:inline-flex"
          >
            <BrandMark
              size={28}
              loading="lazy"
              decoding="async"
              class="shrink-0"
            />
            <span
              class="gradient-text truncate text-base font-bold tracking-tight"
            >
              Feed Me <span class="italic">Maybe</span>
            </span>
          </a>
          <button
            type="button"
            data-color-mode-toggle
            class="hidden h-8 w-8 shrink-0 items-center justify-center border border-[var(--fmm-rule)] bg-transparent text-[var(--fmm-ink-secondary)] transition-colors hover:bg-[var(--fmm-surface-hover)] hover:text-[var(--fmm-ink)] md:inline-flex"
            onclick={() => themeStore.toggleMode()}
            aria-label={themeStore.resolvedMode === 'dark'
              ? 'Switch to light mode'
              : 'Switch to dark mode'}
            title={themeStore.resolvedMode === 'dark'
              ? 'Switch to light mode'
              : 'Switch to dark mode'}
          >
            {#if themeStore.resolvedMode === 'dark'}
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="4" />
                <path
                  d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"
                />
              </svg>
            {:else}
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                aria-hidden="true"
              >
                <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
              </svg>
            {/if}
          </button>
          <button
            type="button"
            data-quick-jump-trigger
            aria-haspopup="dialog"
            title="Quick jump (⌘K)"
            class="btn preset-tonal inline-flex h-9 items-center gap-1.5 rounded-none px-3 text-xs font-medium md:hidden"
            onclick={openQuickJumpModal}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-4-4" />
            </svg>
            <span>Jump</span>
          </button>
          <button
            type="button"
            data-color-mode-toggle
            class="inline-flex h-9 w-9 shrink-0 items-center justify-center border border-[var(--fmm-rule)] bg-transparent text-[var(--fmm-ink-secondary)] transition-colors hover:bg-[var(--fmm-surface-hover)] hover:text-[var(--fmm-ink)] md:hidden"
            onclick={() => themeStore.toggleMode()}
            aria-label={themeStore.resolvedMode === 'dark'
              ? 'Switch to light mode'
              : 'Switch to dark mode'}
            title={themeStore.resolvedMode === 'dark'
              ? 'Switch to light mode'
              : 'Switch to dark mode'}
          >
            {#if themeStore.resolvedMode === 'dark'}
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="4" />
                <path
                  d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"
                />
              </svg>
            {:else}
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                aria-hidden="true"
              >
                <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
              </svg>
            {/if}
          </button>
          {#if isMobileViewport && sidebarOpen}
            <button
              type="button"
              class="btn-icon ml-auto md:hidden"
              onclick={() => closeSidebar(true)}
              aria-label="Close navigation"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
              >
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          {/if}
        </div>

        <div
          class="flex h-[calc(100%-3.5rem)] min-h-0 flex-col justify-between overflow-y-auto p-3 md:h-[calc(100%-4rem)]"
        >
          <nav
            class="flex shrink-0 flex-col gap-1"
            aria-label="Primary navigation"
          >
            {#each navItems as item (item.href)}
              <a
                href={withPreservedArticleSort(item.href, page.url, {
                  defaultSort: defaultArticleSort,
                })}
                data-sveltekit-preload-data
                class={'nav-item' +
                  (isCurrentNavItem(item.href) ? ' nav-item-active' : '')}
                aria-current={isCurrentNavItem(item.href) ? 'page' : undefined}
              >
                <span class="flex h-5 w-5 items-center justify-center">
                  {@render navIcon(item.href)}
                </span>
                <span class="min-w-0 flex-1 truncate">{item.label}</span>
              </a>
            {/each}

            {#if pinnedSearches.length > 0}
              <div class="mt-4 flex items-center justify-between px-3 pb-1">
                <div
                  class="text-[10px] font-bold uppercase tracking-widest"
                  style="color: var(--fmm-ink-muted);"
                >
                  Saved searches
                </div>
              </div>
              <div
                class="flex flex-col gap-1"
                role="group"
                aria-label="Pinned saved searches"
              >
                {#each pinnedSearches as savedSearch (savedSearch.id)}
                  {const isActive = $derived(
                    activePinnedSearchId === savedSearch.id,
                  )}
                  <a
                    href={savedSearchHref(savedSearch)}
                    data-sveltekit-preload-data
                    data-pinned-search-id={savedSearch.id}
                    aria-current={isActive ? 'page' : undefined}
                    class={'nav-item nav-item-subtle' +
                      (isActive ? ' nav-item-active' : '')}
                  >
                    <span
                      class="flex h-5 w-5 shrink-0 items-center justify-center bg-[var(--fmm-surface-hover)]"
                    >
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        width="12"
                        height="12"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        style="color: var(--fmm-ink-muted);"
                      >
                        <circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" />
                      </svg>
                    </span>
                    <span class="min-w-0 flex-1 truncate">
                      {savedSearch.name}
                    </span>
                  </a>
                {/each}
              </div>
            {/if}

            <div class="mt-4 flex items-center justify-between gap-2 px-3 pb-1">
              <div
                class="text-[10px] font-bold uppercase tracking-widest"
                style="color: var(--fmm-ink-muted);"
              >
                Sources
              </div>
              <div class="flex items-center gap-1.5">
                {#if activeShellFeeds.length > 0}
                  <button
                    type="button"
                    data-sidebar-unread-toggle
                    aria-pressed={sidebarUnreadOnly}
                    onclick={() => {
                      sidebarUnreadOnly = !sidebarUnreadOnly;
                      setSidebarUnreadOnly(sidebarUnreadOnly);
                    }}
                    class={'inline-flex min-h-7 items-center border px-2.5 text-[11px] font-semibold transition-colors max-md:min-h-9 max-md:px-3 ' +
                      (sidebarUnreadOnly
                        ? 'border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]'
                        : 'border-[var(--fmm-rule)] bg-transparent text-[var(--fmm-ink-muted)] hover:bg-[var(--fmm-surface-hover)] hover:text-[var(--fmm-ink)]')}
                  >
                    Unread
                  </button>
                {/if}
                <button
                  type="button"
                  class="nav-icon-button"
                  onclick={() => openAddFeedModal()}
                  aria-label="Add feed"
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="3"
                  >
                    <line x1="12" y1="5" x2="12" y2="19" /><line
                      x1="5"
                      y1="12"
                      x2="19"
                      y2="12"
                    />
                  </svg>
                </button>
              </div>
            </div>
            {#if activeShellFeeds.length > 0}
              {const activeCategoryParam = $derived(
                normalizeCategory(page.url.searchParams.get('category')),
              )}
              <div class="mt-1 flex flex-col gap-1" data-sidebar-sources>
                {#if sidebarFilteredSources.groups.length === 0}
                  <p class="px-3 py-2 text-xs text-[var(--fmm-ink-muted)]">
                    No unread sources
                  </p>
                {:else}
                  {#each sidebarFilteredSources.groups as group, groupIndex (group.category)}
                    {#if group.category}
                      {const isFolderOpen = $derived(
                        sidebarStateHydrated
                          ? openCategorySet.has(group.category)
                          : ssrAutoExpand.expandCategory === group.category,
                      )}
                      {const keepFolderMounted = $derived(
                        canLoadSidebarIcons &&
                          sessionOpenedCategorySet.has(group.category),
                      )}
                      {const folderPanelId = $derived(
                        `sidebar-folder-panel-${groupIndex}`,
                      )}
                      {const isCategoryStreamActive = $derived(
                        (page.url.pathname === '/' ||
                          page.url.pathname === '/digest') &&
                          activeCategoryParam === group.category,
                      )}
                      <div
                        data-sidebar-category={group.category}
                        class="nav-folder-group"
                      >
                        <div class="nav-folder-row">
                          <button
                            type="button"
                            class="nav-folder-toggle"
                            aria-expanded={isFolderOpen}
                            aria-controls={folderPanelId}
                            aria-label="Toggle {group.category} folder"
                            onclick={() => {
                              const nextOpen = !isFolderOpen;
                              openCategories = toggleSidebarCategoryOpen(
                                group.category,
                                nextOpen,
                              );
                              if (nextOpen && canLoadSidebarIcons) {
                                rememberSessionOpenedCategories([
                                  group.category,
                                ]);
                              }
                            }}
                          >
                            <svg
                              class={[
                                'nav-section-chevron',
                                { 'nav-section-chevron-open': isFolderOpen },
                              ]}
                              aria-hidden="true"
                              xmlns="http://www.w3.org/2000/svg"
                              width="14"
                              height="14"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              stroke-width="2"
                              stroke-linecap="round"
                              stroke-linejoin="round"
                            >
                              <path d="m6 9 6 6 6-6" />
                            </svg>
                          </button>
                          <a
                            class={'nav-item nav-item-subtle nav-folder-link' +
                              (isCategoryStreamActive
                                ? ' nav-item-active'
                                : '')}
                            href={buildCategoryStreamHref(
                              group.category,
                              false,
                              activeArticleSort,
                              defaultArticleSort,
                            )}
                            data-sveltekit-preload-data
                            aria-current={!isFolderOpen &&
                            isCategoryStreamActive
                              ? 'page'
                              : undefined}
                          >
                            <span class="min-w-0 flex-1 truncate">
                              {group.category}
                            </span>
                          </a>
                        </div>
                        {#if isFolderOpen || keepFolderMounted}
                          <div
                            id={folderPanelId}
                            class="nav-folder-children"
                            style:display={isFolderOpen ? undefined : 'none'}
                            hidden={!isFolderOpen ? true : undefined}
                            inert={!isFolderOpen}
                          >
                            <div
                              class="nav-folder-pills"
                              role="group"
                              aria-label="{group.category} views"
                            >
                              <a
                                class={'nav-folder-pill' +
                                  (isFolderOpen &&
                                  page.url.pathname === '/' &&
                                  activeCategoryParam === group.category
                                    ? ' nav-folder-pill-active'
                                    : '')}
                                href={buildCategoryStreamHref(
                                  group.category,
                                  false,
                                  activeArticleSort,
                                  defaultArticleSort,
                                )}
                                data-sveltekit-preload-data
                                aria-current={isFolderOpen &&
                                page.url.pathname === '/' &&
                                activeCategoryParam === group.category
                                  ? 'page'
                                  : undefined}
                              >
                                All
                              </a>
                              <a
                                class={'nav-folder-pill' +
                                  (isFolderOpen &&
                                  page.url.pathname === '/digest' &&
                                  activeCategoryParam === group.category
                                    ? ' nav-folder-pill-active'
                                    : '')}
                                href="/digest?category={encodeURIComponent(
                                  group.category,
                                )}"
                                data-sveltekit-preload-data
                                aria-current={isFolderOpen &&
                                page.url.pathname === '/digest' &&
                                activeCategoryParam === group.category
                                  ? 'page'
                                  : undefined}
                              >
                                Briefing
                              </a>
                            </div>
                            {#each group.feeds as feed (feed.id)}
                              {@render feedLink(
                                feed,
                                group.category,
                                true,
                                isFolderOpen,
                              )}
                            {/each}
                          </div>
                        {/if}
                      </div>
                    {:else}
                      {#each group.feeds as feed (feed.id)}
                        {@render feedLink(feed, '', false, true)}
                      {/each}
                    {/if}
                  {/each}
                {/if}
              </div>
              {#snippet feedLink(
                feed: (typeof shellFeeds)[number],
                category: string,
                indented: boolean,
                isVisible: boolean,
              )}
                {const showFeedIcon = $derived(
                  canLoadSidebarIcons &&
                    (!category ||
                      openCategorySet.has(category) ||
                      sessionOpenedCategorySet.has(category)),
                )}
                {const isActiveFeedRoute = $derived(
                  isVisible && page.url.pathname === `/feeds/${feed.id}`,
                )}
                <a
                  href={buildFeedStreamHref(feed.id, page.url, {
                    sidebarUnreadOnly,
                    defaultSort: defaultArticleSort,
                    defaultFeedFilter,
                    encodeId: false,
                  })}
                  aria-current={isActiveFeedRoute ? 'page' : undefined}
                  data-sveltekit-preload-data
                  class={'nav-item nav-item-subtle' +
                    (indented ? ' nav-item-indented' : '') +
                    (isActiveFeedRoute ? ' nav-item-active' : '')}
                >
                  <FeedIcon
                    src={showFeedIcon ? feed.icon_url : null}
                    variant="sidebar"
                  />
                  <span class="min-w-0 flex-1 truncate">
                    {feed.title || 'Untitled'}
                  </span>
                </a>
              {/snippet}
            {:else if effectivePausedFeeds > 0}
              <a
                href="/feeds"
                data-sveltekit-preload-data
                class="nav-item nav-item-subtle text-xs text-[var(--fmm-ink-muted)]"
              >
                <span>
                  {effectivePausedFeeds} paused {effectivePausedFeeds === 1
                    ? 'feed'
                    : 'feeds'}
                </span>
              </a>
            {/if}

            <SpinnerButton
              baseClass="nav-item mt-4 hidden w-full items-center gap-3 bg-transparent text-left md:flex"
              iconClass="flex h-5 w-5 items-center justify-center"
              spinnerClass="animate-spin text-primary-500"
              busy={syncing}
              label="Sync now"
              busyLabel="Syncing..."
              onclick={handleManualSync}
            >
              {#snippet icon()}
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path
                    d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"
                  /><path d="M3 3v5h5" /><path
                    d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"
                  /><path d="M16 16h5v5" />
                </svg>
              {/snippet}
            </SpinnerButton>
          </nav>

          <nav
            class="mt-auto flex flex-col gap-1 border-t pt-3"
            style="border-color: var(--fmm-rule);"
            aria-label="More"
          >
            <button
              type="button"
              class="nav-section-toggle"
              onclick={() => (secondaryOpen = !secondaryOpen)}
              aria-expanded={secondaryOpen}
              aria-controls="secondary-navigation"
            >
              <span class="flex items-center gap-3">
                <span
                  class="flex h-5 w-5 items-center justify-center text-[var(--fmm-ink-muted)]"
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  >
                    <circle cx="5" cy="12" r="1" /><circle
                      cx="12"
                      cy="12"
                      r="1"
                    /><circle cx="19" cy="12" r="1" />
                  </svg>
                </span>
                <span>More</span>
              </span>
              <svg
                class={[
                  'nav-section-chevron',
                  { 'nav-section-chevron-open': secondaryOpen },
                ]}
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
                <path d="m6 9 6 6 6-6" />
              </svg>
            </button>

            <div
              id="secondary-navigation"
              class="flex flex-col gap-1"
              hidden={!secondaryOpen}
            >
              <a
                href="/recovery"
                data-sveltekit-preload-data
                class={'nav-item' +
                  (page.url.pathname.startsWith('/recovery')
                    ? ' nav-item-active'
                    : '')}
                aria-current={page.url.pathname.startsWith('/recovery')
                  ? 'page'
                  : undefined}
              >
                <span class="flex h-5 w-5 items-center justify-center">
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  >
                    <path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v8h8" /><path
                      d="M12 8v4l3 2"
                    />
                  </svg>
                </span>
                <span class="min-w-0 flex-1 truncate">
                  Review hidden &amp; rejected
                </span>
              </a>
              {#each adminItems as item (item.href)}
                <a
                  href={item.href}
                  data-sveltekit-preload-data
                  class={'nav-item' +
                    (page.url.pathname.startsWith(item.href)
                      ? ' nav-item-active'
                      : '')}
                  aria-current={page.url.pathname.startsWith(item.href)
                    ? 'page'
                    : undefined}
                >
                  <span class="flex h-5 w-5 items-center justify-center">
                    {@render navIcon(item.href)}
                  </span>
                  <span>{item.label}</span>
                </a>
              {/each}

              <button
                type="button"
                class="nav-item bg-transparent text-left"
                onclick={() => openShortcutsModal()}
              >
                <span class="flex h-5 w-5 items-center justify-center">
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  >
                    <rect
                      width="18"
                      height="12"
                      x="3"
                      y="6"
                      rx="2"
                      ry="2"
                    /><path d="M7 10h.01" /><path d="M11 10h.01" /><path
                      d="M15 10h.01"
                    /><path d="M17 10h.01" /><path d="M7 14h.01" /><path
                      d="M11 14h.01"
                    /><path d="M15 14h.01" /><path d="M17 14h.01" />
                  </svg>
                </span>
                <span>Keyboard Shortcuts</span>
              </button>

              <SpinnerButton
                bind:buttonEl={logoutButtonEl}
                baseClass="nav-item bg-transparent text-left"
                iconClass="flex h-5 w-5 items-center justify-center"
                spinnerClass="animate-spin text-primary-500"
                busy={loggingOut}
                label="Log out"
                busyLabel="Logging out..."
                onclick={logout}
              >
                {#snippet icon()}
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M10 17l5-5-5-5" /><path d="M15 12H3" /><path
                      d="M21 19V5a2 2 0 0 0-2-2h-6"
                    />
                  </svg>
                {/snippet}
              </SpinnerButton>
            </div>

            <div
              bind:this={desktopSyncStatusEl}
              class={[
                'sync-status',
                { 'sync-status-attention': syncNeedsAttention },
              ]}
              aria-live="polite"
            >
              <span
                class={[
                  'sync-status-dot',
                  {
                    'sync-status-dot-offline': offlineState === 'offline',
                    'sync-status-dot-attention': offlineState === 'blocked',
                  },
                ]}
              ></span>
              <span>
                {#if offlineState === 'offline'}
                  Offline · {queuedActions > 0
                    ? `${queuedActions} queued`
                    : 'cached'}
                {:else if offlineState === 'blocked'}
                  Sync needs attention
                {:else if offlineState === 'queued'}
                  {queuedActions} action{queuedActions === 1 ? '' : 's'} queued
                {:else if offlineState === 'syncing'}
                  Syncing…
                {:else}
                  Up to date
                {/if}
              </span>
              {#if offlineState === 'blocked' && syncNeedsSignIn}
                <a
                  class="ml-2 text-xs underline underline-offset-2"
                  href={signInHref}
                >
                  Sign in
                </a>
              {:else if offlineState === 'blocked'}
                <span class="inline-flex items-center gap-2.5 pl-3.5">
                  <button
                    class="text-xs underline underline-offset-2"
                    type="button"
                    disabled={syncing || isOffline()}
                    onclick={retryOfflineActions}
                  >
                    Retry
                  </button>
                  <button
                    class="text-xs underline underline-offset-2"
                    type="button"
                    disabled={syncing || isOffline()}
                    onclick={dismissOfflineActions}
                  >
                    Dismiss
                  </button>
                </span>
              {/if}
            </div>
          </nav>
        </div>
      </aside>

      <!-- Main Content -->
      <main
        id="main-content"
        bind:this={mainContentEl}
        tabindex="-1"
        class="relative flex-1 overflow-auto md:p-8"
        aria-busy={Boolean(navigating.to)}
        inert={(isMobileViewport && sidebarOpen) || showQuickJump}
      >
        {@render children()}
      </main>
    </div>

    <AudioMiniPlayer
      inert={(isMobileViewport && sidebarOpen) || showQuickJump}
      offline={offlineState === 'offline'}
    />

    {#if offlineState !== 'online'}
      <div
        bind:this={mobileSyncStatusEl}
        class="mobile-status-strip bg-[var(--fmm-surface)] px-3 py-1 text-center text-xs text-[var(--fmm-ink-secondary)] md:hidden {isArticleView
          ? 'bottom-[calc(var(--fmm-reader-bar-height)+1px+env(safe-area-inset-bottom))]'
          : 'bottom-[calc(var(--fmm-mobile-nav-height)+env(safe-area-inset-bottom))]'}"
        role="status"
        inert={(isMobileViewport && sidebarOpen) || showQuickJump}
      >
        {#if offlineState === 'blocked'}
          <span>Sync needs attention</span>
          {#if syncNeedsSignIn}
            <a
              class="px-1.5 py-1 underline underline-offset-2"
              href={signInHref}
            >
              Sign in
            </a>
          {:else}
            <button
              class="px-1.5 py-1 underline underline-offset-2"
              type="button"
              disabled={syncing || isOffline()}
              onclick={retryOfflineActions}
            >
              Retry
            </button>
            <button
              class="px-1.5 py-1 underline underline-offset-2"
              type="button"
              disabled={syncing || isOffline()}
              onclick={dismissOfflineActions}
            >
              Dismiss
            </button>
          {/if}
        {:else if offlineState === 'syncing'}
          <span>Syncing…</span>
        {:else}
          <span>
            {offlineState === 'offline' ? 'Offline' : 'Online'}{queuedActions >
            0
              ? ` · ${queuedActions} queued`
              : ''}
          </span>
        {/if}
      </div>
    {/if}

    {#if !isArticleView}
      <nav
        class="mobile-core-nav md:hidden"
        aria-label="Mobile primary navigation"
        inert={(isMobileViewport && sidebarOpen) || showQuickJump}
      >
        {#each mobileCoreItems as item (item.href)}
          <a
            href={withPreservedArticleSort(item.href, page.url, {
              defaultSort: defaultArticleSort,
            })}
            data-sveltekit-preload-data
            class={'mobile-core-nav-link' +
              (isCurrentNavItem(item.href, {
                ignorePinnedSearch: true,
                allowCategoryScope: true,
              })
                ? ' mobile-core-nav-link-active'
                : '')}
            aria-current={isCurrentNavItem(item.href, {
              ignorePinnedSearch: true,
              allowCategoryScope: true,
            })
              ? 'page'
              : undefined}
          >
            <span class="mobile-core-nav-icon">
              {@render navIcon(item.href)}
            </span>
            <span>{item.label}</span>
          </a>
        {/each}
        <button
          class={'mobile-core-nav-link' +
            (sidebarOpen ? ' mobile-core-nav-link-active' : '')}
          onclick={openMore}
          bind:this={mobileMoreButtonEl}
          aria-expanded={sidebarOpen}
          aria-controls="app-sidebar"
          type="button"
        >
          <span class="mobile-core-nav-icon">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <circle cx="5" cy="12" r="1" /><circle
                cx="12"
                cy="12"
                r="1"
              /><circle cx="19" cy="12" r="1" />
            </svg>
          </span>
          <span>More</span>
        </button>
      </nav>
    {/if}

    {#if navigating.to?.url?.pathname?.startsWith('/articles/')}
      <div
        class="fixed inset-0 z-[60] flex flex-col items-center justify-center gap-4 bg-[var(--fmm-canvas)]/90"
        transition:fade={{ duration: 160 }}
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        <div
          class="h-8 w-8 animate-spin rounded-full border-4 border-[var(--fmm-accent)] border-t-transparent"
        ></div>
        <p class="text-sm font-medium text-[var(--fmm-ink)]">
          {navigating.to?.url?.searchParams?.get('mode') === 'archive'
            ? 'Loading from Archive...'
            : 'Loading article...'}
        </p>
        {#if navigating.to?.url?.searchParams?.get('mode') === 'archive'}
          <p class="max-w-xs text-center text-xs text-[var(--fmm-ink-muted)]">
            This may take a few moments as we retrieve the archived version.
          </p>
        {:else}
          <p class="max-w-xs text-center text-xs text-[var(--fmm-ink-muted)]">
            We’re opening the article in the reader.
          </p>
        {/if}
      </div>
    {/if}

    <dialog
      bind:this={cachedReader}
      aria-labelledby="offline-article-title"
      class="fixed inset-0 m-auto max-h-[90dvh] w-[min(45rem,calc(100%-2rem))] overflow-auto border border-[var(--fmm-rule-strong)] bg-[var(--fmm-surface)] px-5 py-0 text-[var(--fmm-ink)] backdrop:bg-black/60 md:px-8"
      onclick={handleCachedReaderClick}
      oncancel={(event) => {
        if (cachedPreviewImage) {
          event.preventDefault();
          closeCachedImagePreview(true);
        }
      }}
      onkeydown={handleCachedReaderKeydown}
      onclose={() => {
        const originToRestore = cachedReaderOrigin;
        flushCachedReaderProgress();
        clearCachedProgrammaticScroll();
        stopCachedSpeech({ restoreFocus: false });
        closeCachedImagePreview(false);
        cachedHeroBroken = false;
        cachedOutlineOpen = false;
        cachedOutlineHeadings = [];
        cachedHeadingElements = [];
        lastQueuedCachedCheckpointSignature = '';
        cachedAutoMarkedReadForId = null;
        if (cachedReader) {
          cachedRestoringScroll = true;
          try {
            cachedReader.scrollTop = 0;
          } finally {
            cachedRestoringScroll = false;
          }
        }
        cachedArticle = null;
        cachedReaderOrigin = null;
        cachedReaderOpener = null;
        if (originToRestore && isActiveArticleReaderPage(page)) {
          void goto(originToRestore, { replace: true }).catch(() => undefined);
        }
      }}
    >
      <form
        method="dialog"
        inert={Boolean(cachedPreviewImage)}
        class="sticky top-0 z-20 mb-4 flex items-center justify-between gap-3 border-b border-[var(--fmm-rule)] bg-[var(--fmm-surface)] pt-4 pb-2 md:pt-6"
      >
        <span
          class="text-xs font-bold uppercase tracking-widest text-[var(--fmm-ink-muted)]"
        >
          Offline article
        </span>
        <div class="flex items-center gap-2">
          {#if cachedQueueNeighbors.previous || cachedQueueNeighbors.next}
            {const cachedQueuePrevDisabled = $derived(
              !cachedQueueNeighbors.previous || cachedActionPending,
            )}
            {const cachedQueueNextDisabled = $derived(
              !cachedQueueNeighbors.next || cachedActionPending,
            )}
            <button
              bind:this={cachedQueuePrevBtnEl}
              type="button"
              class="btn preset-tonal min-h-11 px-3"
              aria-disabled={cachedQueuePrevDisabled}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, cachedQueuePrevDisabled)) {
                  return;
                }
                void openCachedQueueNeighbor(cachedQueueNeighbors.previous);
              }}
              onkeydown={(event) => {
                guardAriaDisabledKeydown(event, cachedQueuePrevDisabled);
              }}
            >
              Previous
            </button>
            <button
              bind:this={cachedQueueNextBtnEl}
              type="button"
              class="btn preset-tonal min-h-11 px-3"
              aria-disabled={cachedQueueNextDisabled}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, cachedQueueNextDisabled)) {
                  return;
                }
                void openCachedQueueNeighbor(cachedQueueNeighbors.next);
              }}
              onkeydown={(event) => {
                guardAriaDisabledKeydown(event, cachedQueueNextDisabled);
              }}
            >
              Next
            </button>
          {/if}
          <button
            bind:this={cachedReaderCloseBtnEl}
            type="submit"
            class="btn preset-filled-surface-200-800 min-h-11 px-3"
          >
            Close
          </button>
        </div>
      </form>
      {#if cachedArticle}
        {const offlineBody = $derived(
          cachedArticle.content?.trim() || cachedArticle.summary?.trim() || '',
        )}
        {const cachedArticleNote = $derived(
          typeof cachedArticle.note === 'string'
            ? cachedArticle.note.trim()
            : '',
        )}
        {const cachedHeroBaseUrl = $derived(
          cachedArticleSourceHref || cachedArticle.url || '',
        )}
        {const cachedHeroSrc = $derived(
          !cachedHeroBroken && cachedArticle.image_url
            ? normalizeArticleImageUrl(
                cachedArticle.image_url,
                cachedHeroBaseUrl,
              )
            : null,
        )}
        {const showCachedHero = $derived(
          shouldShowArticleHero({
            articleUrl: cachedHeroBaseUrl,
            heroUrl: cachedHeroSrc,
            content: offlineBody || null,
          }),
        )}
        {const offlineByline = $derived(
          [cachedArticle.feed_title, cachedArticle.author]
            .map((part) => part?.trim())
            .filter(Boolean)
            .join(' · '),
        )}
        {const cachedEnclosure = $derived(
          resolveReaderEnclosure(cachedArticle),
        )}
        {const cachedEnclosureSize = $derived(
          formatEnclosureSize(cachedEnclosure?.length),
        )}
        {const isCachedArticleHidden = $derived(
          Boolean(
            (cachedArticle.hidden &&
              cachedArticle.hide_reason !== 'hide_on_open' &&
              !cachedArticle.hide_on_open) ||
            cachedArticle.rejected ||
            cachedArticle.thumbs_down,
          ),
        )}
        <div inert={Boolean(cachedPreviewImage)}>
          {#if showCachedHero && cachedHeroSrc}
            {#if !cachedReaderTypography.hideImages || cachedHeroRevealed}
              <div class="mb-4 overflow-hidden rounded-none">
                <img
                  bind:this={cachedHeroEl}
                  src={cachedHeroSrc}
                  alt={`Illustration for ${cachedArticle.title}`}
                  class="max-h-72 w-full object-cover"
                  tabindex="-1"
                  decoding="async"
                  onerror={() => {
                    cachedHeroBroken = true;
                  }}
                />
              </div>
            {:else}
              <button
                type="button"
                class="article-image-placeholder mb-4"
                data-reader-image-placeholder="true"
                data-reader-hero-placeholder="true"
                data-tts-ignore=""
                onclick={() => {
                  cachedHeroRevealed = true;
                  void tick().then(() => {
                    cachedHeroEl?.focus({ preventScroll: true });
                  });
                }}
              >
                <span class="article-image-placeholder-label">Show image</span>
                <span class="article-image-placeholder-caption">
                  {`Illustration for ${cachedArticle.title}`}
                </span>
              </button>
            {/if}
          {/if}
          <h1
            id="offline-article-title"
            bind:this={cachedArticleTitleEl}
            class="{offlineByline ? 'mb-2' : 'mb-4'} text-2xl font-semibold"
          >
            {cachedArticle.title}
          </h1>
          {#if offlineByline}
            <p class="mb-4 text-sm text-[var(--fmm-ink-muted)]">
              {offlineByline}
            </p>
          {/if}
          {#if cachedEnclosure}
            <section
              id="offline-enclosure-notice"
              data-tts-ignore
              aria-label={cachedEnclosure.kind === 'video'
                ? 'Attached video'
                : 'Attached audio'}
              class="mb-4 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-3 text-sm text-[var(--fmm-ink-secondary)]"
            >
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span
                  class="text-xs font-medium tracking-wide text-[var(--fmm-ink-secondary)] uppercase"
                >
                  {cachedEnclosure.kind === 'video'
                    ? 'Attached video'
                    : 'Attached audio'}{cachedEnclosureSize
                    ? ` (${cachedEnclosureSize})`
                    : ''}
                </span>
                <a
                  href={cachedEnclosure.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  download
                  class="text-xs font-medium text-[var(--fmm-accent-fg)] underline"
                >
                  Download when online
                </a>
              </div>
              <p
                class="mt-1.5 text-xs leading-snug text-[var(--fmm-ink-muted)]"
              >
                Streaming {cachedEnclosure.kind} requires a connection — media files
                are not cached offline.
              </p>
            </section>
          {/if}
          {#if cachedArticleNote}
            <section
              data-offline-article-note="true"
              data-tts-ignore
              aria-label="Article note"
              class="mb-4 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-3 text-sm text-[var(--fmm-ink-secondary)]"
            >
              <div
                class="text-xs font-medium tracking-wide text-[var(--fmm-ink-secondary)] uppercase"
              >
                Article note
              </div>
              <p
                class="mt-1.5 text-sm leading-relaxed whitespace-pre-wrap break-words text-[var(--fmm-ink)]"
              >
                {cachedArticleNote}
              </p>
            </section>
          {/if}
          {#if offlineBody}
            {const cachedSpeechPrevDisabled = $derived(
              cachedSpeechBlockIndex <= 0,
            )}
            {const cachedSpeechNextDisabled = $derived(
              cachedSpeechBlockIndex >= cachedSpeechBlocks.length - 1,
            )}
            {const cachedSpeechSlowerDisabled = $derived(
              cachedSpeechRate <= MIN_SPEECH_RATE,
            )}
            {const cachedSpeechFasterDisabled = $derived(
              cachedSpeechRate >= MAX_SPEECH_RATE,
            )}
            <div
              bind:this={cachedSpeechControlsEl}
              class="mb-4 flex flex-col gap-2 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-3"
              role="group"
              aria-label="Read aloud controls"
            >
              <div class="flex flex-wrap items-center gap-1.5">
                <button
                  bind:this={cachedSpeechToggleBtnEl}
                  type="button"
                  class="btn preset-tonal min-h-11 px-3 text-xs"
                  aria-label={cachedSpeechState === 'idle'
                    ? 'Listen to offline article'
                    : cachedSpeechState === 'speaking'
                      ? 'Pause reading aloud'
                      : 'Resume reading aloud'}
                  title={cachedSpeechState === 'idle'
                    ? 'Listen to article (p)'
                    : cachedSpeechState === 'speaking'
                      ? 'Pause reading aloud (p)'
                      : 'Resume reading aloud (p)'}
                  onclick={toggleCachedSpeech}
                >
                  {cachedSpeechState === 'idle'
                    ? 'Listen'
                    : cachedSpeechState === 'speaking'
                      ? 'Pause'
                      : 'Resume'}
                </button>
                {#if cachedSpeechState !== 'idle'}
                  <button
                    type="button"
                    class="btn preset-tonal min-h-11 px-3 text-xs"
                    aria-label="Stop reading aloud"
                    title="Stop reading aloud (Shift+P)"
                    onclick={() => stopCachedSpeech()}
                  >
                    Stop
                  </button>
                  <button
                    type="button"
                    class="btn preset-tonal min-h-11 px-3 text-xs"
                    aria-disabled={cachedSpeechPrevDisabled}
                    aria-label="Previous spoken block"
                    title="Previous spoken block (←)"
                    onclick={(event) => {
                      if (
                        guardAriaDisabledClick(event, cachedSpeechPrevDisabled)
                      ) {
                        return;
                      }
                      skipCachedSpeechBlock(-1);
                    }}
                    onkeydown={(event) => {
                      guardAriaDisabledKeydown(event, cachedSpeechPrevDisabled);
                    }}
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    class="btn preset-tonal min-h-11 px-3 text-xs"
                    aria-disabled={cachedSpeechNextDisabled}
                    aria-label="Next spoken block"
                    title="Next spoken block (→)"
                    onclick={(event) => {
                      if (
                        guardAriaDisabledClick(event, cachedSpeechNextDisabled)
                      ) {
                        return;
                      }
                      skipCachedSpeechBlock(1);
                    }}
                    onkeydown={(event) => {
                      guardAriaDisabledKeydown(event, cachedSpeechNextDisabled);
                    }}
                  >
                    Next
                  </button>
                {/if}
                <button
                  type="button"
                  class="btn preset-tonal min-h-11 px-3 text-xs"
                  aria-disabled={cachedSpeechSlowerDisabled}
                  aria-label="Slower speech speed"
                  title="Decrease speech speed (,)"
                  onclick={(event) => {
                    if (
                      guardAriaDisabledClick(event, cachedSpeechSlowerDisabled)
                    ) {
                      return;
                    }
                    adjustCachedSpeechRate(-SPEECH_RATE_STEP);
                  }}
                  onkeydown={(event) => {
                    guardAriaDisabledKeydown(event, cachedSpeechSlowerDisabled);
                  }}
                >
                  Slower
                </button>
                <span
                  class="inline-flex min-h-11 min-w-14 items-center justify-center rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-2.5 text-xs font-semibold tabular-nums text-[var(--fmm-accent-fg)]"
                  role="status"
                  aria-live="polite"
                >
                  {#if cachedSpeechLoading}
                    Loading…
                  {:else}
                    {cachedFormattedSpeechRate}
                  {/if}
                </span>
                <button
                  type="button"
                  class="btn preset-tonal min-h-11 px-3 text-xs"
                  aria-disabled={cachedSpeechFasterDisabled}
                  aria-label="Faster speech speed"
                  title="Increase speech speed (.)"
                  onclick={(event) => {
                    if (
                      guardAriaDisabledClick(event, cachedSpeechFasterDisabled)
                    ) {
                      return;
                    }
                    adjustCachedSpeechRate(SPEECH_RATE_STEP);
                  }}
                  onkeydown={(event) => {
                    guardAriaDisabledKeydown(event, cachedSpeechFasterDisabled);
                  }}
                >
                  Faster
                </button>
              </div>
              <div class="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto]">
                {#if cachedSpeechEngine === 'device'}
                  <label
                    class="flex items-center gap-2 text-xs text-[var(--fmm-ink-muted)]"
                  >
                    <span class="shrink-0 font-medium">Voice</span>
                    <select
                      data-cached-reader-speech-voice
                      class="select glass-input min-h-11 flex-1 text-xs"
                      {@attach fromAction(syncSelectElementValue, () => ({
                        value: cachedSelectedVoiceValue,
                        count: cachedSpeechVoices.length,
                      }))}
                      onchange={handleCachedVoiceChange}
                    >
                      <option
                        value=""
                        selected={cachedSelectedVoiceValue === ''}
                      >
                        Automatic (article language)
                      </option>
                      {#if cachedPreferredVoiceURI && cachedSpeechVoices.length === 0}
                        <option
                          value={cachedPreferredVoiceURI}
                          selected={cachedSelectedVoiceValue ===
                            cachedPreferredVoiceURI}
                        >
                          Saved voice ({cachedPreferredVoiceURI})
                        </option>
                      {/if}
                      {#each cachedGroupedSpeechVoices as group (group.lang)}
                        <optgroup label={group.label}>
                          {#each group.voices as voice (voice.voiceURI || `${voice.name}-${voice.lang}`)}
                            {const voiceOptionValue = $derived(
                              voice.voiceURI || voice.name,
                            )}
                            <option
                              value={voiceOptionValue}
                              selected={cachedSelectedVoiceValue ===
                                voiceOptionValue}
                            >
                              {voice.name}{voice.default ? ' · Default' : ''}
                            </option>
                          {/each}
                        </optgroup>
                      {/each}
                    </select>
                  </label>
                {:else}
                  <p
                    data-cached-reader-speech-voice-label
                    class="flex min-h-11 items-center gap-2 text-xs text-[var(--fmm-ink-muted)]"
                  >
                    <span class="shrink-0 font-medium">Voice</span>
                    <span>{cachedEnhancedVoiceLabel}</span>
                  </p>
                {/if}
                <ToggleButton
                  data-cached-reader-speech-auto-advance
                  pressed={cachedSpeechAutoAdvance}
                  label="Auto-advance"
                  accessibleLabel="Auto-advance to next article"
                  title="Automatically continue reading the next cached article"
                  class="btn preset-tonal min-h-11 px-3 text-xs"
                  pressedClass="!border-[var(--fmm-accent-border)] !bg-[var(--fmm-surface-active)] !text-[var(--fmm-accent-fg)]"
                  onclick={toggleCachedSpeechAutoAdvance}
                />
              </div>
            </div>

            {#if hasCachedOutline}
              <nav
                aria-label="Table of contents"
                class="mb-4 border"
                style="overflow-anchor: none; background: var(--fmm-surface); border-color: var(--fmm-rule); border-radius: 0;"
              >
                <button
                  type="button"
                  class="flex min-h-11 w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-xs font-semibold tracking-wide text-[var(--fmm-ink-secondary)] transition-colors hover:bg-[var(--fmm-surface-hover)]"
                  aria-expanded={cachedOutlineOpen}
                  aria-controls="cached-reader-outline-list"
                  onclick={() => {
                    cachedOutlineOpen = !cachedOutlineOpen;
                  }}
                >
                  <span class="flex items-center gap-2">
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
                      style="color: var(--color-primary-400);"
                    >
                      <line x1="8" y1="6" x2="21" y2="6" />
                      <line x1="8" y1="12" x2="21" y2="12" />
                      <line x1="8" y1="18" x2="21" y2="18" />
                      <line x1="3" y1="6" x2="3.01" y2="6" />
                      <line x1="3" y1="12" x2="3.01" y2="12" />
                      <line x1="3" y1="18" x2="3.01" y2="18" />
                    </svg>
                    <span>Table of contents</span>
                    <span
                      class="rounded-none bg-[var(--fmm-surface-hover)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--fmm-ink-muted)]"
                    >
                      {cachedOutlineHeadings.length}
                    </span>
                  </span>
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
                    class="transition-transform duration-150 {cachedOutlineOpen
                      ? 'rotate-180'
                      : ''}"
                  >
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </button>
                {#if cachedOutlineOpen}
                  <ol
                    id="cached-reader-outline-list"
                    class="max-h-60 overflow-y-auto border-t border-[var(--fmm-rule)] px-2 py-2 text-sm"
                  >
                    {#each cachedOutlineHeadings as heading (heading.id)}
                      {const depth = $derived(
                        Math.max(0, heading.level - minCachedOutlineLevel),
                      )}
                      <li>
                        <a
                          href={`#${heading.id}`}
                          onclick={(event) =>
                            handleCachedOutlineLinkClick(event, heading.id)}
                          class="block truncate rounded-none border-l-2 border-transparent py-1.5 pr-2.5 text-[13px] leading-snug text-[var(--fmm-ink-secondary)] no-underline transition-colors hover:bg-[var(--fmm-surface-hover)]"
                          style="padding-left: {(0.625 + depth * 0.875).toFixed(
                            3,
                          )}rem;"
                        >
                          {heading.text}
                        </a>
                      </li>
                    {/each}
                  </ol>
                {/if}
              </nav>
            {/if}

            {#if cachedSpeechState !== 'idle' && cachedSpeechDescription}
              <span id={CACHED_READER_SPEECH_DESCRIPTION_ID} class="sr-only">
                {cachedSpeechDescription}
              </span>
            {/if}
            <div
              bind:this={cachedArticleBodyEl}
              class="prose-glass overflow-x-auto"
              data-reader-surface-theme={cachedReaderTypography.surfaceTheme}
              data-hide-images={cachedReaderTypography.hideImages
                ? 'true'
                : undefined}
              style="--reader-font-scale: {cachedReaderTypographyVars[
                '--reader-font-scale'
              ]}; --reader-font-family: {cachedReaderTypographyVars[
                '--reader-font-family'
              ]}; --reader-line-height: {cachedReaderTypographyVars[
                '--reader-line-height'
              ]};"
            >
              <!-- eslint-disable-next-line svelte/no-at-html-tags -->
              {@html cachedRenderedBody}
            </div>
          {:else if !cachedEnclosure}
            <p>This article’s text is unavailable offline.</p>
          {/if}
          <div
            class="sticky bottom-0 z-20 mt-4 flex flex-col gap-2.5 border-t border-[var(--fmm-rule)] bg-[var(--fmm-surface)] pt-3 pb-5 md:pb-6"
          >
            {#if toasts.length > 0}
              <div
                class="app-toasts flex max-h-[30dvh] w-full flex-col gap-2 overflow-y-auto"
                aria-live="polite"
                aria-atomic="false"
              >
                {#each toasts as toast (toast.id)}
                  {@render toastCard(toast)}
                {/each}
              </div>
            {/if}
            <div
              class="flex flex-wrap gap-2"
              role="group"
              aria-label="Offline article actions"
            >
              <SpinnerButton
                baseClass="btn preset-tonal inline-flex min-h-11 items-center justify-center gap-2 px-3"
                busy={cachedActionPending}
                ariaDisabled={cachedActionPending}
                label={cachedArticle.read ? 'Mark unread' : 'Mark read'}
                onclick={() =>
                  void updateCachedArticle(
                    cachedArticle?.read ? 'unread' : 'read',
                  )}
              />
              <SpinnerButton
                baseClass="btn preset-tonal inline-flex min-h-11 items-center justify-center gap-2 px-3"
                busy={cachedActionPending}
                ariaDisabled={cachedActionPending}
                label={cachedArticle.saved ? 'Unsave' : 'Save'}
                onclick={() =>
                  void updateCachedArticle(
                    cachedArticle?.saved ? 'unsave' : 'save',
                  )}
              />
              <SpinnerButton
                baseClass="btn preset-tonal inline-flex min-h-11 items-center justify-center gap-2 px-3"
                busy={cachedActionPending}
                ariaDisabled={cachedActionPending}
                label={isCachedArticleHidden ? 'Restore' : 'Hide'}
                onclick={() =>
                  void updateCachedArticle(
                    isCachedArticleHidden ? 'restore' : 'hide',
                  )}
              />
              {#if cachedArticleSourceHref}
                <a
                  href={cachedArticleSourceHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="btn preset-tonal inline-flex min-h-11 items-center gap-1.5 px-3 no-underline"
                >
                  <span>Open source</span>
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
                    <path d="M15 3h6v6" />
                    <path d="M10 14 21 3" />
                    <path
                      d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"
                    />
                  </svg>
                </a>
              {/if}
            </div>
          </div>
        </div>
      {/if}

      {#if cachedPreviewImage}
        <div
          bind:this={cachedPreviewEl}
          role="dialog"
          tabindex="-1"
          aria-modal="true"
          aria-label="Article image viewer"
          class="fixed inset-0 z-50 flex flex-col justify-between bg-black/95"
          onkeydown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              closeCachedImagePreview(true);
            }
          }}
          onclick={(event) => {
            event.stopPropagation();
            const target =
              event.target instanceof Element ? event.target : null;
            if (
              target &&
              !target.closest('img, button, a, [data-cached-preview-footer]')
            ) {
              closeCachedImagePreview(true);
            }
          }}
        >
          <div class="flex items-center justify-end px-4 pt-4 pb-2">
            <button
              type="button"
              bind:this={cachedPreviewCloseBtn}
              class="action-btn h-10 w-10 rounded-none !border-white/25 !bg-white/15 !p-0 !text-white hover:!bg-white/25"
              aria-label="Close image viewer"
              onclick={() => closeCachedImagePreview(true)}
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.25"
                aria-hidden="true"
              >
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>
          <div
            class="flex min-h-0 flex-1 items-center justify-center px-4 pb-4"
          >
            <img
              src={cachedPreviewUseFallback && cachedPreviewImage.fallbackSrc
                ? cachedPreviewImage.fallbackSrc
                : cachedPreviewImage.src}
              alt={cachedPreviewImage.alt}
              title={cachedPreviewImage.title || undefined}
              class="max-h-full max-w-full select-none object-contain"
              draggable="false"
              decoding="async"
              onerror={handleCachedPreviewImageError}
            />
          </div>
          {#if cachedPreviewImage.caption || cachedPreviewImage.linkHref}
            <div
              data-cached-preview-footer
              class="border-t border-white/15 bg-black/65 px-4 py-3"
            >
              <div
                class="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-3"
              >
                {#if cachedPreviewImage.caption}
                  <p
                    class="max-h-24 min-w-0 flex-1 overflow-y-auto text-sm leading-relaxed text-white/85"
                  >
                    {cachedPreviewImage.caption}
                  </p>
                {/if}
                {#if cachedPreviewImage.linkHref}
                  <a
                    href={cachedPreviewImage.linkHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    class="action-btn ml-auto shrink-0 rounded-none !border-white/25 !bg-white/15 px-3.5 !text-white no-underline hover:!bg-white/25"
                  >
                    <span>Open link</span>
                  </a>
                {/if}
              </div>
            </div>
          {/if}
        </div>
      {/if}
    </dialog>

    {#if !cachedArticle}
      <!-- Toast container -->
      <div
        class="app-toasts fixed right-5 z-50 flex max-h-[50dvh] max-w-[min(24rem,calc(100vw-2rem))] flex-col gap-2.5 overflow-y-auto {isArticleView
          ? offlineState !== 'online'
            ? 'app-toasts-reader bottom-[calc(var(--fmm-reader-toast-bottom)+var(--fmm-mobile-status-height))] md:bottom-[var(--fmm-reader-toast-bottom)]'
            : 'app-toasts-reader bottom-[var(--fmm-reader-toast-bottom)]'
          : offlineState !== 'online'
            ? 'bottom-[calc(var(--fmm-mobile-nav-height)+var(--fmm-mobile-status-height)+1.25rem+env(safe-area-inset-bottom))] md:bottom-5'
            : 'bottom-[calc(var(--fmm-mobile-nav-height)+1.25rem+env(safe-area-inset-bottom))] md:bottom-5'}"
        aria-live="polite"
        aria-atomic="false"
      >
        {#each toasts as toast (toast.id)}
          {@render toastCard(toast)}
        {/each}
      </div>
    {/if}

    {#if showAddFeedModal}
      <div
        class="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4"
        inert={!showAddFeedModal || addFeedBlogrollPreviewOpen}
        transition:fade={{ duration: 160 }}
        onclick={(event) => {
          if (event.target === event.currentTarget && !addFeedModalBusy) {
            showAddFeedModal = false;
          }
        }}
        role="presentation"
      >
        <div
          bind:this={addFeedDialogEl}
          class="glass-card max-h-[90dvh] w-full max-w-md overflow-y-auto border-[var(--fmm-rule-strong)] p-6"
          transition:fly={{ y: 12, duration: 220 }}
          role="dialog"
          aria-modal={showAddFeedModal && !addFeedBlogrollPreviewOpen
            ? 'true'
            : undefined}
          aria-labelledby="add-feed-title"
          aria-busy={addFeedModalBusy}
          tabindex="-1"
        >
          <ModalHeader
            id="add-feed-title"
            title="Add New Feed"
            closeDisabled={addFeedModalBusy}
            onClose={() => {
              if (!addFeedModalBusy) showAddFeedModal = false;
            }}
          />

          <FeedSubscriptionForm
            idPrefix="modal-feed"
            categories={modalCategories}
            proxyAvailable={Boolean(data.proxyAvailable)}
            compact={true}
            submitLabel="Add Feed"
            submittingLabel="Adding..."
            allowAddAnother={true}
            initialPreviewUrl={addFeedInitialUrl}
            autoPreview={addFeedAutoPreview}
            userScope={userId}
            disabled={addFeedBlogrollBusy || addFeedBlogrollOpmlPreviewBusy}
            onBusyChange={(busy) => {
              addFeedBusy = busy;
            }}
            onBlogrollPreviewOpenChange={(open) => {
              addFeedBlogrollPreviewOpen = open;
            }}
            onInspectBlogroll={handleInspectAddFeedBlogroll}
            onCancel={() => {
              if (!addFeedModalBusy) showAddFeedModal = false;
            }}
            onSuccess={handleFeedSubscribed}
          />
        </div>
      </div>
    {/if}

    <OpmlImportPreviewModal
      open={showAddFeedModal && addFeedBlogrollOpmlPreview !== null}
      preview={addFeedBlogrollOpmlPreview?.preview ?? null}
      busy={addFeedBlogrollOpmlPreviewBusy}
      sourceLabel={addFeedBlogrollOpmlPreview?.sourceLabel ?? ''}
      onConfirm={async (selectedFeedUrls) => {
        await addFeedBlogrollOpmlPreview?.confirm(selectedFeedUrls);
      }}
      onCancel={() => {
        addFeedBlogrollOpmlPreview?.cancel();
      }}
    />

    {#if !isArticleView}
      <PWABanner
        inert={(isMobileViewport && sidebarOpen) || showQuickJump}
        fallbackFocusTarget={mainContentEl}
        offline={offlineState !== 'online'}
        suppressed={toasts.length > 0}
      />
    {/if}
    <QuickJumpModal
      bind:open={showQuickJump}
      feeds={shellFeeds}
      feedCategories={modalCategories}
      savedSearches={shellSavedSearches}
      commands={quickJumpCommands}
      currentUrl={page.url}
      {sidebarUnreadOnly}
      defaultSort={defaultArticleSort}
      {defaultFeedFilter}
      offline={isOffline()}
      onSelect={() => {
        if (isMobileViewport && sidebarOpen) closeSidebar(false);
      }}
      onCommand={handleQuickJumpCommand}
      previouslyFocused={quickJumpPreviouslyFocused}
      mobileMoreButtonEl={isMobileViewport ? mobileMoreButtonEl : null}
      {mainContentEl}
      suppressRestoreFocus={suppressQuickJumpCleanupFocus}
      onNavigate={() => {
        pendingQuickJumpFocus = true;
      }}
    />
    <KeyboardShortcuts
      bind:open={showShortcuts}
      reader={isArticleView}
      readerMode={activeReaderMode}
      previouslyFocused={shortcutsPreviouslyFocused}
      fallbackFocus={() => mainContentEl}
    />
  </div>
{:else}
  <main id="main-content" tabindex="-1" class="relative z-10 min-h-dvh">
    {#if isLoginRoute || !isSignedOutPendingLogin}
      {@render children()}
    {:else}
      <div
        class="flex min-h-dvh flex-col items-center justify-center gap-3 p-6 text-center text-[var(--fmm-ink-secondary)]"
      >
        <p class="text-sm font-medium">You have been signed out.</p>
        <a
          href="/login"
          class="btn preset-filled-primary-500 text-sm font-medium no-underline"
        >
          Continue to sign in
        </a>
      </div>
    {/if}
  </main>
  {#if toasts.length > 0}
    <div
      class="app-toasts fixed right-5 bottom-5 z-50 flex max-h-[50dvh] max-w-[min(24rem,calc(100vw-2rem))] flex-col gap-2.5 overflow-y-auto"
      aria-live="polite"
      aria-atomic="false"
    >
      {#each toasts as toast (toast.id)}
        {@render toastCard(toast)}
      {/each}
    </div>
  {/if}
{/if}

{#snippet toastCard(toast: (typeof toasts)[number])}
  <div
    in:fly={{ y: 12, duration: 280, delay: 60 }}
    out:fade={{ duration: 120 }}
    class={[
      'toast-glass flex items-center gap-2 rounded-none px-3 py-2 text-sm font-medium text-white shadow-xl transition-all duration-300',
      {
        'toast-success': toast.type === 'success',
        'toast-error': toast.type === 'error',
        'toast-info': toast.type === 'info',
        'toast-warning': toast.type === 'warning',
      },
    ]}
    role={toast.type === 'error' ? 'alert' : 'status'}
    onmouseenter={() => pauseToast(toast.id, 'hover')}
    onmouseleave={() => resumeToast(toast.id, 'hover')}
    onfocusin={() => pauseToast(toast.id, 'focus')}
    onfocusout={(event) => {
      const nextTarget = event.relatedTarget as Node | null;
      if (!nextTarget || !event.currentTarget.contains(nextTarget)) {
        resumeToast(toast.id, 'focus');
      }
    }}
  >
    <span class="min-w-0 flex-1">{toast.message}</span>
    {#if toast.action}
      <button
        type="button"
        class="shrink-0 underline decoration-primary-300 underline-offset-2 hover:text-primary-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-300"
        onclick={async (event) => {
          const button = event.currentTarget;
          if (toast.id === updateToastId) {
            const applied = pendingUpdateApply?.() ?? false;
            if (!applied) {
              return;
            }
            if (document.activeElement === button) {
              focusMainContent();
            }
            updateToastId = null;
            removeToast(toast.id);
            return;
          }
          await toast.action?.run();
          if (document.activeElement === button) {
            focusMainContent();
          }
          removeToast(toast.id);
        }}
      >
        {toast.action.label}
      </button>
    {/if}
    <button
      type="button"
      class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-none text-white/75 transition hover:bg-white/20 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-white"
      aria-label="Dismiss notification"
      onclick={(event) => {
        if (document.activeElement === event.currentTarget) {
          focusMainContent();
        }
        if (toast.id === updateToastId) {
          dismissedUpdateWorker = activeWaitingWorker;
          updateToastId = null;
        }
        removeToast(toast.id);
      }}
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        class="h-3.5 w-3.5"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
      >
        <path d="m4 4 8 8M12 4l-8 8" />
      </svg>
    </button>
  </div>
{/snippet}

<style>
  /* Svelte keeps exiting elements mounted until their fade finishes. */
  .app-toasts > .toast-glass:nth-last-child(n + 3) {
    display: none;
  }
</style>
